<?php
/**
 * The plugin's own screens under Settings → Make PDF Accessible, and one-click connect.
 *
 * Not connected: a welcome screen with the free local scan and a Connect button. Connect
 * sends the admin to the service's connect page (sign up or sign in, approve this site),
 * which sends them back with a one-time code. The code and this site's PKCE verifier buy
 * the connector key and webhook secret, so nobody copies a key by hand. Then a short setup
 * (publish policy, uploads, first PDFs) and, from then on, the connected home.
 */

if (!defined('ABSPATH')) {
    exit;
}

class Make_PDF_Accessible_Admin {
    const SLUG = 'make-pdf-accessible-settings';
    const ACCOUNT_OPTION = 'make_pdf_accessible_account';
    const SNOOZE_META = 'make_pdf_accessible_setup_snoozed_until';
    const DISMISS_META = 'make_pdf_accessible_setup_dismissed';
    const CONNECT_TTL = 1200;

    /** Pages each plan covers in a year (the free plan's are a one-off). */
    const PLAN_PAGES = ['free' => 50, 'starter' => 1500, 'team' => 7500, 'campus' => 50000];

    /** @var Make_PDF_Accessible_Connector */
    private $connector;

    /** @var Make_PDF_Accessible_Inventory */
    private $inventory;

    public function __construct(Make_PDF_Accessible_Connector $connector, Make_PDF_Accessible_Inventory $inventory) {
        $this->connector = $connector;
        $this->inventory = $inventory;
    }

    public function register() {
        add_action('admin_post_make_pdf_accessible_connect', [$this, 'start_connect']);
        add_action('admin_post_make_pdf_accessible_connect_return', [$this, 'finish_connect']);
        add_action('admin_post_make_pdf_accessible_setup', [$this, 'save_setup']);
        add_action('admin_post_make_pdf_accessible_disconnect', [$this, 'disconnect']);
        add_action('admin_post_make_pdf_accessible_snooze', [$this, 'snooze']);
        add_action('admin_post_make_pdf_accessible_dismiss', [$this, 'dismiss']);
        add_action('admin_notices', [$this, 'plugins_notice']);
        add_action('admin_enqueue_scripts', [$this, 'enqueue']);
        add_filter('plugin_action_links_' . plugin_basename(MAKE_PDF_ACCESSIBLE_PLUGIN_FILE), [$this, 'action_links']);
    }

    // --- helpers (tests/connector-test.php) ------------------------------------------------

    public static function url(array $args = []) {
        return add_query_arg(array_merge(['page' => self::SLUG], $args), admin_url('options-general.php'));
    }

    public static function base64url($bytes) {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    /** The S256 PKCE challenge for a verifier. */
    public static function challenge($verifier) {
        return self::base64url(hash('sha256', $verifier, true));
    }

    public static function connected() {
        return (string) get_option('make_pdf_accessible_api_key', '') !== '';
    }

    public static function plan_name($plan) {
        $names = ['free' => 'Free', 'starter' => 'Starter', 'team' => 'Team', 'campus' => 'Campus', 'system' => 'System'];
        return isset($names[$plan]) ? $names[$plan] : ucfirst((string) $plan);
    }

    /**
     * The PDFs to start with: those that need work, most-linked first, as many as fit in
     * $allowance pages. The rest come back marked as not fitting.
     *
     * @param array $rows Inventory rows (Make_PDF_Accessible_Inventory::rows()).
     * @return array<int, array{row: array, pages: int|null, fits: bool}>
     */
    public static function first_picks(array $rows, $allowance, $limit = 5) {
        $candidates = array_values(array_filter($rows, function ($row) {
            return $row['source'] === 'library' && $row['id'] > 0
                && Make_PDF_Accessible_Inventory::needs_work($row['status'])
                && !get_post_meta($row['id'], Make_PDF_Accessible_Connector::META_STATUS, true);
        }));
        usort($candidates, function ($a, $b) {
            $links = count($b['linked_from']) - count($a['linked_from']);
            return $links !== 0 ? $links : strcmp($a['name'], $b['name']);
        });
        $picks = [];
        $used = 0;
        foreach ($candidates as $row) {
            $pages = $row['analysis'] && null !== $row['analysis']['pages'] ? (int) $row['analysis']['pages'] : null;
            $fits = null !== $pages && ($allowance <= 0 || $used + $pages <= $allowance);
            if ($fits) {
                $used += $pages;
            }
            $picks[] = ['row' => $row, 'pages' => $pages, 'fits' => $fits];
            if (count($picks) >= $limit) {
                break;
            }
        }
        return $picks;
    }

    public static function issue_text($status) {
        if ($status === Make_PDF_Accessible_PDF_Analyzer::STATUS_NO_TEXT) {
            return __('Scanned image, no text', 'make-pdf-accessible');
        }
        if ($status === Make_PDF_Accessible_PDF_Analyzer::STATUS_UNTAGGED) {
            return __('Untagged: no headings or reading order', 'make-pdf-accessible');
        }
        return Make_PDF_Accessible_Inventory::status_label($status);
    }

    // --- connect -------------------------------------------------------------------------

    /** Sends the admin to the service's connect page, with a fresh state and PKCE challenge. */
    public function start_connect() {
        check_admin_referer('make_pdf_accessible_connect');
        if (!current_user_can('manage_options')) {
            wp_die(esc_html__('You cannot do that.', 'make-pdf-accessible'), '', ['response' => 403]);
        }
        $mode = isset($_POST['mode']) && $_POST['mode'] === 'signin' ? 'signin' : 'signup';
        $email = isset($_POST['email']) ? sanitize_email(wp_unslash($_POST['email'])) : '';
        $verifier = self::base64url(random_bytes(48));
        $state = self::base64url(random_bytes(24));
        set_transient('make_pdf_accessible_connect_' . $state, ['verifier' => $verifier, 'user' => get_current_user_id()], self::CONNECT_TTL);

        $params = [
            'site_url' => home_url('/'),
            'site_name' => wp_specialchars_decode(get_bloginfo('name'), ENT_QUOTES),
            'return_url' => admin_url('admin-post.php?action=make_pdf_accessible_connect_return'),
            'webhook_url' => Make_PDF_Accessible_Connector::webhook_url(),
            'state' => $state,
            'code_challenge' => self::challenge($verifier),
            'code_challenge_method' => 'S256',
            'mode' => $mode,
        ];
        if ($email) {
            $params['email'] = $email;
        }
        // The service's own address, which the admin set (or the default): not a local redirect.
        wp_redirect(Make_PDF_Accessible_Connector::api_base() . '/connect/wordpress?' . http_build_query($params, '', '&', PHP_QUERY_RFC3986)); // phpcs:ignore WordPress.Security.SafeRedirect.wp_redirect_wp_redirect
        exit;
    }

    /** The connect page sends the admin back here with ?code&state (or ?error&state). */
    public function finish_connect() {
        if (!current_user_can('manage_options')) {
            wp_die(esc_html__('You cannot do that.', 'make-pdf-accessible'), '', ['response' => 403]);
        }
        // The state is this request's CSRF token: made for this user, used once.
        $state = isset($_GET['state']) ? sanitize_text_field(wp_unslash($_GET['state'])) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $saved = $state !== '' ? get_transient('make_pdf_accessible_connect_' . $state) : false;
        if ($state !== '') {
            delete_transient('make_pdf_accessible_connect_' . $state);
        }
        if (!is_array($saved) || (int) $saved['user'] !== get_current_user_id()) {
            $this->back_with_error('expired');
        }
        if (isset($_GET['error'])) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            $this->back_with_error('cancelled');
        }
        $code = isset($_GET['code']) ? sanitize_text_field(wp_unslash($_GET['code'])) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended
        $answer = Make_PDF_Accessible_Connector::exchange_code($code, $saved['verifier']);
        if (is_wp_error($answer)) {
            set_transient('make_pdf_accessible_connect_error_' . get_current_user_id(), $answer->get_error_message(), 5 * MINUTE_IN_SECONDS);
            $this->back_with_error('failed');
        }

        update_option('make_pdf_accessible_api_key', sanitize_text_field($answer['api_key']));
        if (!empty($answer['webhook_secret'])) {
            update_option('make_pdf_accessible_webhook_secret', sanitize_text_field($answer['webhook_secret']));
        }
        update_option(self::ACCOUNT_OPTION, [
            'email' => isset($answer['account']['email']) ? sanitize_email($answer['account']['email']) : '',
            'tenant' => isset($answer['tenant']['name']) ? sanitize_text_field($answer['tenant']['name']) : '',
            'plan' => isset($answer['tenant']['plan']) ? sanitize_key($answer['tenant']['plan']) : 'free',
            'connector' => isset($answer['connector']['name']) ? sanitize_text_field($answer['connector']['name']) : '',
            'dashboard' => isset($answer['dashboard_url']) ? esc_url_raw($answer['dashboard_url']) : '',
            'webhook' => !empty($answer['webhook_secret']),
            'connected_at' => time(),
        ], false);
        delete_transient('make_pdf_accessible_connection');
        delete_user_meta(get_current_user_id(), self::SNOOZE_META);
        wp_safe_redirect(self::url(['step' => 'setup']));
        exit;
    }

