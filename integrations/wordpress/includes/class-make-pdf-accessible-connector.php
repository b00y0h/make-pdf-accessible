<?php
/**
 * Publish-back (Integrations PRD, feature 1): sends a PDF to Make PDF Accessible with the
 * site's connector key, waits for the job, and puts the result where visitors find it.
 *
 * - Replace PDF: the tagged PDF takes the original's place at the same address; the original
 *   is kept beside it as "<name>-original.pdf".
 * - Draft page / publish page: the HTML version becomes a page that links the original as a
 *   download. Once the page is published, the old PDF address answers a 301 to it.
 *
 * The service is told about each publish-back (POST /v1/publications) and checks it from its
 * side. Jobs finish through the signed `job.completed` webhook when a signing secret is set,
 * and through a five-minute poll either way.
 */

if (!defined('ABSPATH')) {
    exit;
}

class Make_PDF_Accessible_Connector {
    const DEFAULT_API_BASE = 'https://app.makepdfaccessible.com';
    const POLICIES = ['replace_pdf', 'draft_html', 'auto_publish'];
    const SIGNATURE_TOLERANCE = 300;
    const META_JOB = '_make_pdf_accessible_job_id';
    const META_DOCUMENT = '_make_pdf_accessible_id';
    const META_STATUS = '_make_pdf_accessible_status';
    const META_POLICY = '_make_pdf_accessible_policy';
    const META_PAGE = '_make_pdf_accessible_page_id';
    const META_ERROR = '_make_pdf_accessible_error';
    const META_ORIGINAL = '_make_pdf_accessible_original_file';
    const META_SOURCE = '_make_pdf_accessible_source_attachment';
    const REDIRECTS_OPTION = 'make_pdf_accessible_redirects';
    const ACTIVE_STATUSES = ['queued', 'processing'];
    /** How many selected PDFs a bulk send uploads during the request itself. */
    const SEND_NOW = 10;

    public function register() {
        add_filter('cron_schedules', [$this, 'cron_schedules']);
        add_action('init', [$this, 'schedule_poll']);
        add_action('make_pdf_accessible_poll', [$this, 'poll']);
        add_action('make_pdf_accessible_submit', [$this, 'submit']);
        add_action('make_pdf_accessible_complete', [$this, 'complete']);
        add_action('add_attachment', [$this, 'on_upload']);
        add_action('rest_api_init', [$this, 'register_routes']);
        add_action('transition_post_status', [$this, 'on_page_status'], 10, 3);
        add_action('template_redirect', [$this, 'redirect_old_pdf'], 0);
        add_filter('post_mime_types', [$this, 'pdf_mime_type']);

        if (is_admin()) {
            add_filter('bulk_actions-upload', [$this, 'bulk_action']);
            add_filter('handle_bulk_actions-upload', [$this, 'handle_bulk_action'], 10, 3);
            add_action('admin_post_make_pdf_accessible_submit', [$this, 'handle_row_action']);
            add_action('admin_post_make_pdf_accessible_submit_many', [$this, 'handle_send_selected']);
            add_filter('manage_media_columns', [$this, 'media_column']);
            add_action('manage_media_custom_column', [$this, 'media_column_value'], 10, 2);
            add_action('admin_enqueue_scripts', [$this, 'enqueue_media']);
            add_action('admin_notices', [$this, 'admin_notice']);
        }
    }

    // --- pure helpers (tests/connector-test.php) --------------------------------------------

    /**
     * Checks `X-MPA-Signature: t=<unix seconds>, v1=<hex HMAC-SHA256 of "<t>.<body>">` and
     * refuses one more than five minutes old.
     */
    public static function verify_signature($secret, $body, $header, $now = null) {
        if (!is_string($secret) || $secret === '' || !is_string($header)) {
            return false;
        }
        $parts = [];
        foreach (explode(',', $header) as $part) {
            $pair = explode('=', trim($part), 2);
            if (count($pair) === 2) {
                $parts[$pair[0]] = $pair[1];
            }
        }
        if (!isset($parts['t'], $parts['v1']) || !ctype_digit($parts['t'])) {
            return false;
        }
        $now = $now === null ? time() : $now;
        if (abs($now - (int) $parts['t']) > self::SIGNATURE_TOLERANCE) {
            return false;
        }
        $expected = hash_hmac('sha256', $parts['t'] . '.' . $body, $secret);
        return hash_equals($expected, strtolower($parts['v1']));
    }

