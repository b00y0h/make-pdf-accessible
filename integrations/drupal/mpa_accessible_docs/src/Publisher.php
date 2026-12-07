<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs;

use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Extension\ModuleHandlerInterface;
use Drupal\Core\File\FileExists;
use Drupal\Core\File\FileSystemInterface;
use Drupal\Core\File\FileUrlGeneratorInterface;
use Drupal\Core\KeyValueStore\KeyValueFactoryInterface;
use Drupal\Core\KeyValueStore\KeyValueStoreInterface;
use Drupal\file\FileInterface;
use Drupal\media\MediaInterface;
use Drupal\node\NodeInterface;
use Psr\Log\LoggerInterface;

/**
 * Publish-back (Integrations PRD, feature 2), the same flow as the WordPress plugin.
 *
 * - replace_pdf: the tagged PDF is written over the media's file, so its address stays the
 *   same; the original is kept beside it as "<name>-original.pdf".
 * - draft_html / auto_publish: the HTML version becomes a node that links the original as a
 *   download. Once that node is published, the old file goes (the media now points at the
 *   kept original) and its address answers a 301 to the node: through a Redirect module
 *   entity when that module is on, and through this module's own 404 handler either way.
 *
 * Each publish-back is recorded with POST /v1/publications, so the service checks it.
 */
class Publisher {

  public const POLICIES = ['replace_pdf', 'draft_html', 'auto_publish'];
  public const ACTIVE = ['queued', 'processing'];
  public const QUEUE = 'mpa_accessible_docs_poll';

  protected KeyValueStoreInterface $store;

  public function __construct(
    protected Client $client,
    protected ConfigFactoryInterface $configFactory,
    protected EntityTypeManagerInterface $entityTypeManager,
    protected FileSystemInterface $fileSystem,
    protected FileUrlGeneratorInterface $fileUrlGenerator,
    KeyValueFactoryInterface $keyValue,
    protected ModuleHandlerInterface $moduleHandler,
    protected LoggerInterface $logger,
  ) {
    $this->store = $keyValue->get('mpa_accessible_docs');
  }

  // --- pure helpers ---------------------------------------------------------------------

  public static function policy(?string $value): string {
    return in_array($value, self::POLICIES, TRUE) ? $value : 'replace_pdf';
  }

  public static function profileFor(string $policy): string {
    return $policy === 'replace_pdf' ? 'pdf_ua1_standard' : 'html_first';
  }

  /**
   * "public://2026-12/report.pdf" -> "public://2026-12/report-original.pdf".
   */
  public static function originalUri(string $uri): string {
    $dot = strrpos($uri, '.');
    $slash = strrpos($uri, '/');
    if ($dot === FALSE || ($slash !== FALSE && $dot < $slash)) {
      return $uri . '-original';
    }
    return substr($uri, 0, $dot) . '-original' . substr($uri, $dot);
  }

  /**
   * The inside of <main>, else of <body>, without scripts or styles.
   */
  public static function extractBody(string $html): string {
    $html = (string) preg_replace('#<(script|style|template)\b[^>]*>.*?</\1>#is', '', $html);
    foreach (['main', 'body'] as $tag) {
      if (preg_match('#<' . $tag . '\b[^>]*>(.*)</' . $tag . '>#is', $html, $m)) {
        return trim($m[1]);
      }
    }
    return trim($html);
  }

  public static function statusFor(array $job): string {
    $status = (string) ($job['status'] ?? '');
    return match ($status) {
      'completed', 'partial', 'failed' => $status,
      'cancelled' => 'failed',
      'queued' => 'queued',
      default => 'processing',
    };
  }

  public static function requestPath(string $url): string {
    return rawurldecode((string) parse_url($url, PHP_URL_PATH));
  }

  // --- state ----------------------------------------------------------------------------

  public function state(int $media_id): array {
    return $this->store->get("media:$media_id", []);
  }

  protected function update(int $media_id, array $changes): array {
    $state = array_merge($this->state($media_id), $changes);
    $this->store->set("media:$media_id", $state);
    return $state;
  }

  protected function fail(int $media_id, string $message): void {
    $this->update($media_id, ['status' => 'failed', 'error' => $message]);
    $this->logger->warning('Media @id: @message', ['@id' => $media_id, '@message' => $message]);
  }

  public function mediaForJob(string $job_id): ?int {
    $id = $this->store->get("job:$job_id");
    return $id ? (int) $id : NULL;
  }

