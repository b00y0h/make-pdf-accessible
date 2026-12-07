<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs\Plugin\Action;

use Drupal\Core\Access\AccessResultInterface;
use Drupal\Core\Action\ActionBase;
use Drupal\Core\Action\Attribute\Action;
use Drupal\Core\Session\AccountInterface;
use Drupal\Core\StringTranslation\TranslatableMarkup;
use Drupal\media\MediaInterface;

/**
 * Sends PDF media to Make PDF Accessible (the media library's bulk form lists it).
 */
#[Action(
  id: 'mpa_accessible_docs_make_accessible',
  label: new TranslatableMarkup('Make accessible (Make PDF Accessible)'),
  type: 'media'
)]
class MakeAccessible extends ActionBase {

  public function execute($entity = NULL): void {
    if ($entity instanceof MediaInterface) {
      \Drupal::service('mpa_accessible_docs.publisher')->submit($entity);
    }
  }

  public function access($object, ?AccountInterface $account = NULL, $return_as_object = FALSE): bool|AccessResultInterface {
    /** @var \Drupal\media\MediaInterface $object */
    return $object->access('update', $account, $return_as_object);
  }

}
