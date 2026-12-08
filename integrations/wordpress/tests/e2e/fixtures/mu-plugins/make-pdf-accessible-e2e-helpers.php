<?php
/**
 * Test-only helpers for the end-to-end suite. The harness mounts this file as a
 * must-use plugin and defines MAKE_PDF_ACCESSIBLE_E2E; it is never shipped with the plugin.
 */

if (!defined('MAKE_PDF_ACCESSIBLE_E2E') || !MAKE_PDF_ACCESSIBLE_E2E) {
    return;
}

add_shortcode('e2e_shortcode', function () {
    return '<p>Rendered by a shortcode.</p>';
});

add_action('init', function () {
    // ?e2e_set=option&value=x: change an option between checks.
    if (isset($_GET['e2e_set'], $_GET['value'])) {
        $name = sanitize_key(wp_unslash($_GET['e2e_set']));
        update_option($name, wp_unslash($_GET['value']));
        if ('permalink_structure' === $name) {
            flush_rewrite_rules(false);
        }
        wp_send_json(['ok' => true]);
    }
    // ?e2e_ids=1: IDs of the seeded content.
    if (isset($_GET['e2e_ids'])) {
        wp_send_json(get_option('make_pdf_accessible_e2e_ids'));
    }
    // ?e2e_reset_inventory=1: forget scan results, keeping the checks made on upload.
    if (isset($_GET['e2e_reset_inventory'])) {
        delete_option('make_pdf_accessible_inventory_state');
        delete_option('make_pdf_accessible_inventory_other');
        delete_post_meta_by_key('_make_pdf_accessible_linked_from');
        wp_send_json(['ok' => true]);
    }
}, 1);

/*
 * Publish-back: a fake Make PDF Accessible API at https://api.e2e.test, answered in process
 * through pre_http_request, so no request leaves the test site. Every call is logged in the
 * option make_pdf_accessible_e2e_api_log.
 */
const MAKE_PDF_ACCESSIBLE_E2E_API = 'https://api.e2e.test';

function make_pdf_accessible_e2e_reply($status, $body, $type = 'application/json') {
    return [
        'headers' => ['content-type' => $type],
        'body' => is_string($body) ? $body : wp_json_encode($body),
        'response' => ['code' => $status, 'message' => ''],
        'cookies' => [],
        'filename' => null,
    ];
}

add_filter('pre_http_request', function ($pre, $args, $url) {
    if (strpos($url, MAKE_PDF_ACCESSIBLE_E2E_API . '/') !== 0) {
        return $pre;
    }
    $method = isset($args['method']) ? $args['method'] : 'GET';
    $path = (string) wp_parse_url($url, PHP_URL_PATH);
    $query = (string) wp_parse_url($url, PHP_URL_QUERY);
    $log = get_option('make_pdf_accessible_e2e_api_log', []);
    $auth = isset($args['headers']['Authorization']) ? $args['headers']['Authorization'] : '';
    $log[] = [
        'method' => $method,
        'path' => $path,
        'query' => $query,
        'auth' => $auth,
        'body' => $method === 'POST' && strpos($path, '/v1/jobs') === 0 ? strlen($args['body']) : $args['body'],
    ];
    update_option('make_pdf_accessible_e2e_api_log', $log, false);
    // One-click connect: the code from the (faked) connect page buys a key, no auth needed.
    if ($method === 'POST' && $path === '/v1/connect/token') {
        $sent = json_decode($args['body'], true);
        if (!is_array($sent) || $sent['code'] !== 'e2e-code' || strlen((string) $sent['code_verifier']) < 43) {
            return make_pdf_accessible_e2e_reply(400, ['error_code' => 'INVALID_CODE', 'message' => 'this code is not valid']);
        }
        return make_pdf_accessible_e2e_reply(200, [
            'api_key' => 'mpa_conn_e2e',
            'webhook_secret' => 'whsec_e2e_connect',
            'connector' => ['id' => 'c1', 'external_id' => home_url(), 'name' => 'E2E site'],
            'account' => ['email' => 'webmaster@e2e.test'],
            'tenant' => ['id' => 't1', 'name' => 'E2E College', 'plan' => 'free'],
            'dashboard_url' => null,
        ]);
    }
    if ($auth !== 'Bearer mpa_conn_e2e') {
        return make_pdf_accessible_e2e_reply(401, ['error_code' => 'INVALID_API_KEY', 'message' => 'bad key']);
    }

    $job = function ($id, $status) {
        return [
            'id' => $id,
            'document_id' => '00000000-0000-4000-8000-00000000d0c0',
            'status' => $status,
            'links' => $status === 'completed'
                ? ['output' => MAKE_PDF_ACCESSIBLE_E2E_API . "/v1/jobs/$id/output"]
                : [],
        ];
    };
    $pdf_job = '00000000-0000-4000-8000-0000000000a1';
    $html_job = '00000000-0000-4000-8000-0000000000b2';

    if ($method === 'GET' && $path === '/v1/connectors/me') {
        return make_pdf_accessible_e2e_reply(200, ['connector' => ['id' => 'c1', 'name' => 'E2E site']]);
    }
    if ($method === 'POST' && $path === '/v1/connectors/me/revoke') {
        return make_pdf_accessible_e2e_reply(204, '');
    }
    if ($method === 'POST' && $path === '/v1/jobs') {
        $html = strpos($query, 'profile=html_first') !== false;
        return make_pdf_accessible_e2e_reply(202, $job($html ? $html_job : $pdf_job, 'queued'));
    }
    if ($method === 'GET' && preg_match('#^/v1/jobs/([0-9a-f-]+)$#', $path, $m)) {
        return make_pdf_accessible_e2e_reply(200, $job($m[1], 'completed'));
    }
    if ($method === 'GET' && $path === "/v1/jobs/$pdf_job/output") {
        return make_pdf_accessible_e2e_reply(200, "%PDF-1.7\n% E2E-TAGGED-PDF\n%%EOF\n", 'application/pdf');
    }
    if ($method === 'GET' && $path === "/v1/jobs/$html_job/output") {
        return make_pdf_accessible_e2e_reply(
            200,
            '<!doctype html><html lang="en"><head><title>x</title><script>alert(1)</script></head>'
            . '<body><main><h1>E2E Handbook</h1><p>E2E-HTML-BODY</p><script>alert(2)</script></main></body></html>',
            'text/html; charset=utf-8'
        );
    }
    if ($method === 'POST' && $path === '/v1/publications') {
        return make_pdf_accessible_e2e_reply(201, ['publication' => json_decode($args['body'], true)]);
    }
    return make_pdf_accessible_e2e_reply(404, ['error_code' => 'NOT_FOUND', 'message' => $path]);
}, 10, 3);

