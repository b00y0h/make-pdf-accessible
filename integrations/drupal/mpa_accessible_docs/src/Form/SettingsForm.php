<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs\Form;

use Drupal\Core\Form\ConfigFormBase;
use Drupal\Core\Form\FormStateInterface;
use Drupal\Core\Url;
use Drupal\mpa_accessible_docs\Client;
use Drupal\mpa_accessible_docs\Publisher;

/**
 * The connector key, publish policy, redirect and webhook secret.
 */
class SettingsForm extends ConfigFormBase {

  public function getFormId(): string {
    return 'mpa_accessible_docs_settings';
  }

  protected function getEditableConfigNames(): array {
    return ['mpa_accessible_docs.settings'];
  }

  public function buildForm(array $form, FormStateInterface $form_state): array {
    $config = $this->config('mpa_accessible_docs.settings');
    /** @var \Drupal\mpa_accessible_docs\Client $client */
    $client = \Drupal::service('mpa_accessible_docs.client');
    $status = $this->t('No connector key yet.');
    if ($client->key() !== '') {
      [$code, $body, $error] = $client->me();
      $status = $code === 200 && isset($body['connector']['name'])
        ? $this->t('Connected as @name.', ['@name' => $body['connector']['name']])
        : $error;
    }
    $form['status'] = [
      '#type' => 'item',
      '#title' => $this->t('Connection'),
      '#markup' => '<span role="status">' . htmlspecialchars((string) $status, ENT_QUOTES) . '</span>',
    ];
    $form['connector_key'] = [
      '#type' => 'password',
      '#title' => $this->t('Connector key'),
      '#description' => $this->t('Add this site as a Drupal connector in your Make PDF Accessible dashboard and paste the key it shows. Leave empty to keep the saved key. Better still, keep it in the Key module or in settings.php: <code>$config[\'mpa_accessible_docs.settings\'][\'connector_key\']</code>.'),
    ];
    if (\Drupal::moduleHandler()->moduleExists('key')) {
      $form['key_id'] = [
        '#type' => 'key_select',
        '#title' => $this->t('Key holding the connector key'),
        '#default_value' => $config->get('key_id'),
        '#empty_option' => $this->t('- None: use the field above -'),
      ];
    }
    $form['api_base'] = [
      '#type' => 'url',
      '#title' => $this->t('Service address'),
      '#default_value' => $config->get('api_base'),
      '#placeholder' => Client::DEFAULT_API_BASE,
    ];
    $form['publish_policy'] = [
      '#type' => 'radios',
      '#title' => $this->t('When a PDF is ready'),
      '#default_value' => Publisher::policy($config->get('publish_policy')),
      '#options' => [
        'replace_pdf' => $this->t('Replace the PDF with its accessible version, at the same address'),
        'draft_html' => $this->t('Make an unpublished page from it for you to review and publish'),
        'auto_publish' => $this->t('Make a page from it and publish it'),
      ],
      '#description' => $this->t('The original is always kept as a download.'),
    ];
    $types = [];
    foreach (\Drupal::entityTypeManager()->getStorage('node_type')->loadMultiple() as $id => $type) {
      $types[$id] = $type->label();
    }
    $form['node_type'] = [
      '#type' => 'select',
      '#title' => $this->t('Content type for those pages'),
      '#options' => $types,
      '#default_value' => $config->get('node_type'),
    ];
    $formats = [];
    foreach (filter_formats() as $id => $format) {
      $formats[$id] = $format->label();
    }
    $form['text_format'] = [
      '#type' => 'select',
      '#title' => $this->t('Text format for those pages'),
      '#options' => $formats,
      '#default_value' => $config->get('text_format'),
      '#description' => $this->t('It must allow headings, lists, tables and links, or the page loses its structure.'),
    ];
    $form['redirect'] = [
      '#type' => 'checkbox',
      '#title' => $this->t('When a page made from a PDF is published, send visitors from the PDF\'s address to the page (301)'),
      '#default_value' => (bool) $config->get('redirect'),
    ];
    $webhook = Url::fromRoute('mpa_accessible_docs.webhook', [], ['absolute' => TRUE])->toString();
    $form['webhook_secret'] = [
      '#type' => 'password',
      '#title' => $this->t('Webhook signing secret'),
      '#description' => $this->t('Optional, for faster updates: add a webhook endpoint for job.completed and job.failed at <code>@url</code> in your dashboard and paste its secret. Leave empty to keep the saved one. Without it, cron checks running jobs.', ['@url' => $webhook]),
    ];
    return parent::buildForm($form, $form_state);
  }

  public function submitForm(array &$form, FormStateInterface $form_state): void {
    $config = $this->config('mpa_accessible_docs.settings');
    foreach (['api_base', 'publish_policy', 'node_type', 'text_format'] as $field) {
      $config->set($field, (string) $form_state->getValue($field));
    }
    $config->set('redirect', (bool) $form_state->getValue('redirect'));
    if ($form_state->hasValue('key_id')) {
      $config->set('key_id', (string) $form_state->getValue('key_id'));
    }
    foreach (['connector_key', 'webhook_secret'] as $secret) {
      $value = trim((string) $form_state->getValue($secret));
      if ($value !== '') {
        $config->set($secret, $value);
      }
    }
    $config->save();
    parent::submitForm($form, $form_state);
  }

}
