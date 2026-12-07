<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs;

use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\Extension\ModuleHandlerInterface;
use GuzzleHttp\ClientInterface;
use GuzzleHttp\Exception\GuzzleException;
use GuzzleHttp\Exception\RequestException;

/**
 * The Make PDF Accessible API, called with the site's connector key.
 */
class Client {

  public const DEFAULT_API_BASE = 'https://api.makepdfaccessible.com';

  public function __construct(
    protected ClientInterface $http,
    protected ConfigFactoryInterface $configFactory,
    protected ModuleHandlerInterface $moduleHandler,
  ) {}

  public function apiBase(): string {
    $base = (string) $this->configFactory->get('mpa_accessible_docs.settings')->get('api_base');
    return rtrim($base !== '' ? $base : self::DEFAULT_API_BASE, '/');
  }

  /**
   * The connector key: from the Key module when a key is named, else from configuration.
   */
  public function key(): string {
    $config = $this->configFactory->get('mpa_accessible_docs.settings');
    $key_id = (string) $config->get('key_id');
    if ($key_id !== '' && $this->moduleHandler->moduleExists('key')) {
      // @phpstan-ignore-next-line The Key module is optional.
      $key = \Drupal::service('key.repository')->getKey($key_id);
      if ($key) {
        return trim((string) $key->getKeyValue());
      }
    }
    return trim((string) $config->get('connector_key'));
  }

  /**
   * One request. Returns [status, decoded JSON (or raw body when $raw), error message].
   *
   * @return array{0: int, 1: mixed, 2: string}
   */
  public function request(string $method, string $path, array $options = [], bool $raw = FALSE): array {
    $url = str_starts_with($path, 'http') ? $path : $this->apiBase() . $path;
    $options += ['timeout' => 60, 'http_errors' => FALSE];
    $options['headers'] = ($options['headers'] ?? []) + [
      'Authorization' => 'Bearer ' . $this->key(),
      'User-Agent' => 'MakePDFAccessible-Drupal/1.0',
    ];
    try {
      $response = $this->http->request($method, $url, $options);
    }
    catch (RequestException $e) {
      $response = $e->getResponse();
      if (!$response) {
        return [0, NULL, $e->getMessage()];
      }
    }
    catch (GuzzleException $e) {
      return [0, NULL, $e->getMessage()];
    }
    $status = $response->getStatusCode();
    $body = (string) $response->getBody();
    if ($raw && $status === 200) {
      return [$status, $body, ''];
    }
    $decoded = json_decode($body, TRUE);
    $message = is_array($decoded) && isset($decoded['message']) ? (string) $decoded['message'] : substr($body, 0, 300);
    return [$status, is_array($decoded) ? $decoded : NULL, $status >= 400 || $status === 0 ? sprintf('The service answered %d: %s', $status, $message) : ''];
  }

  /**
   * POST /v1/jobs with the PDF's bytes.
   */
  public function submit(string $bytes, string $filename, string $profile): array {
    return $this->request('POST', '/v1/jobs?profile=' . rawurlencode($profile), [
      'body' => $bytes,
      'headers' => [
        'Content-Type' => 'application/pdf',
        'X-Filename' => rawurlencode($filename),
      ],
    ]);
  }

  public function job(string $job_id): array {
    return $this->request('GET', '/v1/jobs/' . rawurlencode($job_id));
  }

  public function download(string $url): array {
    return $this->request('GET', $url, [], TRUE);
  }

  /**
   * POST /v1/publications: tells the service what was published, so it can check it.
   */
  public function recordPublication(array $publication): array {
    return $this->request('POST', '/v1/publications', ['json' => $publication]);
  }

  public function me(): array {
    return $this->request('GET', '/v1/connectors/me');
  }

}