/*
 * The service's connect page, played in process: a redirect to it goes straight back to the
 * site's return_url with the answer in the option make_pdf_accessible_e2e_connect_answer
 * (a query string, such as code=e2e-code or error=access_denied). The request is kept in
 * make_pdf_accessible_e2e_connect_request for the test to check.
 */
add_filter('wp_redirect', function ($location) {
    if (strpos((string) $location, MAKE_PDF_ACCESSIBLE_E2E_API . '/connect/wordpress?') !== 0) {
        return $location;
    }
    parse_str((string) wp_parse_url($location, PHP_URL_QUERY), $asked);
    update_option('make_pdf_accessible_e2e_connect_request', $asked, false);
    parse_str((string) get_option('make_pdf_accessible_e2e_connect_answer', 'code=e2e-code'), $answer);
    $answer['state'] = $asked['state'];
    return add_query_arg(array_map('rawurlencode', $answer), $asked['return_url']);
});

add_action('init', function () {
    // ?e2e_connect_request=1: what the site last asked the connect page for.
    if (isset($_GET['e2e_connect_request'])) {
        wp_send_json(get_option('make_pdf_accessible_e2e_connect_request', null));
    }
    // ?e2e_upload_pdf=name: a new PDF attachment; answers its id and URL.
    if (isset($_GET['e2e_upload_pdf'])) {
        require_once WP_PLUGIN_DIR . '/make-pdf-accessible/tests/fixtures/pdf-builder.php';
        $name = sanitize_file_name(wp_unslash($_GET['e2e_upload_pdf']));
        $upload = wp_upload_bits("$name.pdf", null, make_pdf_accessible_test_build_pdf(make_pdf_accessible_test_text_objects()));
        $id = wp_insert_attachment(['post_mime_type' => 'application/pdf', 'post_title' => $name, 'post_status' => 'inherit'], $upload['file']);
        wp_send_json(['id' => $id, 'url' => wp_get_attachment_url($id)]);
    }
    // ?e2e_complete=ID: what WP-Cron would run after the webhook or the poll.
    if (isset($_GET['e2e_complete'])) {
        do_action('make_pdf_accessible_complete', absint($_GET['e2e_complete']));
        wp_send_json(['ok' => true]);
    }
    // ?e2e_attachment=ID: the attachment's publish-back state.
    if (isset($_GET['e2e_attachment'])) {
        $id = absint($_GET['e2e_attachment']);
        $page = (int) get_post_meta($id, '_make_pdf_accessible_page_id', true);
        wp_send_json([
            'status' => get_post_meta($id, '_make_pdf_accessible_status', true),
            'job' => get_post_meta($id, '_make_pdf_accessible_job_id', true),
            'error' => get_post_meta($id, '_make_pdf_accessible_error', true),
            'url' => wp_get_attachment_url($id),
            'page' => $page,
            'page_status' => $page ? get_post_status($page) : null,
            'page_url' => $page ? get_permalink($page) : null,
            'page_content' => $page ? get_post_field('post_content', $page) : null,
        ]);
    }
    // ?e2e_publish=ID: publish a page, as an editor would.
    if (isset($_GET['e2e_publish'])) {
        wp_publish_post(absint($_GET['e2e_publish']));
        wp_send_json(['ok' => true, 'url' => get_permalink(absint($_GET['e2e_publish']))]);
    }
    // ?e2e_api_log=1: the fake API's calls; ?e2e_api_log=clear forgets them.
    if (isset($_GET['e2e_api_log'])) {
        if ($_GET['e2e_api_log'] === 'clear') {
            delete_option('make_pdf_accessible_e2e_api_log');
        }
        wp_send_json(get_option('make_pdf_accessible_e2e_api_log', []));
    }
}, 1);

/*
 * ?e2e_as_path=/wp-content/uploads/x.pdf: answer as if that path had been requested and
 * matched nothing. Apache and nginx hand a missing upload to WordPress, which runs its 404
 * handling; WordPress Playground answers a missing static file itself with an error, so the
 * suite replays the path here. The plugin's own template_redirect hook does the rest.
 */
add_action('template_redirect', function () {
    if (!isset($_GET['e2e_as_path'])) {
        return;
    }
    global $wp_query;
    $_SERVER['REQUEST_URI'] = wp_unslash($_GET['e2e_as_path']);
    $wp_query->set_404();
    status_header(404);
}, -10);