    /** Back to the welcome screen; $why is expired, cancelled or failed. */
    private function back_with_error($why) {
        wp_safe_redirect(self::url(['connect' => $why]));
        exit;
    }

    /** The setup step: publish policy, uploads, and the first PDFs to send. */
    public function save_setup() {
        check_admin_referer('make_pdf_accessible_setup');
        if (!current_user_can('manage_options')) {
            wp_die(esc_html__('You cannot do that.', 'make-pdf-accessible'), '', ['response' => 403]);
        }
        $policy = isset($_POST['policy']) ? Make_PDF_Accessible_Connector::policy(sanitize_key(wp_unslash($_POST['policy']))) : 'replace_pdf';
        update_option('make_pdf_accessible_publish_policy', $policy);
        update_option('make_pdf_accessible_redirect', !empty($_POST['redirect']));
        update_option('make_pdf_accessible_auto_process', !empty($_POST['auto_process']));
        $ids = isset($_POST['ids']) && is_array($_POST['ids']) ? array_map('absint', wp_unslash($_POST['ids'])) : [];
        $back = self::url(['setup' => 'done']);
        if ($ids && current_user_can('upload_files')) {
            $back = $this->connector->handle_bulk_action($back, 'make_pdf_accessible', $ids);
        }
        wp_safe_redirect($back);
        exit;
    }

    public function disconnect() {
        check_admin_referer('make_pdf_accessible_disconnect');
        if (!current_user_can('manage_options')) {
            wp_die(esc_html__('You cannot do that.', 'make-pdf-accessible'), '', ['response' => 403]);
        }
        $this->connector->revoke_self();
        delete_option('make_pdf_accessible_api_key');
        delete_option('make_pdf_accessible_webhook_secret');
        delete_option(self::ACCOUNT_OPTION);
        delete_transient('make_pdf_accessible_connection');
        wp_safe_redirect(self::url(['disconnected' => 1]));
        exit;
    }

    public function snooze() {
        check_admin_referer('make_pdf_accessible_snooze');
        update_user_meta(get_current_user_id(), self::SNOOZE_META, time() + DAY_IN_SECONDS);
        wp_safe_redirect(admin_url('plugins.php'));
        exit;
    }

    /** "Don't show again": the setup notice never returns for this user (guideline 11). */
    public function dismiss() {
        check_admin_referer('make_pdf_accessible_dismiss');
        update_user_meta(get_current_user_id(), self::DISMISS_META, 1);
        wp_safe_redirect(admin_url('plugins.php'));
        exit;
    }

    // --- the Plugins screen -----------------------------------------------------------------

    public function action_links($links) {
        if (!current_user_can('manage_options')) {
            return $links;
        }
        $label = self::connected() ? __('Settings', 'make-pdf-accessible') : __('Finish setup', 'make-pdf-accessible');
        array_unshift($links, sprintf('<a href="%s"%s>%s</a>', esc_url(self::url()), self::connected() ? '' : ' style="font-weight:600"', esc_html($label)));
        return $links;
    }

    public function plugins_notice() {
        $screen = function_exists('get_current_screen') ? get_current_screen() : null;
        if (!$screen || $screen->id !== 'plugins' || !current_user_can('manage_options') || self::connected()) {
            return;
        }
        if ((int) get_user_meta(get_current_user_id(), self::SNOOZE_META, true) > time()
            || get_user_meta(get_current_user_id(), self::DISMISS_META, true)) {
            return;
        }
        $state = get_option(Make_PDF_Accessible_Inventory::STATE_OPTION);
        $text = __('Connect this site to start fixing PDFs. A free scan, with no account needed, finds every PDF and the ones that likely need work.', 'make-pdf-accessible');
        if (is_array($state) && !empty($state['last_scan'])) {
            $s = $this->inventory->summary($this->inventory->rows());
            $text = sprintf(
                /* translators: 1: number of PDFs, 2: number that need work */
                __('Connect this site to start fixing PDFs. The free scan has already found %1$s PDFs, and %2$s likely need work.', 'make-pdf-accessible'),
                number_format_i18n($s['files']),
                number_format_i18n($s['needs_work_files'])
            );
        }
        ?>
        <div class="notice notice-info mpa-notice">
            <p><strong><?php esc_html_e('Finish setting up Make PDF Accessible', 'make-pdf-accessible'); ?></strong></p>
            <p><?php echo esc_html($text); ?></p>
            <p class="mpa-notice-actions">
                <a class="button button-primary" href="<?php echo esc_url(self::url()); ?>"><?php esc_html_e('Finish setup', 'make-pdf-accessible'); ?></a>
                <a class="button" href="<?php echo esc_url(wp_nonce_url(admin_url('admin-post.php?action=make_pdf_accessible_snooze'), 'make_pdf_accessible_snooze')); ?>"><?php esc_html_e('Remind me tomorrow', 'make-pdf-accessible'); ?></a>
                <a href="<?php echo esc_url(wp_nonce_url(admin_url('admin-post.php?action=make_pdf_accessible_dismiss'), 'make_pdf_accessible_dismiss')); ?>"><?php esc_html_e("Don't show again", 'make-pdf-accessible'); ?></a>
            </p>
        </div>
        <?php
    }