    /** The job profile a publish policy needs. */
    public static function profile_for($policy) {
        return $policy === 'replace_pdf' ? 'pdf_ua1_standard' : 'html_first';
    }

    public static function policy($value) {
        return in_array($value, self::POLICIES, true) ? $value : 'replace_pdf';
    }

    /** "report.pdf" -> "report-original.pdf", in the same folder. */
    public static function original_path($path) {
        $info = pathinfo($path);
        $dir = isset($info['dirname']) && $info['dirname'] !== '.' ? $info['dirname'] . '/' : '';
        $ext = isset($info['extension']) ? '.' . $info['extension'] : '';
        return $dir . $info['filename'] . '-original' . $ext;
    }

    /** The page's content: the inside of <main>, else of <body>, without scripts or styles. */
    public static function extract_body($html) {
        if (!is_string($html) || $html === '') {
            return '';
        }
        $html = preg_replace('#<(script|style|template)\b[^>]*>.*?</\1>#is', '', $html);
        foreach (['main', 'body'] as $tag) {
            if (preg_match('#<' . $tag . '\b[^>]*>(.*)</' . $tag . '>#is', $html, $m)) {
                return trim($m[1]);
            }
        }
        return trim($html);
    }

    /** The path a request asks for, as the redirect map stores it. */
    public static function request_path($uri) {
        $path = wp_parse_url((string) $uri, PHP_URL_PATH);
        if (!is_string($path) || $path === '') {
            return '';
        }
        return rawurldecode($path);
    }

    /** What the attachment should show for a job's status. */
    public static function status_for($job) {
        $status = isset($job['status']) ? $job['status'] : '';
        if (in_array($status, ['completed', 'partial', 'failed', 'cancelled'], true)) {
            return $status === 'cancelled' ? 'failed' : $status;
        }
        return $status === 'queued' ? 'queued' : 'processing';
    }

    /**
     * Whether an absolute URL is on the service's own scheme and host, so the connector key
     * is never sent anywhere else (job links come from the service's answers).
     */
    public static function is_service_url($url, $base) {
        $a = wp_parse_url((string) $url);
        $b = wp_parse_url((string) $base);
        if (!is_array($a) || !is_array($b) || empty($a['host']) || empty($b['host'])) {
            return false;
        }
        $port = function ($parts) {
            return isset($parts['port']) ? (int) $parts['port'] : 0;
        };
        return strtolower(isset($a['scheme']) ? $a['scheme'] : '') === strtolower(isset($b['scheme']) ? $b['scheme'] : '')
            && strtolower($a['host']) === strtolower($b['host'])
            && $port($a) === $port($b);
    }

    // --- settings -------------------------------------------------------------------------

    public static function api_base() {
        $base = get_option('make_pdf_accessible_api_base', '');
        $base = $base ? $base : self::DEFAULT_API_BASE;
        return untrailingslashit(apply_filters('make_pdf_accessible_api_base', $base));
    }

    private function key() {
        return (string) get_option('make_pdf_accessible_api_key', '');
    }

    public static function webhook_url() {
        return rest_url('make-pdf-accessible/v1/webhook');
    }

    /** GET /v1/connectors/me, cached for five minutes; the settings page shows it. */
    public function connection_status($fresh = false) {
        if ($this->key() === '') {
            return ['ok' => false, 'message' => 'No connector key yet.'];
        }
        $cached = $fresh ? false : get_transient('make_pdf_accessible_connection');
        if (is_array($cached)) {
            return $cached;
        }
        list($status, $body) = $this->api('GET', '/v1/connectors/me');
        $result = $status === 200 && isset($body['connector'])
            ? [
                'ok' => true,
                'message' => sprintf('Connected as %s.', $body['connector']['name']),
                'name' => (string) $body['connector']['name'],
                'tenant' => isset($body['tenant']) && is_array($body['tenant']) ? $body['tenant'] : null,
            ]
            : ['ok' => false, 'message' => $this->error_text($status, $body), 'status' => $status];
        set_transient('make_pdf_accessible_connection', $result, 5 * MINUTE_IN_SECONDS);
        return $result;
    }