  /**
   * Media whose jobs are still running, for the cron poll.
   *
   * @return int[]
   */
  public function activeMedia(): array {
    $ids = [];
    foreach ($this->store->getAll() as $key => $value) {
      if (str_starts_with($key, 'media:') && in_array($value['status'] ?? '', self::ACTIVE, TRUE)) {
        $ids[] = (int) substr($key, 6);
      }
    }
    return $ids;
  }

  /**
   * Old file paths that now redirect, keyed by path, to node ids.
   */
  public function redirects(): array {
    return $this->store->get('redirects', []);
  }

  // --- the flow -------------------------------------------------------------------------

  protected function config() {
    return $this->configFactory->get('mpa_accessible_docs.settings');
  }

  protected function fileOf(MediaInterface $media): ?FileInterface {
    $fid = $media->getSource()->getSourceFieldValue($media);
    $file = $fid ? $this->entityTypeManager->getStorage('file')->load($fid) : NULL;
    return $file instanceof FileInterface ? $file : NULL;
  }

  /**
   * Send a PDF media item as a job.
   */
  public function submit(MediaInterface $media): bool {
    $id = (int) $media->id();
    $file = $this->fileOf($media);
    if (!$file || $file->getMimeType() !== 'application/pdf') {
      $this->fail($id, 'This media item has no PDF file.');
      return FALSE;
    }
    if ($this->client->key() === '') {
      $this->fail($id, 'No connector key is set.');
      return FALSE;
    }
    $bytes = @file_get_contents($file->getFileUri());
    if ($bytes === FALSE) {
      $this->fail($id, 'The PDF file could not be read.');
      return FALSE;
    }
    $policy = self::policy($this->config()->get('publish_policy'));
    [$status, $job, $error] = $this->client->submit($bytes, $file->getFilename(), self::profileFor($policy));
    if (!in_array($status, [200, 202], TRUE) || empty($job['id'])) {
      $this->fail($id, $error ?: 'The service did not start a job.');
      return FALSE;
    }
    $this->store->set('job:' . $job['id'], $id);
    $this->update($id, [
      'job_id' => $job['id'],
      'document_id' => $job['document_id'] ?? NULL,
      'policy' => $policy,
      'status' => self::statusFor($job),
      'error' => NULL,
    ]);
    if (in_array(self::statusFor($job), ['completed', 'partial', 'failed'], TRUE)) {
      $this->finish($media, $job);
    }
    return TRUE;
  }

  /**
   * Look the job up, and finish the media item when it is done.
   */
  public function complete(int $media_id): void {
    $state = $this->state($media_id);
    $media = $this->entityTypeManager->getStorage('media')->load($media_id);
    if (empty($state['job_id']) || !$media instanceof MediaInterface) {
      return;
    }
    [$status, $job, $error] = $this->client->job($state['job_id']);
    if ($status !== 200 || !is_array($job)) {
      $this->logger->warning('Job @job: @error', ['@job' => $state['job_id'], '@error' => $error]);
      return;
    }
    $now = self::statusFor($job);
    $this->update($media_id, ['status' => $now]);
    if (in_array($now, ['completed', 'partial', 'failed'], TRUE)) {
      $this->finish($media, $job);
    }
  }

  protected function finish(MediaInterface $media, array $job): void {
    $id = (int) $media->id();
    if (self::statusFor($job) === 'failed') {
      $this->fail($id, (string) ($job['error']['message'] ?? 'The job failed.'));
      return;
    }
    $file = $this->fileOf($media);
    if (!$file || empty($job['links']['output'])) {
      $this->fail($id, 'The finished job has no output.');
      return;
    }
    [$status, $output, $error] = $this->client->download($job['links']['output']);
    if ($status !== 200 || !is_string($output)) {
      $this->fail($id, $error ?: 'The output could not be downloaded.');
      return;
    }
    $policy = self::policy($this->state($id)['policy'] ?? NULL);
    if ($policy === 'replace_pdf') {
      $this->replacePdf($media, $file, $job, $output);
    }
    else {
      $this->makePage($media, $file, $job, $output, $policy === 'auto_publish');
    }
  }

  /**
   * Copy the original beside the file once, to offer it as a download.
   */
  protected function keepOriginal(int $media_id, FileInterface $file): ?string {
    $kept = $this->state($media_id)['original_uri'] ?? NULL;
    if ($kept && file_exists($kept)) {
      return $kept;
    }
    $original = self::originalUri($file->getFileUri());
    if (!file_exists($original)) {
      $this->fileSystem->copy($file->getFileUri(), $original, FileExists::Error);
    }
    $this->update($media_id, ['original_uri' => $original]);
    return $original;
  }

