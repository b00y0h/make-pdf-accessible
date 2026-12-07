<?php

declare(strict_types=1);

namespace Drupal\Tests\mpa_accessible_docs\Kernel;

use Drupal\field\Entity\FieldConfig;
use Drupal\field\Entity\FieldStorageConfig;
use Drupal\file\Entity\File;
use Drupal\filter\Entity\FilterFormat;
use Drupal\KernelTests\KernelTestBase;
use Drupal\media\Entity\Media;
use Drupal\media\MediaInterface;
use Drupal\mpa_accessible_docs\Controller\WebhookController;
use Drupal\mpa_accessible_docs\EventSubscriber\OldPdfRedirect;
use Drupal\mpa_accessible_docs\Signature;
use Drupal\node\Entity\Node;
use Drupal\node\Entity\NodeType;
use Drupal\Tests\media\Traits\MediaTypeCreationTrait;
use GuzzleHttp\Client;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Promise\Create;
use GuzzleHttp\Psr7\Response;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;
use Psr\Http\Message\RequestInterface;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpKernel\Event\ExceptionEvent;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;
use Symfony\Component\HttpKernel\HttpKernelInterface;

/**
 * Publish-back against a fake Make PDF Accessible API.
 *
 * @group mpa_accessible_docs
 */
#[RunTestsInSeparateProcesses]
class PublishBackTest extends KernelTestBase {

  use MediaTypeCreationTrait;

  protected static $modules = [
    'system',
    'user',
    'field',
    'file',
    'image',
    'media',
    'node',
    'text',
    'filter',
    'mpa_accessible_docs',
  ];

  private const PDF_JOB = '00000000-0000-4000-8000-0000000000a1';
  private const HTML_JOB = '00000000-0000-4000-8000-0000000000b2';
  private const SECRET = 'whsec_drupal_test';

  /**
   * @var \Psr\Http\Message\RequestInterface[]
   */
  private array $requests = [];

  protected function setUp(): void {
    parent::setUp();
    $this->installEntitySchema('user');
    $this->installEntitySchema('file');
    $this->installEntitySchema('media');
    $this->installEntitySchema('node');
    $this->installSchema('file', ['file_usage']);
    $this->installSchema('node', ['node_access']);
    $this->installConfig(['field', 'filter', 'system', 'image', 'file', 'media', 'node', 'mpa_accessible_docs']);
    NodeType::create(['type' => 'page', 'name' => 'Page'])->save();
    // node_add_body_field() relies on install config that Drupal 11.3 no longer ships.
    FieldStorageConfig::loadByName('node', 'body') ?? FieldStorageConfig::create([
      'field_name' => 'body',
      'entity_type' => 'node',
      'type' => 'text_with_summary',
    ])->save();
    FieldConfig::create([
      'field_name' => 'body',
      'entity_type' => 'node',
      'bundle' => 'page',
      'label' => 'Body',
    ])->save();
    FilterFormat::create(['format' => 'full_html', 'name' => 'Full HTML'])->save();
    $this->createMediaType('file', ['id' => 'document']);
    $this->config('mpa_accessible_docs.settings')
      ->set('api_base', 'https://api.test')
      ->set('connector_key', 'mpa_conn_test')
      ->set('webhook_secret', self::SECRET)
      ->set('redirect', TRUE)
      ->save();
    \Drupal::service('router.builder')->rebuild();

    $this->container->set('http_client', new Client([
      'handler' => HandlerStack::create(function (RequestInterface $request) {
        $this->requests[] = $request;
        return Create::promiseFor($this->answer($request));
      }),
    ]));
  }

  /**
   * The fake API.
   */
  private function answer(RequestInterface $request): Response {
    if ($request->getHeaderLine('Authorization') !== 'Bearer mpa_conn_test') {
      return new Response(401, [], '{"message":"bad key"}');
    }
    $path = $request->getUri()->getPath();
    $job = fn (string $id, string $status) => json_encode([
      'id' => $id,
      'document_id' => '00000000-0000-4000-8000-00000000d0c0',
      'status' => $status,
      'links' => $status === 'completed' ? ['output' => "https://api.test/v1/jobs/$id/output"] : [],
    ]);
    return match (TRUE) {
      $request->getMethod() === 'POST' && $path === '/v1/jobs' => new Response(202, [], $job(
        str_contains($request->getUri()->getQuery(), 'profile=html_first') ? self::HTML_JOB : self::PDF_JOB,
        'queued'
      )),
      $request->getMethod() === 'GET' && $path === '/v1/jobs/' . self::PDF_JOB . '/output' => new Response(200, ['Content-Type' => 'application/pdf'], "%PDF-1.7\n% TAGGED\n%%EOF\n"),
      $request->getMethod() === 'GET' && $path === '/v1/jobs/' . self::HTML_JOB . '/output' => new Response(200, ['Content-Type' => 'text/html'], '<!doctype html><html><head><script>x()</script></head><body><main><h1>Handbook</h1><p>DRUPAL-HTML-BODY</p></main></body></html>'),
      $request->getMethod() === 'GET' && str_starts_with($path, '/v1/jobs/') => new Response(200, [], $job(basename($path), 'completed')),
      $request->getMethod() === 'POST' && $path === '/v1/publications' => new Response(201, [], '{"publication":{}}'),
      default => new Response(404, [], '{"message":"no route"}'),
    };
  }