    // --- the API --------------------------------------------------------------------------

    /**
     * One request to the service. Returns [status, decoded JSON or raw body]; status 0 when the
     * request itself failed.
     */
    private function api($method, $path, $body = null, $headers = [], $raw = false) {
        $url = strpos($path, 'http') === 0 ? $path : self::api_base() . $path;
        if (!self::is_service_url($url, self::api_base())) {
            return [0, ['message' => 'The service sent a link to another host, so it was not followed.']];
        }
        $args = [
            'method' => $method,
            'timeout' => 60,
            'headers' => array_merge(
                [
                    'Authorization' => 'Bearer ' . $this->key(),
                    'User-Agent' => 'MakePDFAccessible-WordPress/' . MAKE_PDF_ACCESSIBLE_VERSION,
                ],
                $headers
            ),
        ];
        if ($body !== null) {
            $args['body'] = $body;
        }
        $response = wp_remote_request($url, $args);
        if (is_wp_error($response)) {
            return [0, ['message' => $response->get_error_message()]];
        }
        $status = (int) wp_remote_retrieve_response_code($response);
        $text = wp_remote_retrieve_body($response);
        if ($raw && $status === 200) {
            return [$status, $text];
        }
        $decoded = json_decode($text, true);
        return [$status, is_array($decoded) ? $decoded : ['message' => substr($text, 0, 300)]];
    }

    /**
     * Trades the one-time code from the connect page, with this site's PKCE verifier, for a
     * connector key and webhook secret (POST /v1/connect/token). Returns the answer, or a
     * WP_Error.
     */
    public static function exchange_code($code, $verifier) {
        $response = wp_remote_post(self::api_base() . '/v1/connect/token', [
            'timeout' => 30,
            'headers' => [
                'Content-Type' => 'application/json',
                'User-Agent' => 'MakePDFAccessible-WordPress/' . MAKE_PDF_ACCESSIBLE_VERSION,
            ],
            'body' => wp_json_encode(['code' => (string) $code, 'code_verifier' => (string) $verifier]),
        ]);
        if (is_wp_error($response)) {
            return $response;
        }
        $status = (int) wp_remote_retrieve_response_code($response);
        $body = json_decode(wp_remote_retrieve_body($response), true);
        if ($status !== 200 || !is_array($body) || empty($body['api_key'])) {
            $message = is_array($body) && isset($body['message']) ? $body['message'] : 'no answer';
            return new WP_Error('make_pdf_accessible_connect', sprintf('The service answered %d: %s', $status, $message));
        }
        return $body;
    }

    /** Revokes this site's own key on the service (POST /v1/connectors/me/revoke). */
    public function revoke_self() {
        if ($this->key() === '') {
            return true;
        }
        list($status) = $this->api('POST', '/v1/connectors/me/revoke');
        // 401 or 403: the key no longer works anyway.
        return in_array($status, [204, 401, 403], true);
    }

    private function error_text($status, $body) {
        $message = is_array($body) && isset($body['message']) ? $body['message'] : 'no answer';
        return $status ? sprintf('The service answered %d: %s', $status, $message) : $message;
    }

    private function fail($attachment_id, $message) {
        update_post_meta($attachment_id, self::META_STATUS, 'failed');
        update_post_meta($attachment_id, self::META_ERROR, $message);
        do_action('make_pdf_accessible_log', $message);
    }

