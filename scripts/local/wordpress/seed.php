<?php
/**
 * Seeds the local WordPress site that `make wordpress` starts (scripts/local/wordpress/start.mjs).
 * The blueprint runs this once, after the plugin is activated, with:
 *   /mpa-samples         real PDFs from services/pipeline/eval/corpus, mounted read-only
 *   /mpa-local/site.json the plugin settings start.mjs worked out (service address, keys)
 */

$settings = json_decode(file_get_contents('/mpa-local/site.json'), true);

// The plugin's settings, as if typed into Settings -> Make PDF Accessible.
update_option('make_pdf_accessible_api_base', $settings['api_base']);
update_option('make_pdf_accessible_api_key', $settings['connector_key']);
update_option('make_pdf_accessible_webhook_secret', $settings['webhook_secret']);
update_option('make_pdf_accessible_publish_policy', 'replace_pdf');
update_option('make_pdf_accessible_redirect', true);
update_option('make_pdf_accessible_auto_process', false);
update_option('blogname', 'Sample College (local test site)');
update_option('blogdescription', 'A local site for trying Make PDF Accessible');

// Real PDFs in the media library. Uploading them after activation also runs the inventory's
// check-on-upload hook, so Media -> PDF Inventory is filled in from the start.
require_once ABSPATH . 'wp-admin/includes/image.php';
$samples = [
    'irs-notice-1036' => 'IRS Notice 1036: withholding tables',
    'federal-register-2020-17221' => 'Federal Register notice (15 pages)',
    'epa-pesticides-sales' => 'EPA pesticide sales tables',
    'multicolumn' => 'Two-column newsletter',
    'libreoffice-form' => 'Fillable request form',
    'wikipedia-ocr-printout-scan' => 'Scanned printout (no text layer)',
    'google-doc-document' => 'Board meeting notes (never linked)',
];
$ids = [];
foreach ($samples as $name => $title) {
    $upload = wp_upload_bits("$name.pdf", null, file_get_contents("/mpa-samples/$name.pdf"));
    if (!empty($upload['error'])) {
        error_log("make wordpress: could not add $name.pdf: " . $upload['error']);
        continue;
    }
    $ids[$name] = wp_insert_attachment(
        ['post_mime_type' => 'application/pdf', 'post_title' => $title, 'post_status' => 'inherit'],
        $upload['file']
    );
    wp_update_attachment_metadata($ids[$name], wp_generate_attachment_metadata($ids[$name], $upload['file']));
}

$link = function ($name, $text) use ($ids) {
    return isset($ids[$name])
        ? '<li><a href="' . esc_url(wp_get_attachment_url($ids[$name])) . '">' . esc_html($text) . '</a></li>'
        : '';
};

// Pages that link to the PDFs, so the inventory shows "linked from" and a page made from a
// PDF has a visitor-facing link to follow through the redirect.
$forms = wp_insert_post([
    'post_type' => 'page',
    'post_status' => 'publish',
    'post_title' => 'Forms and documents',
    'post_name' => 'forms-and-documents',
    'post_content' => '<!-- wp:paragraph --><p>Download the forms and reports below.</p><!-- /wp:paragraph -->'
        . '<!-- wp:list --><ul>'
        . $link('irs-notice-1036', 'Withholding tables (PDF)')
        . $link('libreoffice-form', 'Request form (PDF)')
        . $link('wikipedia-ocr-printout-scan', 'Archived printout (PDF)')
        . $link('epa-pesticides-sales', 'Pesticide sales report (PDF)')
        . '</ul><!-- /wp:list -->',
]);
wp_insert_post([
    'post_type' => 'post',
    'post_status' => 'publish',
    'post_title' => 'New research newsletter',
    'post_name' => 'research-newsletter',
    'post_content' => '<!-- wp:paragraph --><p>Read this term\'s newsletter and the latest notice.</p><!-- /wp:paragraph -->'
        . '<!-- wp:list --><ul>'
        . $link('multicolumn', 'Newsletter (PDF)')
        . $link('federal-register-2020-17221', 'Federal Register notice (PDF)')
        . '</ul><!-- /wp:list -->',
]);

update_option('show_on_front', 'page');
update_option('page_on_front', $forms);
flush_rewrite_rules(false);