  private function pdfMedia(string $name): MediaInterface {
    $uri = "public://$name.pdf";
    file_put_contents($uri, "%PDF-1.4\n% ORIGINAL $name\n%%EOF\n");
    $file = File::create(['uri' => $uri, 'filename' => "$name.pdf", 'filemime' => 'application/pdf', 'status' => 1]);
    $file->save();
    $media = Media::create(['bundle' => 'document', 'name' => $name, 'field_media_file' => $file->id()]);
    $media->save();
    return $media;
  }

  private function publications(): array {
    $found = [];
    foreach ($this->requests as $request) {
      if ($request->getUri()->getPath() === '/v1/publications') {
        $found[] = json_decode((string) $request->getBody(), TRUE);
      }
    }
    return $found;
  }

  private function publisher() {
    return $this->container->get('mpa_accessible_docs.publisher');
  }

  public function testReplacePdfKeepsTheOriginal(): void {
    $this->config('mpa_accessible_docs.settings')->set('publish_policy', 'replace_pdf')->save();
    $media = $this->pdfMedia('report');
    $this->assertTrue($this->publisher()->submit($media));
    $this->assertStringContainsString('profile=pdf_ua1_standard', $this->requests[0]->getUri()->getQuery());
    $this->assertSame('queued', $this->publisher()->state((int) $media->id())['status']);

    $this->publisher()->complete((int) $media->id());
    $state = $this->publisher()->state((int) $media->id());
    $this->assertSame('published', $state['status'], (string) ($state['error'] ?? ''));
    $this->assertStringContainsString('TAGGED', file_get_contents('public://report.pdf'));
    $this->assertStringContainsString('ORIGINAL report', file_get_contents('public://report-original.pdf'));
    $this->assertSame([[
      'job_id' => self::PDF_JOB,
      'kind' => 'replace_pdf',
      'target_url' => \Drupal::service('file_url_generator')->generateAbsoluteString('public://report.pdf'),
      'target_ref' => 'media:' . $media->id(),
    ]], $this->publications());
  }

  public function testDraftPageThenRedirectOnceItIsPublished(): void {
    $this->config('mpa_accessible_docs.settings')->set('publish_policy', 'draft_html')->save();
    $media = $this->pdfMedia('handbook');
    $old_url = \Drupal::service('file_url_generator')->generateAbsoluteString('public://handbook.pdf');
    $this->publisher()->submit($media);
    $this->assertStringContainsString('profile=html_first', $this->requests[0]->getUri()->getQuery());
    $this->publisher()->complete((int) $media->id());

    $state = $this->publisher()->state((int) $media->id());
    $this->assertSame('draft_ready', $state['status'], (string) ($state['error'] ?? ''));
    $node = Node::load($state['node_id']);
    $this->assertFalse($node->isPublished());
    $body = $node->get('body')->value;
    $this->assertStringContainsString('DRUPAL-HTML-BODY', $body);
    $this->assertStringNotContainsString('x()', $body);
    $this->assertStringContainsString('handbook-original.pdf', $body);
    $this->assertSame([], $this->publications());

    $node->setPublished()->save();
    $state = $this->publisher()->state((int) $media->id());
    $this->assertSame('published', $state['status']);
    $this->assertFileDoesNotExist('public://handbook.pdf');
    $this->assertSame('public://handbook-original.pdf', File::load($media->getSource()->getSourceFieldValue($media))->getFileUri());
    $publication = $this->publications()[0];
    $this->assertSame('html_page', $publication['kind']);
    $this->assertSame(self::HTML_JOB, $publication['job_id']);
    $this->assertSame($old_url, $publication['redirect_from_url']);
    $this->assertStringEndsWith('/node/' . $node->id(), $publication['target_url']);

    // The old address now reaches Drupal as a 404, which becomes a 301 to the page.
    $request = Request::create(parse_url($old_url, PHP_URL_PATH));
    $event = new ExceptionEvent(
      $this->container->get('http_kernel'),
      $request,
      HttpKernelInterface::MAIN_REQUEST,
      new NotFoundHttpException()
    );
    (new OldPdfRedirect($this->container->get('keyvalue')))->onException($event);
    $response = $event->getResponse();
    $this->assertNotNull($response);
    $this->assertSame(301, $response->getStatusCode());
    $this->assertStringEndsWith('/node/' . $node->id(), $response->headers->get('Location'));
  }

  public function testWebhookNeedsAFreshSignature(): void {
    $this->config('mpa_accessible_docs.settings')->set('publish_policy', 'replace_pdf')->save();
    $media = $this->pdfMedia('memo');
    $this->publisher()->submit($media);
    $body = json_encode(['id' => 'evt', 'type' => 'job.completed', 'data' => ['job' => ['id' => self::PDF_JOB]]]);
    $controller = WebhookController::create($this->container);
    $send = fn (string $signature) => $controller->receive(
      Request::create('/mpa-accessible-docs/webhook', 'POST', [], [], [], ['HTTP_X_MPA_SIGNATURE' => $signature], $body)
    );

    $this->assertSame(401, $send(Signature::header(self::SECRET, $body, time() - 600))->getStatusCode());
    $this->assertSame(401, $send(Signature::header('wrong', $body, time()))->getStatusCode());
    $this->assertSame('queued', $this->publisher()->state((int) $media->id())['status']);

    $this->assertSame(200, $send(Signature::header(self::SECRET, $body, time()))->getStatusCode());
    $this->assertSame('published', $this->publisher()->state((int) $media->id())['status']);
  }

}