    // --- assets ------------------------------------------------------------------------------

    public function enqueue($hook) {
        if ($hook === 'plugins.php') {
            wp_enqueue_style('make-pdf-accessible-admin', plugins_url('assets/admin.css', MAKE_PDF_ACCESSIBLE_PLUGIN_FILE), [], MAKE_PDF_ACCESSIBLE_VERSION);
            return;
        }
        if ($hook !== 'settings_page_' . self::SLUG) {
            return;
        }
        wp_enqueue_style('make-pdf-accessible-admin', plugins_url('assets/admin.css', MAKE_PDF_ACCESSIBLE_PLUGIN_FILE), [], MAKE_PDF_ACCESSIBLE_VERSION);
        wp_enqueue_script('make-pdf-accessible-admin', plugins_url('assets/admin.js', MAKE_PDF_ACCESSIBLE_PLUGIN_FILE), [], MAKE_PDF_ACCESSIBLE_VERSION, true);
        $state = get_option(Make_PDF_Accessible_Inventory::STATE_OPTION);
        wp_localize_script('make-pdf-accessible-admin', 'makePdfAccessibleAdmin', [
            'restUrl' => esc_url_raw(rest_url('make-pdf-accessible/v1/inventory/scan')),
            'nonce' => wp_create_nonce('wp_rest'),
            'scanned' => is_array($state) && !empty($state['last_scan']),
            'i18n' => [
                'done' => __('Scan complete', 'make-pdf-accessible'),
                'failed' => __('The scan stopped:', 'make-pdf-accessible'),
                'finish' => __('Finish setup', 'make-pdf-accessible'),
                /* translators: 1: number of PDFs, 2: number of pages */
                'makeMany' => __('Make %1$d PDFs accessible · %2$d pages', 'make-pdf-accessible'),
                /* translators: %d: number of pages */
                'makeOne' => __('Make 1 PDF accessible · %d pages', 'make-pdf-accessible'),
            ],
        ]);
    }

    // --- the settings screen ----------------------------------------------------------------

    public function render() {
        if (!current_user_can('manage_options')) {
            wp_die(esc_html__('You cannot view this page.', 'make-pdf-accessible'), '', ['response' => 403]);
        }
        // phpcs:disable WordPress.Security.NonceVerification.Recommended -- Display only.
        $step = isset($_GET['step']) ? sanitize_key($_GET['step']) : '';
        // phpcs:enable
        echo '<div class="wrap mpa">';
        echo '<h1 class="screen-reader-text">' . esc_html__('Make PDF Accessible', 'make-pdf-accessible') . '</h1>';
        // wp-admin moves notices to just after this marker, and drops them when it is missing.
        echo '<hr class="wp-header-end">';
        $this->messages();
        if (!self::connected()) {
            $this->welcome();
        } elseif ($step === 'setup') {
            $this->setup();
        } else {
            $this->home();
        }
        echo '</div>';
    }