    /** Send one PDF attachment as a job. */
    public function submit($attachment_id) {
        $attachment_id = (int) $attachment_id;
        if (get_post_mime_type($attachment_id) !== 'application/pdf') {
            return false;
        }
        if ($this->key() === '') {
            $this->fail($attachment_id, 'No connector key is set.');
            return false;
        }
        $file = get_attached_file($attachment_id);
        if (!$file || !is_readable($file)) {
            $this->fail($attachment_id, 'The PDF file could not be read.');
            return false;
        }
        $policy = self::policy(get_option('make_pdf_accessible_publish_policy', 'replace_pdf'));
        $bytes = file_get_contents($file); // phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents -- A local upload.
        list($status, $job) = $this->api(
            'POST',
            '/v1/jobs?profile=' . rawurlencode(self::profile_for($policy)),
            $bytes,
            [
                'Content-Type' => 'application/pdf',
                'X-Filename' => rawurlencode(wp_basename($file)),
            ]
        );
        if (($status !== 200 && $status !== 202) || empty($job['id'])) {
            $this->fail($attachment_id, $this->error_text($status, $job));
            return false;
        }
        update_post_meta($attachment_id, self::META_JOB, $job['id']);
        if (!empty($job['document_id'])) {
            update_post_meta($attachment_id, self::META_DOCUMENT, $job['document_id']);
        }
        update_post_meta($attachment_id, self::META_POLICY, $policy);
        update_post_meta($attachment_id, self::META_STATUS, self::status_for($job));
        delete_post_meta($attachment_id, self::META_ERROR);
        if (in_array(self::status_for($job), ['completed', 'partial', 'failed'], true)) {
            $this->finish($attachment_id, $job);
        }
        return true;
    }

    /** Look the job up and finish the attachment if the job is done. */
    public function complete($attachment_id) {
        $attachment_id = (int) $attachment_id;
        $job_id = get_post_meta($attachment_id, self::META_JOB, true);
        if (!$job_id) {
            return;
        }
        list($status, $job) = $this->api('GET', '/v1/jobs/' . rawurlencode($job_id));
        if ($status !== 200) {
            do_action('make_pdf_accessible_log', $this->error_text($status, $job));
            return;
        }
        $state = self::status_for($job);
        update_post_meta($attachment_id, self::META_STATUS, $state);
        if (in_array($state, ['completed', 'partial', 'failed'], true)) {
            $this->finish($attachment_id, $job);
        }
    }

    private function finish($attachment_id, $job) {
        if (self::status_for($job) === 'failed') {
            $error = isset($job['error']['message']) ? $job['error']['message'] : 'The job failed.';
            $this->fail($attachment_id, $error);
            return;
        }
        if (empty($job['links']['output'])) {
            $this->fail($attachment_id, 'The finished job has no output.');
            return;
        }
        list($status, $output) = $this->api('GET', $job['links']['output'], null, [], true);
        if ($status !== 200 || !is_string($output)) {
            $this->fail($attachment_id, $this->error_text($status, $output));
            return;
        }
        $policy = self::policy(get_post_meta($attachment_id, self::META_POLICY, true));
        if ($policy === 'replace_pdf') {
            $this->replace_pdf($attachment_id, $job, $output);
        } else {
            $this->make_page($attachment_id, $job, $output, $policy === 'auto_publish');
        }
    }

    /** Copy the original beside the file once, so it can be offered as a download. */
    private function keep_original($attachment_id, $file) {
        $original = get_post_meta($attachment_id, self::META_ORIGINAL, true);
        if ($original && file_exists($original)) {
            return $original;
        }
        $original = self::original_path($file);
        if (!file_exists($original) && !copy($file, $original)) { // phpcs:ignore WordPress.WP.AlternativeFunctions -- Copies within the uploads folder.
            return '';
        }
        update_post_meta($attachment_id, self::META_ORIGINAL, $original);
        return $original;
    }

    private function original_url($attachment_id, $original) {
        $url = wp_get_attachment_url($attachment_id);
        return trailingslashit(dirname($url)) . rawurlencode(wp_basename($original));
    }

    private function replace_pdf($attachment_id, $job, $pdf) {
        if (strpos($pdf, '%PDF') !== 0) {
            $this->fail($attachment_id, 'The service did not return a PDF.');
            return;
        }
        $file = get_attached_file($attachment_id);
        if (!$this->keep_original($attachment_id, $file)) {
            $this->fail($attachment_id, 'The original could not be kept, so it was not replaced.');
            return;
        }
        if (file_put_contents($file, $pdf) === false) { // phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_file_put_contents -- Writing the attachment's own file.
            $this->fail($attachment_id, 'The tagged PDF could not be written.');
            return;
        }
        $meta = wp_get_attachment_metadata($attachment_id);
        $meta = is_array($meta) ? $meta : [];
        $meta['filesize'] = strlen($pdf);
        wp_update_attachment_metadata($attachment_id, $meta);
        update_post_meta($attachment_id, self::META_STATUS, 'published');
        $this->record($attachment_id, $job['id'], [
            'kind' => 'replace_pdf',
            'target_url' => wp_get_attachment_url($attachment_id),
            'target_ref' => 'attachment:' . $attachment_id,
        ]);
    }

