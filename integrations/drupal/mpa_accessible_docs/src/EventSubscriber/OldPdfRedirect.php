<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs\EventSubscriber;

use Drupal\Core\KeyValueStore\KeyValueFactoryInterface;
use Drupal\Core\Routing\LocalRedirectResponse;
use Drupal\Core\Url;
use Drupal\node\NodeInterface;
use Drupal\mpa_accessible_docs\Publisher;
use Symfony\Component\EventDispatcher\EventSubscriberInterface;
use Symfony\Component\HttpKernel\Event\ExceptionEvent;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;
use Symfony\Component\HttpKernel\KernelEvents;

/**
 * Answers an old PDF address with a 301 to the page made from it.
 *
 * The old file is removed when the page is published, so its address reaches Drupal as a
 * 404; this turns that 404 into the redirect, with or without the Redirect module.
 */
class OldPdfRedirect implements EventSubscriberInterface {

  public function __construct(protected KeyValueFactoryInterface $keyValue) {}

  public static function getSubscribedEvents(): array {
    // Before core's exception subscribers render the 404 page.
    return [KernelEvents::EXCEPTION => ['onException', 100]];
  }

  public function onException(ExceptionEvent $event): void {
    if (!$event->getThrowable() instanceof NotFoundHttpException) {
      return;
    }
    $map = $this->keyValue->get('mpa_accessible_docs')->get('redirects', []);
    $path = Publisher::requestPath($event->getRequest()->getRequestUri());
    $nid = $map[$path] ?? NULL;
    if (!$nid) {
      return;
    }
    $node = \Drupal::entityTypeManager()->getStorage('node')->load($nid);
    if (!$node instanceof NodeInterface || !$node->isPublished()) {
      return;
    }
    $url = Url::fromRoute('entity.node.canonical', ['node' => $nid])->toString(TRUE)->getGeneratedUrl();
    $event->setResponse(new LocalRedirectResponse($url, 301));
  }

}
