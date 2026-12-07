<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs\Plugin\QueueWorker;

use Drupal\Core\Queue\Attribute\QueueWorker;
use Drupal\Core\Queue\QueueWorkerBase;
use Drupal\Core\StringTranslation\TranslatableMarkup;

/**
 * Checks running jobs on cron, for sites the webhook doesn't reach.
 */
#[QueueWorker(
  id: 'mpa_accessible_docs_poll',
  title: new TranslatableMarkup('Make PDF Accessible: check running jobs'),
  cron: ['time' => 60]
)]
class JobPoll extends QueueWorkerBase {

  public function processItem($data): void {
    \Drupal::service('mpa_accessible_docs.publisher')->complete((int) $data);
  }

}