    private function make_page($attachment_id, $job, $html, $publish) {
        $file = get_attached_file($attachment_id);
        $original = $this->keep_original($attachment_id, $file);
        $title = get_the_title($attachment_id);
        $content = '';
        if ($original) {
            $content .= sprintf(
                "<!-- wp:paragraph -->\n<p><a href=\"%s\">%s</a></p>\n<!-- /wp:paragraph -->\n\n",
                esc_url($this->original_url($attachment_id, $original)),
                esc_html(sprintf('Download the original PDF (%s)', $title))
            );
        }
        $content .= "<!-- wp:html -->\n" . wp_kses_post(self::extract_body($html)) . "\n<!-- /wp:html -->";
        $existing = (int) get_post_meta($attachment_id, self::META_PAGE, true);
        $postarr = [
            'post_type' => 'page',
            'post_title' => $title,
            'post_content' => $content,
            'post_status' => 'draft',
            'meta_input' => [self::META_SOURCE => $attachment_id],
        ];
        if ($existing && get_post($existing)) {
            $postarr['ID'] = $existing;
            unset($postarr['post_status']);
        } else {
            // Drafts get no slug of their own, and wp_publish_post() does not add one, so a
            // page published that way would link to the front page. Name it up front.
            $postarr['post_name'] = wp_unique_post_slug(sanitize_title($title), 0, 'publish', 'page', 0);
        }
        $page_id = wp_insert_post(wp_slash($postarr), true);
        if (is_wp_error($page_id)) {
            $this->fail($attachment_id, $page_id->get_error_message());
            return;
        }
        update_post_meta($attachment_id, self::META_PAGE, $page_id);
        update_post_meta($attachment_id, self::META_STATUS, 'draft_ready');
        update_post_meta($attachment_id, '_make_pdf_accessible_job_for_page', $job['id']);
        if ($publish) {
            wp_publish_post($page_id); // on_page_status does the rest
        }
    }

    /** When a page made from a PDF goes live: move the old address to it and tell the service. */
    public function on_page_status($new_status, $old_status, $post) {
        if ($new_status !== 'publish' || $old_status === 'publish' || $post->post_type !== 'page') {
            return;
        }
        $attachment_id = (int) get_post_meta($post->ID, self::META_SOURCE, true);
        if (!$attachment_id) {
            return;
        }
        $old_url = wp_get_attachment_url($attachment_id);
        $redirect = (bool) get_option('make_pdf_accessible_redirect', true);
        $file = get_attached_file($attachment_id);
        $original = get_post_meta($attachment_id, self::META_ORIGINAL, true);
        if ($redirect && $original && file_exists($original)) {
            // The old file goes, so requests for its address reach WordPress, which redirects
            // them; the attachment now points at the kept original.
            $map = get_option(self::REDIRECTS_OPTION, []);
            $map = is_array($map) ? $map : [];
            $map[self::request_path($old_url)] = (int) $post->ID;
            update_option(self::REDIRECTS_OPTION, $map, true);
            if ($file && file_exists($file) && $file !== $original) {
                wp_delete_file($file);
            }
            update_attached_file($attachment_id, $original);
        }
        update_post_meta($attachment_id, self::META_STATUS, 'published');
        $job_id = get_post_meta($attachment_id, '_make_pdf_accessible_job_for_page', true);
        if ($job_id) {
            $this->record($attachment_id, $job_id, array_filter([
                'kind' => 'html_page',
                'target_url' => get_permalink($post->ID),
                'target_ref' => 'page:' . $post->ID,
                'redirect_from_url' => $redirect ? $old_url : null,
            ]));
        }
    }

    private function record($attachment_id, $job_id, $fields) {
        list($status, $body) = $this->api(
            'POST',
            '/v1/publications',
            wp_json_encode(array_merge(['job_id' => $job_id], $fields)),
            ['Content-Type' => 'application/json']
        );
        if ($status !== 201) {
            update_post_meta($attachment_id, self::META_ERROR, 'Published here, but the service was not told: ' . $this->error_text($status, $body));
        }
    }

