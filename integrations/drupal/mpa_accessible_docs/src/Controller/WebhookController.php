<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs\Controller;

use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\DependencyInjection\ContainerInjectionInterface;
use Drupal\mpa_accessible_docs\Publisher;
use Drupal\mpa_accessible_docs\Signature;
use Symfony\Component\DependencyInjection\ContainerInterface;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;

/**
 * Receives the service's signed job events and finishes the media item.
 */
class WebhookController implements ContainerInjectionInterface {

  public const JOB_EVENTS = ['job.completed', 'job.failed', 'job.partial'];

  public function __construct(
    protected Publisher $publisher,
    protected ConfigFactoryInterface $configFactory,
  ) {}

  public static function create(ContainerInterface $container): static {
    return new static(
      $container->get('mpa_accessible_docs.publisher'),
      $container->get('config.factory'),
    );
  }

  public function receive(Request $request): JsonResponse {
    $body = (string) $request->getContent();
    $secret = (string) $this->configFactory->get('mpa_accessible_docs.settings')->get('webhook_secret');
    if (!Signature::verify($secret, $body, (string) $request->headers->get('X-MPA-Signature', ''))) {
      return new JsonResponse(['message' => 'bad signature'], 401);
    }
    $event = json_decode($body, TRUE);
    $job_id = $event['data']['job']['id'] ?? NULL;
    if (is_string($job_id) && in_array($event['type'] ?? '', self::JOB_EVENTS, TRUE)) {
      $media_id = $this->publisher->mediaForJob($job_id);
      if ($media_id) {
        $this->publisher->complete($media_id);
      }
    }
    return new JsonResponse(['ok' => TRUE]);
  }

}