  protected function replacePdf(MediaInterface $media, FileInterface $file, array $job, string $pdf): void {
    $id = (int) $media->id();
    if (!str_starts_with($pdf, '%PDF')) {
      $this->fail($id, 'The service did not return a PDF.');
      return;
    }
    $this->keepOriginal($id, $file);
    $this->fileSystem->saveData($pdf, $file->getFileUri(), FileExists::Replace);
    $file->setSize(strlen($pdf));
    $file->save();
    $this->update($id, ['status' => 'published']);
    $this->record($id, [
      'job_id' => $job['id'],
      'kind' => 'replace_pdf',
      'target_url' => $this->fileUrlGenerator->generateAbsoluteString($file->getFileUri()),
      'target_ref' => 'media:' . $id,
    ]);
  }

  protected function makePage(MediaInterface $media, FileInterface $file, array $job, string $html, bool $publish): void {
    $id = (int) $media->id();
    $original = $this->keepOriginal($id, $file);
    $link = sprintf(
      '<p><a href="%s">%s</a></p>',
      htmlspecialchars($this->fileUrlGenerator->generateAbsoluteString($original), ENT_QUOTES),
      htmlspecialchars('Download the original PDF (' . $media->label() . ')', ENT_QUOTES)
    );
    $storage = $this->entityTypeManager->getStorage('node');
    $state = $this->state($id);
    $node = !empty($state['node_id']) ? $storage->load($state['node_id']) : NULL;
    $values = [
      'value' => $link . "\n" . self::extractBody($html),
      'format' => (string) ($this->config()->get('text_format') ?: 'full_html'),
    ];
    // Map the node to its media first: saving a published node runs nodePublished().
    if (!$node instanceof NodeInterface) {
      $node = $storage->create([
        'type' => (string) ($this->config()->get('node_type') ?: 'page'),
        'title' => $media->label(),
        'status' => 0,
      ]);
      $node->set('body', $values);
      $node->save();
    }
    else {
      $node->set('body', $values);
    }
    $this->store->set('node:' . $node->id(), $id);
    $this->update($id, ['node_id' => (int) $node->id(), 'page_job_id' => $job['id'], 'status' => 'draft_ready']);
    if ($publish) {
      $node->setPublished();
    }
    $node->save();
  }

  /**
   * A node made from a PDF went live: move the old address to it and tell the service.
   *
   * Called from hook_node_insert() and hook_node_update().
   */
  public function nodePublished(NodeInterface $node): void {
    $media_id = $this->store->get('node:' . $node->id());
    if (!$media_id) {
      return;
    }
    $media_id = (int) $media_id;
    $state = $this->state($media_id);
    if (($state['status'] ?? '') === 'published') {
      return;
    }
    $media = $this->entityTypeManager->getStorage('media')->load($media_id);
    $file = $media instanceof MediaInterface ? $this->fileOf($media) : NULL;
    if (!$file) {
      return;
    }
    $old_url = $this->fileUrlGenerator->generateAbsoluteString($file->getFileUri());
    $redirect = (bool) $this->config()->get('redirect');
    $original = $state['original_uri'] ?? NULL;
    $node_url = $node->toUrl('canonical', ['absolute' => TRUE])->toString(TRUE)->getGeneratedUrl();
    if ($redirect && $original && file_exists($original)) {
      $map = $this->redirects();
      $map[self::requestPath($old_url)] = (int) $node->id();
      $this->store->set('redirects', $map);
      if ($file->getFileUri() !== $original) {
        $this->fileSystem->delete($file->getFileUri());
        $file->setFileUri($original);
        $file->save();
      }
      if ($this->moduleHandler->moduleExists('redirect')) {
        $this->entityTypeManager->getStorage('redirect')->create([
          'redirect_source' => ['path' => ltrim(self::requestPath($old_url), '/'), 'query' => []],
          'redirect_redirect' => ['uri' => 'internal:/node/' . $node->id()],
          'status_code' => 301,
          'language' => 'und',
        ])->save();
      }
    }
    $this->update($media_id, ['status' => 'published']);
    if (!empty($state['page_job_id'])) {
      $this->record($media_id, array_filter([
        'job_id' => $state['page_job_id'],
        'kind' => 'html_page',
        'target_url' => $node_url,
        'target_ref' => 'node:' . $node->id(),
        'redirect_from_url' => $redirect ? $old_url : NULL,
      ]));
    }
  }

  protected function record(int $media_id, array $publication): void {
    [$status, , $error] = $this->client->recordPublication($publication);
    if ($status !== 201) {
      $this->update($media_id, ['error' => 'Published here, but the service was not told: ' . $error]);
    }
  }

}