    public function redirect_old_pdf() {
        if (!is_404()) {
            return;
        }
        $map = get_option(self::REDIRECTS_OPTION, []);
        $path = self::request_path(isset($_SERVER['REQUEST_URI']) ? wp_unslash($_SERVER['REQUEST_URI']) : ''); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- Only compared with stored paths.
        if (is_array($map) && isset($map[$path]) && get_post_status($map[$path]) === 'publish') {
            wp_safe_redirect(get_permalink($map[$path]), 301);
            exit;
        }
    }

    // --- webhook and poll -----------------------------------------------------------------

    public function register_routes() {
        register_rest_route('make-pdf-accessible/v1', '/webhook', [
            'methods' => 'POST',
            'callback' => [$this, 'webhook'],
            // Anyone may call it; the signature decides what is accepted.
            'permission_callback' => '__return_true',
        ]);
    }

    public function webhook($request) {
        $body = $request->get_body();
        $secret = (string) get_option('make_pdf_accessible_webhook_secret', '');
        if (!self::verify_signature($secret, $body, (string) $request->get_header('x-mpa-signature'))) {
            return new WP_REST_Response(['message' => 'bad signature'], 401);
        }
        $event = json_decode($body, true);
        $job_id = isset($event['data']['job']['id']) ? $event['data']['job']['id'] : '';
        $type = isset($event['type']) ? $event['type'] : '';
        if ($job_id && in_array($type, ['job.completed', 'job.failed', 'job.partial'], true)) {
            $found = get_posts([
                'post_type' => 'attachment',
                'post_status' => 'inherit',
                'fields' => 'ids',
                'posts_per_page' => 1,
                'meta_key' => self::META_JOB, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key -- One attachment by job id.
                'meta_value' => $job_id, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_value -- As above.
            ]);
            if ($found) {
                wp_schedule_single_event(time(), 'make_pdf_accessible_complete', [(int) $found[0]]);
                spawn_cron();
            }
        }
        return new WP_REST_Response(['ok' => true], 200);
    }

    public static function deactivate() {
        wp_clear_scheduled_hook('make_pdf_accessible_poll');
    }

    public function cron_schedules($schedules) {
        $schedules['make_pdf_accessible_five_minutes'] = [
            'interval' => 5 * MINUTE_IN_SECONDS,
            'display' => 'Every five minutes (Make PDF Accessible)',
        ];
        return $schedules;
    }

    public function schedule_poll() {
        if (!wp_next_scheduled('make_pdf_accessible_poll')) {
            wp_schedule_event(time() + 300, 'make_pdf_accessible_five_minutes', 'make_pdf_accessible_poll');
        }
    }

    /** Jobs still running, in case a webhook never arrives. */
    public function poll() {
        $ids = get_posts([
            'post_type' => 'attachment',
            'post_status' => 'inherit',
            'fields' => 'ids',
            'posts_per_page' => 20,
            'meta_query' => [['key' => self::META_STATUS, 'value' => self::ACTIVE_STATUSES, 'compare' => 'IN']], // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_query -- A handful of running jobs.
        ]);
        foreach ($ids as $id) {
            if (get_post_meta($id, self::META_JOB, true)) {
                $this->complete($id);
            } else {
                $this->submit($id); // queued, and its own cron event never ran
            }
        }
    }

    // --- admin ----------------------------------------------------------------------------

    public function on_upload($attachment_id) {
        if (get_post_mime_type($attachment_id) !== 'application/pdf'
            || !get_option('make_pdf_accessible_auto_process', false)
            || $this->key() === '') {
            return;
        }
        update_post_meta($attachment_id, self::META_STATUS, 'queued');
        wp_schedule_single_event(time() + 5, 'make_pdf_accessible_submit', [(int) $attachment_id]);
    }

    public function handle_row_action() {
        $id = isset($_GET['attachment']) ? absint($_GET['attachment']) : 0; // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- The nonce names the attachment, so it is read first and checked next.
        check_admin_referer('make_pdf_accessible_submit_' . $id);
        if (!current_user_can('upload_files') || !current_user_can('edit_post', $id)) {
            wp_die(esc_html__('You cannot do that.', 'make-pdf-accessible'));
        }
        $ok = $this->submit($id);
        wp_safe_redirect(add_query_arg('make_pdf_accessible_sent', $ok ? 1 : 0, self::back_url()));
        exit;
    }