    private function messages() {
        $why = isset($_GET['connect']) ? sanitize_key($_GET['connect']) : ''; // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- Display only.
        $messages = [
            'expired' => __('That connection attempt expired. Choose Connect again.', 'make-pdf-accessible'),
            'cancelled' => __('Connecting was cancelled. Nothing was changed.', 'make-pdf-accessible'),
            'failed' => __('This site could not be connected.', 'make-pdf-accessible'),
        ];
        if (isset($messages[$why]) && !self::connected()) {
            $detail = $why === 'failed' ? get_transient('make_pdf_accessible_connect_error_' . get_current_user_id()) : '';
            printf('<div class="notice notice-error"><p>%s</p></div>', esc_html(trim($messages[$why] . ' ' . $detail)));
        }
        if (isset($_GET['disconnected'])) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
            printf('<div class="notice notice-success is-dismissible"><p>%s</p></div>', esc_html__('This site was disconnected and its key no longer works. Files already made accessible stay as they are.', 'make-pdf-accessible'));
        }
    }

    /** "Already have an account? Sign in and connect" and the other connect buttons. */
    private function connect_form($label, $mode, $class = 'mpa-button', $with_email = false) {
        $out = '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '" class="mpa-connect">';
        $out .= '<input type="hidden" name="action" value="make_pdf_accessible_connect">';
        $out .= '<input type="hidden" name="mode" value="' . esc_attr($mode) . '">';
        $out .= wp_nonce_field('make_pdf_accessible_connect', '_wpnonce', true, false);
        if ($with_email) {
            $out .= '<div class="mpa-field"><label for="mpa-email">' . esc_html__('Work email', 'make-pdf-accessible') . '</label>';
            $out .= '<input id="mpa-email" name="email" type="email" autocomplete="email" value="' . esc_attr(get_option('admin_email')) . '" aria-describedby="mpa-email-hint">';
            $out .= '<p class="mpa-hint" id="mpa-email-hint">' . esc_html__('From this site’s admin email. Change it if someone else should own the account.', 'make-pdf-accessible') . '</p></div>';
        }
        $out .= '<button type="submit" class="' . esc_attr($class) . '">' . esc_html($label) . '</button>';
        return $out . '</form>';
    }

    private function masthead($right = '') {
        echo '<div class="mpa-masthead"><span class="mpa-mark">Make PDF <span>Accessible</span></span>';
        echo $right; // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Built from escaped parts.
        echo '</div>';
    }

    private function scan_stats(array $rows) {
        $s = $this->inventory->summary($rows);
        $pages = [];
        foreach ($rows as $row) {
            foreach ($row['linked_from'] as $id) {
                $pages[$id] = true;
            }
        }
        return [
            'files' => $s['files'],
            'needs_work' => $s['needs_work_files'],
            'linking_pages' => count($pages),
            'summary' => $s,
        ];
    }

    private function welcome() {
        $site = wp_specialchars_decode(get_bloginfo('name'), ENT_QUOTES);
        $site = $site !== '' ? $site : wp_parse_url(home_url(), PHP_URL_HOST);
        $state = get_option(Make_PDF_Accessible_Inventory::STATE_OPTION);
        $scanned = is_array($state) && !empty($state['last_scan']);
        $rows = $this->inventory->rows();
        $stats = $this->scan_stats($rows);
        $picks = self::first_picks($rows, 0, 4);

        $this->masthead('<div class="mpa-signin">' . esc_html__('Already have an account?', 'make-pdf-accessible') . ' ' . $this->connect_form(__('Sign in and connect', 'make-pdf-accessible'), 'signin', 'mpa-link') . '</div>');
        ?>
        <section class="mpa-hero">
            <div class="mpa-hero-copy">
                <p class="mpa-eyebrow"><?php echo esc_html(sprintf(/* translators: %s: site name */ __('For %s, on WordPress', 'make-pdf-accessible'), $site)); ?></p>
                <h2 class="mpa-headline"><?php echo esc_html(sprintf(/* translators: %s: site name */ __('Every PDF on %s, accessible — with proof.', 'make-pdf-accessible'), $site)); ?></h2>
                <p class="mpa-lede"><?php esc_html_e('Find every PDF on this site, fix or convert the ones that matter, and publish them back to the same address. Each one ships with an evidence pack you can hand to your ADA Title II coordinator.', 'make-pdf-accessible'); ?></p>
                <div class="mpa-scan" id="mpa-scan" data-scanned="<?php echo $scanned ? '1' : '0'; ?>">
                    <div class="mpa-scan-head">
                        <span class="mpa-scan-label"><span class="mpa-dot" aria-hidden="true"></span><span id="mpa-scan-status" role="status"><?php echo $scanned ? esc_html__('Scan of your Media Library and pages, no account needed', 'make-pdf-accessible') : esc_html__('Scanning your Media Library — no account needed', 'make-pdf-accessible'); ?></span></span>
                        <span class="mpa-muted" id="mpa-scan-percent"><?php echo $scanned ? '100%' : '0%'; ?></span>
                    </div>
                    <div class="mpa-bar" role="progressbar" aria-label="<?php esc_attr_e('Scan progress', 'make-pdf-accessible'); ?>" aria-valuemin="0" aria-valuemax="100" aria-valuenow="<?php echo $scanned ? 100 : 0; ?>" id="mpa-scan-bar"><span style="width:<?php echo $scanned ? 100 : 0; ?>%"></span></div>
                    <dl class="mpa-stats">
                        <div><dt><?php esc_html_e('PDFs found', 'make-pdf-accessible'); ?></dt><dd><?php echo $scanned ? esc_html(number_format_i18n($stats['files'])) : '—'; ?></dd></div>
                        <div><dt><?php esc_html_e('likely need work', 'make-pdf-accessible'); ?></dt><dd><?php echo $scanned ? esc_html(number_format_i18n($stats['needs_work'])) : '—'; ?></dd></div>
                        <div><dt><?php esc_html_e('pages link to them', 'make-pdf-accessible'); ?></dt><dd><?php echo $scanned ? esc_html(number_format_i18n($stats['linking_pages'])) : '—'; ?></dd></div>
                    </dl>
                </div>
            </div>
            <div class="mpa-card mpa-signup">
                <h2 class="mpa-display"><?php esc_html_e('Start free. Connect in one click.', 'make-pdf-accessible'); ?></h2>
                <p class="mpa-muted"><?php esc_html_e('50 pages fixed, with evidence packs. No credit card.', 'make-pdf-accessible'); ?></p>
                <?php echo $this->connect_form(__('Create account and connect this site', 'make-pdf-accessible'), 'signup', 'mpa-button mpa-wide', true); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Escaped in connect_form(). ?>
                <p class="mpa-hint mpa-rule"><?php esc_html_e('Keys and webhooks are set up for you when you connect. Nothing to copy or paste.', 'make-pdf-accessible'); ?></p>
            </div>
        </section>

        <?php if ($picks) : ?>
        <section class="mpa-band mpa-split">
            <div class="mpa-split-side">
                <h2 class="mpa-title"><?php esc_html_e('Your most-linked PDFs need work first', 'make-pdf-accessible'); ?></h2>
                <p class="mpa-muted"><?php esc_html_e('What the scan has found so far. Deciding to delete or archive a PDF is always free. You only pay for pages you fix.', 'make-pdf-accessible'); ?></p>
                <p><a class="mpa-strong-link" href="<?php echo esc_url(Make_PDF_Accessible_Inventory_Page::url()); ?>"><?php esc_html_e('Open the full PDF inventory', 'make-pdf-accessible'); ?></a></p>
            </div>
            <div class="mpa-split-main">
                <div class="mpa-scroll">
                    <table class="mpa-table">
                        <thead><tr>
                            <th scope="col"><?php esc_html_e('Document', 'make-pdf-accessible'); ?></th>
                            <th scope="col"><?php esc_html_e('Pages', 'make-pdf-accessible'); ?></th>
                            <th scope="col"><?php esc_html_e('Linked from', 'make-pdf-accessible'); ?></th>
                            <th scope="col"><?php esc_html_e('What’s wrong', 'make-pdf-accessible'); ?></th>
                        </tr></thead>
                        <tbody>
                        <?php foreach ($picks as $pick) : ?>
                            <tr>
                                <td class="mpa-strong"><?php echo esc_html($pick['row']['name']); ?></td>
                                <td class="mpa-muted"><?php echo null === $pick['pages'] ? '—' : esc_html(number_format_i18n($pick['pages'])); ?></td>
                                <td class="mpa-muted"><?php echo esc_html(sprintf(/* translators: %d: number of pages */ _n('%d page', '%d pages', count($pick['row']['linked_from']), 'make-pdf-accessible'), count($pick['row']['linked_from']))); ?></td>
                                <td><span class="mpa-warn"><?php echo esc_html(self::issue_text($pick['row']['status'])); ?></span></td>
                            </tr>
                        <?php endforeach; ?>
                        </tbody>
                    </table>
                </div>
                <?php echo $this->connect_form(__('Fix these with your free 50 pages', 'make-pdf-accessible'), 'signup'); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Escaped in connect_form(). ?>
            </div>
        </section>
        <?php endif; ?>

        <section class="mpa-section">
            <h2 class="mpa-title"><?php esc_html_e('Three steps, all from this screen', 'make-pdf-accessible'); ?></h2>
            <ol class="mpa-steps">
                <li><span class="mpa-step-n" aria-hidden="true">1</span><h3><?php esc_html_e('Connect, with no keys to copy', 'make-pdf-accessible'); ?></h3><p><?php esc_html_e('Sign up or sign in, approve this site, and you’re back here. The plugin sets up its key and webhook on its own.', 'make-pdf-accessible'); ?></p></li>
                <li><span class="mpa-step-n" aria-hidden="true">2</span><h3><?php esc_html_e('Pick what to fix', 'make-pdf-accessible'); ?></h3><p><?php esc_html_e('Start with the PDFs people actually reach. Delete or archive the rest for free. Fix one at a time, in bulk, or on upload.', 'make-pdf-accessible'); ?></p></li>
                <li><span class="mpa-step-n" aria-hidden="true">3</span><h3><?php esc_html_e('Publish back, with evidence', 'make-pdf-accessible'); ?></h3><p><?php esc_html_e('Replace the PDF at the same address, or turn it into an accessible page. Each result ships with an evidence pack.', 'make-pdf-accessible'); ?></p></li>
            </ol>
        </section>

        <section class="mpa-band">
            <h2 class="mpa-title"><?php esc_html_e('Start free. Upgrade when the backlog is real.', 'make-pdf-accessible'); ?></h2>
            <p class="mpa-muted"><?php esc_html_e('Annual prices shown. Starter and Team can also be paid monthly.', 'make-pdf-accessible'); ?></p>
            <div class="mpa-plans">
                <?php
                $plans = [
                    ['Free', __('Start here', 'make-pdf-accessible'), '$0', __('No credit card', 'make-pdf-accessible'), [__('50 pages with evidence packs', 'make-pdf-accessible'), __('PDF inventory for this site', 'make-pdf-accessible'), __('5 single-PDF checks a day', 'make-pdf-accessible')]],
                    ['Starter', '', '$1,490', __('per year, or $149/month', 'make-pdf-accessible'), [__('1,500 pages a year', 'make-pdf-accessible'), __('1 domain, 3 users', 'make-pdf-accessible'), __('Email support', 'make-pdf-accessible'), __('$0.95 per extra page', 'make-pdf-accessible')]],
                    ['Team', '', '$6,000', __('per year, or $550/month', 'make-pdf-accessible'), [__('7,500 pages a year', 'make-pdf-accessible'), __('1 domain, 5 users', 'make-pdf-accessible'), __('Email support', 'make-pdf-accessible'), __('$0.90 per extra page', 'make-pdf-accessible')]],
                    ['Campus', '', '$30,000', __('per year', 'make-pdf-accessible'), [__('50,000 pages a year', 'make-pdf-accessible'), __('Unlimited domains', 'make-pdf-accessible'), __('API, webhooks, priority queue', 'make-pdf-accessible'), __('99.5% uptime SLA', 'make-pdf-accessible')]],
                ];
                foreach ($plans as $i => $plan) :
                    ?>
                    <div class="mpa-plan<?php echo 0 === $i ? ' mpa-plan-first' : ''; ?>">
                        <h3><?php echo esc_html($plan[0]); ?><?php if ($plan[1]) : ?> <span class="mpa-tag"><?php echo esc_html($plan[1]); ?></span><?php endif; ?></h3>
                        <p class="mpa-price"><?php echo esc_html($plan[2]); ?></p>
                        <p class="mpa-hint"><?php echo esc_html($plan[3]); ?></p>
                        <ul><?php foreach ($plan[4] as $feature) : ?><li><?php echo esc_html($feature); ?></li><?php endforeach; ?></ul>
                    </div>
                <?php endforeach; ?>
            </div>
            <p class="mpa-muted"><?php esc_html_e('Over 50,000 pages a year, several institutions, or a cooperative contract?', 'make-pdf-accessible'); ?> <a href="https://makepdfaccessible.com/contact/" target="_blank" rel="noopener"><?php esc_html_e('Talk to us about Enterprise or a pilot', 'make-pdf-accessible'); ?></a>.</p>
        </section>

        <section class="mpa-section">
            <h2 class="mpa-title"><?php esc_html_e('No tool makes a document accessible by itself. Including ours.', 'make-pdf-accessible'); ?></h2>
            <p class="mpa-muted"><?php esc_html_e('So every result comes with evidence you can check, and a person can review anything the automation isn’t sure about.', 'make-pdf-accessible'); ?></p>
            <ul class="mpa-proofs">
                <li><h3><?php esc_html_e('An evidence pack for every document', 'make-pdf-accessible'); ?></h3><p><?php esc_html_e('What was checked, what changed, and what still needs a person — ready for your compliance file.', 'make-pdf-accessible'); ?></p></li>
                <li><h3><?php esc_html_e('Human review when you need it', 'make-pdf-accessible'); ?></h3><p><?php esc_html_e('Add review of flagged elements from $3.50 a page, or a full review of every page for $7.00.', 'make-pdf-accessible'); ?></p></li>
                <li><h3><?php esc_html_e('Originals are never lost', 'make-pdf-accessible'); ?></h3><p><?php esc_html_e('The original PDF is always kept as a download, and you can roll back any replacement.', 'make-pdf-accessible'); ?></p></li>
            </ul>
        </section>

        <section class="mpa-cta">
            <h2 class="mpa-title"><?php echo esc_html(sprintf(/* translators: %s: site name */ __('Connect %s in one click', 'make-pdf-accessible'), $site)); ?></h2>
            <p><?php esc_html_e('Your scan carries over. Your first 50 pages are on us.', 'make-pdf-accessible'); ?></p>
            <?php echo $this->connect_form(__('Create free account and connect', 'make-pdf-accessible'), 'signup', 'mpa-button mpa-on-dark'); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Escaped in connect_form(). ?>
            <p class="mpa-hint"><a href="<?php echo esc_url(self::url(['view' => 'advanced'])); ?>"><?php esc_html_e('Have a connector key already? Enter it by hand', 'make-pdf-accessible'); ?></a></p>
        </section>
        <?php
    }

    private function account() {
        $account = get_option(self::ACCOUNT_OPTION);
        $account = is_array($account) ? $account : [];
        $status = $this->connector->connection_status();
        if (!empty($status['tenant']['plan'])) {
            $account['plan'] = $status['tenant']['plan'];
        }
        if (!empty($status['tenant']['name'])) {
            $account['tenant'] = $status['tenant']['name'];
        }
        return array_merge(['email' => '', 'tenant' => '', 'plan' => 'free', 'connector' => '', 'webhook' => false], $account, ['status' => $status]);
    }

    private function setup() {
        $account = $this->account();
        $plan = $account['plan'];
        $allowance = isset(self::PLAN_PAGES[$plan]) ? self::PLAN_PAGES[$plan] : 0;
        $rows = $this->inventory->rows();
        $stats = $this->scan_stats($rows);
        $picks = self::first_picks($rows, $plan === 'free' ? $allowance : 0, 6);
        $site = wp_specialchars_decode(get_bloginfo('name'), ENT_QUOTES);
        $policy = Make_PDF_Accessible_Connector::policy(get_option('make_pdf_accessible_publish_policy', 'replace_pdf'));
        $webhook = (string) get_option('make_pdf_accessible_webhook_secret', '') !== '';
        $this->masthead();
        ?>
        <div class="mpa-success" role="status">
            <p><strong><?php
            echo esc_html($plan === 'free'
                ? sprintf(/* translators: %s: site name */ __('Connected. %s is on the Free plan with 50 pages ready.', 'make-pdf-accessible'), $site)
                : sprintf(/* translators: 1: site name, 2: plan */ __('Connected. %1$s is on the %2$s plan.', 'make-pdf-accessible'), $site, self::plan_name($plan)));
            ?></strong>
            <?php
            echo esc_html($webhook ? __('Connector key and webhook were saved for you.', 'make-pdf-accessible') : __('The connector key was saved for you. Job updates are checked every five minutes.', 'make-pdf-accessible'));
            if ($stats['files']) {
                echo ' ' . esc_html(sprintf(/* translators: %s: number of PDFs */ __('Your scan of %s PDFs carried over.', 'make-pdf-accessible'), number_format_i18n($stats['files'])));
            }
            ?></p>
        </div>
        <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>" class="mpa-setup" id="mpa-setup">
            <input type="hidden" name="action" value="make_pdf_accessible_setup">
            <?php wp_nonce_field('make_pdf_accessible_setup'); ?>
            <h2 class="mpa-headline mpa-headline-sm"><?php esc_html_e('Two quick choices, then your first PDFs', 'make-pdf-accessible'); ?></h2>
            <p class="mpa-muted"><?php esc_html_e('You can change any of this later.', 'make-pdf-accessible'); ?></p>

            <fieldset class="mpa-group">
                <legend><span class="mpa-legend"><?php esc_html_e('When a PDF is ready, what should happen?', 'make-pdf-accessible'); ?></span><span class="mpa-hint"><?php esc_html_e('The original is always kept as a download.', 'make-pdf-accessible'); ?></span></legend>
                <?php
                $options = [
                    'replace_pdf' => [__('Replace it at the same address', 'make-pdf-accessible'), __('Every existing link keeps working. Visitors just get the accessible PDF.', 'make-pdf-accessible'), true],
                    'draft_html' => [__('Make a draft page to review', 'make-pdf-accessible'), __('An accessible web page you check and publish yourself.', 'make-pdf-accessible'), false],
                    'auto_publish' => [__('Make a page and publish it', 'make-pdf-accessible'), __('Turned into a web page and published right away.', 'make-pdf-accessible'), false],
                ];
                foreach ($options as $value => $option) :
                    ?>
                    <label class="mpa-choice">
                        <input type="radio" name="policy" value="<?php echo esc_attr($value); ?>" <?php checked($policy, $value); ?>>
                        <span class="mpa-choice-text"><span class="mpa-strong"><?php echo esc_html($option[0]); ?><?php if ($option[2]) : ?> <span class="mpa-tag"><?php esc_html_e('Recommended', 'make-pdf-accessible'); ?></span><?php endif; ?></span><span class="mpa-muted"><?php echo esc_html($option[1]); ?></span></span>
                    </label>
                <?php endforeach; ?>
                <label class="mpa-check" id="mpa-redirect"><input type="checkbox" name="redirect" value="1" <?php checked(get_option('make_pdf_accessible_redirect', true)); ?>> <?php esc_html_e('Send visitors from the old PDF address to the new page (301 redirect)', 'make-pdf-accessible'); ?></label>
            </fieldset>

            <div class="mpa-group mpa-switch-row">
                <div>
                    <h3 class="mpa-legend" id="mpa-auto-label"><?php esc_html_e('Fix new PDFs as they’re uploaded?', 'make-pdf-accessible'); ?></h3>
                    <p class="mpa-hint" id="mpa-auto-hint"><?php echo esc_html($plan === 'free' ? __('Each upload uses pages from your plan. Off by default, so you stay in control of your 50 free pages.', 'make-pdf-accessible') : __('Each upload uses pages from your plan.', 'make-pdf-accessible')); ?></p>
                </div>
                <input type="checkbox" role="switch" class="mpa-switch" name="auto_process" value="1" aria-labelledby="mpa-auto-label" aria-describedby="mpa-auto-hint" <?php checked(get_option('make_pdf_accessible_auto_process', false)); ?>>
            </div>

            <?php if ($picks) : ?>
            <fieldset class="mpa-group">
                <legend><span class="mpa-legend"><?php esc_html_e('Start with these', 'make-pdf-accessible'); ?></span>
                <span class="mpa-hint"><?php echo esc_html($plan === 'free' ? __('Picked from your scan: the most-linked PDFs that fit in your free pages.', 'make-pdf-accessible') : __('Picked from your scan: the most-linked PDFs that need work.', 'make-pdf-accessible')); ?></span></legend>
                <?php if ($plan === 'free') : ?>
                    <p class="mpa-meter-text"><span id="mpa-total">0</span> <?php esc_html_e('of 50 pages', 'make-pdf-accessible'); ?></p>
                    <div class="mpa-bar" aria-hidden="true"><span id="mpa-meter" style="width:0"></span></div>
                <?php endif; ?>
                <ul class="mpa-picks">
                    <?php
                    $locked = [];
                    foreach ($picks as $pick) :
                        $row = $pick['row'];
                        $links = count($row['linked_from']);
                        if (!$pick['fits']) {
                            $locked[] = $pick;
                        }
                        ?>
                        <li class="<?php echo $pick['fits'] ? '' : 'mpa-locked'; ?>">
                            <label>
                                <input type="checkbox" name="ids[]" value="<?php echo (int) $row['id']; ?>" data-pages="<?php echo (int) $pick['pages']; ?>" <?php checked($pick['fits']); ?> <?php disabled(!$pick['fits']); ?>>
                                <span class="mpa-choice-text"><span class="mpa-strong"><?php echo esc_html($row['name']); ?></span>
                                <span class="mpa-muted"><?php
                                echo esc_html(sprintf(/* translators: 1: number of pages linking, 2: issue */ _n('Linked from %1$d page · %2$s', 'Linked from %1$d pages · %2$s', $links, 'make-pdf-accessible'), $links, $pick['fits'] ? self::issue_text($row['status']) : (null === $pick['pages'] ? __('page count unknown', 'make-pdf-accessible') : __('needs more than your free pages', 'make-pdf-accessible'))));
                                ?></span></span>
                                <span class="mpa-pages"><?php echo null === $pick['pages'] ? '—' : esc_html(sprintf(/* translators: %d: pages */ _n('%d page', '%d pages', $pick['pages'], 'make-pdf-accessible'), $pick['pages'])); ?></span>
                            </label>
                        </li>
                    <?php endforeach; ?>
                </ul>
                <?php if ($locked) : ?>
                    <p class="mpa-hint"><?php echo esc_html(sprintf(/* translators: %s: file name */ __('%s doesn’t fit in your free pages. Fix it on a paid plan, or from the Media Library later.', 'make-pdf-accessible'), $locked[0]['row']['name'])); ?></p>
                <?php endif; ?>
            </fieldset>
            <?php endif; ?>

            <div class="mpa-actions">
                <button type="submit" class="mpa-button" id="mpa-setup-submit"><?php esc_html_e('Finish setup', 'make-pdf-accessible'); ?></button>
                <a href="<?php echo esc_url(admin_url('upload.php?post_mime_type=application/pdf&mode=list')); ?>"><?php esc_html_e('Skip — I’ll choose from the Media Library', 'make-pdf-accessible'); ?></a>
            </div>
        </form>
        <?php
    }

    /** The PDFs this site has sent, newest first. */
    private static function sent_ids($limit = 200) {
        return get_posts([
            'post_type' => 'attachment',
            'post_status' => 'inherit',
            'post_mime_type' => 'application/pdf',
            'fields' => 'ids',
            'posts_per_page' => $limit,
            'orderby' => 'modified',
            'order' => 'DESC',
            'meta_key' => Make_PDF_Accessible_Connector::META_STATUS, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key -- Only PDFs that were sent.
        ]);
    }

    private function home() {
        $account = $this->account();
        $plan = $account['plan'];
        $allowance = isset(self::PLAN_PAGES[$plan]) ? self::PLAN_PAGES[$plan] : 0;
        $rows = $this->inventory->rows();
        $by_id = [];
        $tagged = 0;
        $still = 0;
        foreach ($rows as $row) {
            if ($row['id']) {
                $by_id[$row['id']] = $row;
            }
            if ($row['status'] === Make_PDF_Accessible_PDF_Analyzer::STATUS_TAGGED) {
                $tagged++;
            }
            if (Make_PDF_Accessible_Inventory::needs_work($row['status']) && !($row['id'] && get_post_meta($row['id'], Make_PDF_Accessible_Connector::META_STATUS, true))) {
                $still++;
            }
        }
        $sent = self::sent_ids();
        $pages_sent = 0;
        foreach ($sent as $id) {
            if (isset($by_id[$id]['analysis']['pages'])) {
                $pages_sent += (int) $by_id[$id]['analysis']['pages'];
            }
        }
        $name = $account['connector'] ? $account['connector'] : wp_specialchars_decode(get_bloginfo('name'), ENT_QUOTES);
        $policy = Make_PDF_Accessible_Connector::policy(get_option('make_pdf_accessible_publish_policy', 'replace_pdf'));
        $policies = [
            'replace_pdf' => __('Replace it at the same address · original kept as a download', 'make-pdf-accessible'),
            'draft_html' => __('Make a draft page to review · original kept as a download', 'make-pdf-accessible'),
            'auto_publish' => __('Make a page and publish it · original kept as a download', 'make-pdf-accessible'),
        ];
        $webhook = (string) get_option('make_pdf_accessible_webhook_secret', '') !== '';
        $ok = !empty($account['status']['ok']);
        $dashboard = isset($account['dashboard']) ? (string) $account['dashboard'] : '';
        ?>
        <div class="mpa-home-head">
            <div>
                <p class="mpa-eyebrow"><span class="mpa-dot <?php echo $ok ? 'mpa-dot-ok' : 'mpa-dot-warn'; ?>" aria-hidden="true"></span><?php echo esc_html($ok ? sprintf(/* translators: %s: connector name */ __('Connected as %s', 'make-pdf-accessible'), $name) : $account['status']['message']); ?></p>
                <h2 class="mpa-headline mpa-headline-sm">Make PDF Accessible</h2>
            </div>
            <?php if ($dashboard) : ?>
                <a class="mpa-button" href="<?php echo esc_url($dashboard); ?>" target="_blank" rel="noopener"><?php esc_html_e('Open your dashboard', 'make-pdf-accessible'); ?></a>
            <?php endif; ?>
        </div>

        <div class="mpa-grid">
            <section class="mpa-card">
                <div class="mpa-card-head"><h2><?php echo esc_html(sprintf(/* translators: %s: plan */ __('%s plan', 'make-pdf-accessible'), self::plan_name($plan))); ?></h2><a href="https://makepdfaccessible.com/pricing/" target="_blank" rel="noopener"><?php esc_html_e('Compare plans', 'make-pdf-accessible'); ?></a></div>
                <p class="mpa-big"><span><?php echo esc_html(number_format_i18n($pages_sent)); ?></span> <?php echo $allowance ? esc_html(sprintf(/* translators: %s: pages in the plan */ __('of %s pages sent from this site', 'make-pdf-accessible'), number_format_i18n($allowance))) : esc_html__('pages sent from this site', 'make-pdf-accessible'); ?></p>
                <?php if ($allowance) : ?><div class="mpa-bar" aria-hidden="true"><span style="width:<?php echo (int) min(100, round(100 * $pages_sent / $allowance)); ?>%"></span></div><?php endif; ?>
                <?php if ($plan === 'free') : ?>
                    <p class="mpa-muted"><?php esc_html_e('Starter covers 1,500 pages a year for $1,490. Your settings and history stay as they are.', 'make-pdf-accessible'); ?></p>
                    <p><a class="mpa-button mpa-secondary" href="https://makepdfaccessible.com/pricing/" target="_blank" rel="noopener"><?php esc_html_e('Upgrade to Starter', 'make-pdf-accessible'); ?></a></p>
                <?php endif; ?>
            </section>
            <section class="mpa-card">
                <div class="mpa-card-head"><h2><?php esc_html_e('PDF inventory', 'make-pdf-accessible'); ?></h2><a href="<?php echo esc_url(Make_PDF_Accessible_Inventory_Page::url()); ?>"><?php esc_html_e('Open inventory', 'make-pdf-accessible'); ?></a></div>
                <p class="mpa-big"><span><?php echo esc_html(number_format_i18n($still)); ?></span> <?php echo esc_html(_n('PDF still needs work', 'PDFs still need work', $still, 'make-pdf-accessible')); ?></p>
                <dl class="mpa-inline-stats">
                    <div><dt><?php esc_html_e('sent', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html(number_format_i18n(count($sent))); ?></dd></div>
                    <div><dt><?php esc_html_e('look OK', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html(number_format_i18n($tagged)); ?></dd></div>
                    <div><dt><?php esc_html_e('found', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html(number_format_i18n(count($rows))); ?></dd></div>
                </dl>
                <p class="mpa-muted"><?php esc_html_e('Archiving old PDFs you don’t need is free and shrinks the backlog fastest.', 'make-pdf-accessible'); ?></p>
            </section>
        </div>

        <section class="mpa-card">
            <div class="mpa-card-head"><h2><?php esc_html_e('Your PDFs', 'make-pdf-accessible'); ?></h2><span class="mpa-hint"><?php echo esc_html($webhook ? __('Updates arrive live, as soon as each one finishes', 'make-pdf-accessible') : __('Updates are checked every five minutes', 'make-pdf-accessible')); ?></span></div>
            <?php if (!$sent) : ?>
                <p class="mpa-muted"><?php esc_html_e('Nothing sent yet.', 'make-pdf-accessible'); ?> <a href="<?php echo esc_url(admin_url('upload.php?post_mime_type=application/pdf&mode=list')); ?>"><?php esc_html_e('Choose PDFs in the Media Library', 'make-pdf-accessible'); ?></a></p>
            <?php else : ?>
                <ul class="mpa-list">
                <?php
                foreach (array_slice($sent, 0, 8) as $id) :
                    $status = (string) get_post_meta($id, Make_PDF_Accessible_Connector::META_STATUS, true);
                    $error = (string) get_post_meta($id, Make_PDF_Accessible_Connector::META_ERROR, true);
                    $page = (int) get_post_meta($id, Make_PDF_Accessible_Connector::META_PAGE, true);
                    $links = isset($by_id[$id]) ? count($by_id[$id]['linked_from']) : 0;
                    $kind = in_array($status, ['completed', 'published'], true) ? 'ok' : (in_array($status, ['partial', 'draft_ready'], true) ? 'review' : ($status === 'failed' ? 'failed' : 'working'));
                    $labels = ['ok' => __('Done', 'make-pdf-accessible'), 'review' => __('Needs review', 'make-pdf-accessible'), 'failed' => __('Failed', 'make-pdf-accessible'), 'working' => __('Working', 'make-pdf-accessible')];
                    ?>
                    <li>
                        <div>
                            <span class="mpa-strong"><?php echo esc_html(get_the_title($id)); ?></span>
                            <span class="mpa-muted"><?php
                            echo esc_html($error ? $error : Make_PDF_Accessible_Connector::status_label($status));
                            if ($links) {
                                echo esc_html(' · ' . sprintf(/* translators: %d: pages */ _n('%d page links here', '%d pages link here', $links, 'make-pdf-accessible'), $links));
                            }
                            ?></span>
                        </div>
                        <div class="mpa-row-actions">
                            <span class="mpa-pill mpa-pill-<?php echo esc_attr($kind); ?>"><?php echo esc_html($labels[$kind]); ?></span>
                            <?php if ($page && get_post($page)) : ?>
                                <a href="<?php echo esc_url(get_edit_post_link($page)); ?>"><?php echo esc_html($kind === 'review' ? __('Review it', 'make-pdf-accessible') : __('Edit page', 'make-pdf-accessible')); ?></a>
                            <?php endif; ?>
                            <a href="<?php echo esc_url(get_edit_post_link($id)); ?>"><?php esc_html_e('Details', 'make-pdf-accessible'); ?></a>
                            <a href="<?php echo esc_url((string) wp_get_attachment_url($id)); ?>"><?php esc_html_e('View', 'make-pdf-accessible'); ?></a>
                        </div>
                    </li>
                <?php endforeach; ?>
                </ul>
            <?php endif; ?>
        </section>

        <section class="mpa-card">
            <div class="mpa-card-head"><h2><?php esc_html_e('Settings', 'make-pdf-accessible'); ?></h2><a href="<?php echo esc_url(self::url(['view' => 'advanced'])); ?>"><?php esc_html_e('Change', 'make-pdf-accessible'); ?></a></div>
            <dl class="mpa-pairs">
                <div><dt><?php esc_html_e('When a PDF is ready', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html($policies[$policy]); ?></dd></div>
                <div><dt><?php esc_html_e('New uploads', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html(get_option('make_pdf_accessible_auto_process', false) ? __('Sent automatically', 'make-pdf-accessible') : __('Not sent automatically · choose Make accessible on any PDF in the Media Library', 'make-pdf-accessible')); ?></dd></div>
                <div><dt><?php esc_html_e('Markdown for AI agents', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html(get_option('make_pdf_accessible_serve_markdown', true) ? __('On · published posts and pages also serve a Markdown version', 'make-pdf-accessible') : __('Off', 'make-pdf-accessible')); ?></dd></div>
            </dl>
        </section>

        <details class="mpa-card mpa-details">
            <summary><?php esc_html_e('Connection details', 'make-pdf-accessible'); ?></summary>
            <dl class="mpa-pairs">
                <div><dt><?php esc_html_e('Account', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html(trim($account['email'] . ($account['tenant'] ? ' · ' . $account['tenant'] : '')) ?: __('Connected with a key entered by hand', 'make-pdf-accessible')); ?></dd></div>
                <div><dt><?php esc_html_e('Connector key', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html($account['email'] ? __('Saved automatically', 'make-pdf-accessible') : __('Entered by hand', 'make-pdf-accessible')); ?></dd></div>
                <div><dt><?php esc_html_e('Job updates', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html($webhook ? __('Live through a signed webhook', 'make-pdf-accessible') : __('Checked every five minutes', 'make-pdf-accessible')); ?></dd></div>
                <div><dt><?php esc_html_e('Service', 'make-pdf-accessible'); ?></dt><dd><?php echo esc_html(Make_PDF_Accessible_Connector::api_base()); ?></dd></div>
            </dl>
            <div class="mpa-actions">
                <?php echo $this->connect_form(__('Reconnect', 'make-pdf-accessible'), 'signin', 'mpa-link'); // phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- Escaped in connect_form(). ?>
                <form method="post" action="<?php echo esc_url(admin_url('admin-post.php')); ?>">
                    <input type="hidden" name="action" value="make_pdf_accessible_disconnect">
                    <?php wp_nonce_field('make_pdf_accessible_disconnect'); ?>
                    <button type="submit" class="mpa-link mpa-danger"><?php esc_html_e('Disconnect this site', 'make-pdf-accessible'); ?></button>
                </form>
            </div>
        </details>
        <?php
    }
}