    /** The admin screen the request came from (the Media Library or the file's edit screen). */
    private static function back_url() {
        $referer = wp_get_referer();
        $back = $referer && strpos($referer, admin_url()) === 0 ? $referer : admin_url('upload.php');
        $back = remove_query_arg('make_pdf_accessible_sent', $back);
        // The list view's bulk form leaves its fields in the address; other screens need theirs.
        if (strpos((string) wp_parse_url($back, PHP_URL_PATH), '/upload.php') !== false) {
            $back = remove_query_arg(['action', 'action2', 'media', '_wpnonce', '_wp_http_referer'], $back);
        }
        return $back;
    }

    /** The button that sends one PDF, as a link so it also works inside other forms. */
    public static function send_button($attachment_id, $again = false) {
        $url = wp_nonce_url(
            admin_url('admin-post.php?action=make_pdf_accessible_submit&attachment=' . (int) $attachment_id),
            'make_pdf_accessible_submit_' . (int) $attachment_id
        );
        return sprintf(
            '<a href="%s" class="button %s">%s</a>',
            esc_url($url),
            $again ? 'button-secondary' : 'button-primary',
            esc_html($again ? __('Make accessible again', 'make-pdf-accessible') : __('Make accessible', 'make-pdf-accessible'))
        );
    }

    public static function status_label($status) {
        $labels = [
            'queued' => __('Waiting to be sent', 'make-pdf-accessible'),
            'processing' => __('Being made accessible', 'make-pdf-accessible'),
            'completed' => __('Accessible version ready', 'make-pdf-accessible'),
            'partial' => __('Partly done: some pages need review', 'make-pdf-accessible'),
            'draft_ready' => __('Draft page ready to review', 'make-pdf-accessible'),
            'published' => __('Accessible version published', 'make-pdf-accessible'),
            'failed' => __('Failed', 'make-pdf-accessible'),
        ];
        return isset($labels[$status]) ? $labels[$status] : (string) $status;
    }

    /**
     * A PDF's status and what can be done next: the send button, a link to the page made from
     * it, the last error. Shown on the file's edit screen, in the grid view's details and in
     * the list view's Accessibility column.
     */
    public static function status_html($attachment_id, $compact = false) {
        $status = get_post_meta($attachment_id, self::META_STATUS, true);
        $error = get_post_meta($attachment_id, self::META_ERROR, true);
        $page = (int) get_post_meta($attachment_id, self::META_PAGE, true);
        $out = '';
        if (!$status) {
            if (!$compact) {
                $out .= '<p>' . esc_html__('Not sent yet.', 'make-pdf-accessible') . '</p>';
            }
        } else {
            $out .= sprintf(
                $compact ? '<p><strong>%s</strong></p>' : '<p><strong>%s</strong> %s</p>',
                $compact ? esc_html(self::status_label($status)) : esc_html__('Status:', 'make-pdf-accessible'),
                esc_html(self::status_label($status))
            );
            if ($page && get_post($page)) {
                $out .= sprintf('<p><a href="%s">%s</a></p>', esc_url(get_edit_post_link($page)), esc_html__('Edit the accessible page', 'make-pdf-accessible'));
            }
            if ($error) {
                $out .= sprintf('<p class="description">%s</p>', esc_html($error));
            }
        }
        // A running job has no button. A file queued for WP-Cron but not sent yet (an
        // automatic upload, or past the first ten of a bulk send) can be sent now.
        $waiting = $status === 'queued' && !get_post_meta($attachment_id, self::META_JOB, true);
        $running = in_array($status, self::ACTIVE_STATUSES, true) && !$waiting;
        if (!$running && current_user_can('upload_files') && current_user_can('edit_post', $attachment_id)) {
            $out .= '<p>' . self::send_button($attachment_id, (bool) $status && !in_array($status, ['failed', 'queued'], true)) . '</p>';
        }
        return $out;
    }

    /** "PDFs" in the Media Library's type filter, in both the list and the grid. */
    public function pdf_mime_type($types) {
        $types['application/pdf'] = [
            __('PDFs', 'make-pdf-accessible'),
            __('Manage PDFs', 'make-pdf-accessible'),
            /* translators: %s: number of PDFs */
            _n_noop('PDF <span class="count">(%s)</span>', 'PDFs <span class="count">(%s)</span>', 'make-pdf-accessible'),
        ];
        return $types;
    }

    public function media_column($columns) {
        $columns['make_pdf_accessible'] = __('Accessibility', 'make-pdf-accessible');
        return $columns;
    }

    public function media_column_value($column, $attachment_id) {
        if ($column === 'make_pdf_accessible' && get_post_mime_type($attachment_id) === 'application/pdf') {
            echo self::status_html($attachment_id, true); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Escaped in status_html().
        }
    }

    public function enqueue_media($hook) {
        if ($hook !== 'upload.php' || !current_user_can('upload_files')) {
            return;
        }
        wp_enqueue_script('make-pdf-accessible-media', plugins_url('assets/media.js', MAKE_PDF_ACCESSIBLE_PLUGIN_FILE), [], MAKE_PDF_ACCESSIBLE_VERSION, true);
        wp_localize_script('make-pdf-accessible-media', 'makePdfAccessibleMedia', [
            'sendUrl' => admin_url('admin-post.php'),
            'nonce' => wp_create_nonce('make_pdf_accessible_submit_many'),
            'labelOne' => __('Make 1 selected PDF accessible', 'make-pdf-accessible'),
            /* translators: %d: number of selected PDFs */
            'labelMany' => __('Make %d selected PDFs accessible', 'make-pdf-accessible'),
        ]);
        wp_add_inline_style('common', '.column-make_pdf_accessible{width:16em}.column-make_pdf_accessible p{margin:0 0 .4em}.make-pdf-accessible-selected{margin-left:6px!important}.media-toolbar .make-pdf-accessible-selected{margin-right:10px!important}');
    }

    /** The grid view's "Make accessible" button for the files picked in Bulk select. */
    public function handle_send_selected() {
        check_admin_referer('make_pdf_accessible_submit_many');
        if (!current_user_can('upload_files')) {
            wp_die(esc_html__('You cannot do that.', 'make-pdf-accessible'));
        }
        $ids = isset($_POST['ids']) && is_array($_POST['ids']) ? array_map('absint', wp_unslash($_POST['ids'])) : [];
        $redirect = $this->handle_bulk_action(self::back_url(), 'make_pdf_accessible', $ids);
        wp_safe_redirect($redirect);
        exit;
    }

    public function bulk_action($actions) {
        $actions['make_pdf_accessible'] = __('Make accessible', 'make-pdf-accessible');
        return $actions;
    }

    public function handle_bulk_action($redirect, $action, $ids) {
        if ($action !== 'make_pdf_accessible') {
            return $redirect;
        }
        // The first few are sent now, so they don't wait on WP-Cron (which many sites run only
        // on visits, or not at all); the rest are queued and picked up by the five-minute check.
        $sent = 0;
        foreach ($ids as $id) {
            if (!current_user_can('edit_post', $id) || get_post_mime_type($id) !== 'application/pdf') {
                continue;
            }
            if ($sent < self::SEND_NOW) {
                if ($this->submit($id)) {
                    $sent++;
                }
                continue;
            }
            delete_post_meta($id, self::META_JOB);
            update_post_meta($id, self::META_STATUS, 'queued');
            wp_schedule_single_event(time() + $sent, 'make_pdf_accessible_submit', [(int) $id]);
            $sent++;
        }
        return add_query_arg('make_pdf_accessible_sent', $sent, $redirect);
    }

    public function admin_notice() {
        if (!isset($_GET['make_pdf_accessible_sent'])) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- Display only.
            return;
        }
        $sent = absint($_GET['make_pdf_accessible_sent']); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- Display only.
        printf(
            '<div class="notice notice-%s is-dismissible"><p>%s</p></div>',
            esc_attr($sent ? 'success' : 'error'),
            esc_html($sent
                ? sprintf('Sent %d PDF(s) to Make PDF Accessible. Their status shows on each file.', $sent)
                : 'The PDF was not sent. Its file details say why.')
        );
    }
}
