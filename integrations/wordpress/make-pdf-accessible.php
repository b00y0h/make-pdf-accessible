<?php
/**
 * Plugin Name: Make PDF Accessible
 * Plugin URI: https://makepdfaccessible.com/wordpress
 * Description: Inventories your PDFs for accessibility, makes uploaded PDFs accessible, and serves Markdown versions of your posts and pages to AI agents
 * Version: 1.3.0
 * Author: Make PDF Accessible
 * License: GPL v2 or later
 * License URI: https://www.gnu.org/licenses/gpl-2.0.html
 * Requires at least: 6.5
 * Requires PHP: 7.4
 * Text Domain: make-pdf-accessible
 */

// Prevent direct access
if (!defined('ABSPATH')) {
    exit;
}

define('MAKE_PDF_ACCESSIBLE_VERSION', '1.3.0');
define('MAKE_PDF_ACCESSIBLE_PLUGIN_FILE', __FILE__);

require_once __DIR__ . '/includes/class-make-pdf-accessible-html-to-markdown.php';
require_once __DIR__ . '/includes/class-make-pdf-accessible-markdown.php';
require_once __DIR__ . '/includes/class-make-pdf-accessible-pdf-analyzer.php';
require_once __DIR__ . '/includes/class-make-pdf-accessible-inventory.php';
require_once __DIR__ . '/includes/class-make-pdf-accessible-inventory-page.php';
require_once __DIR__ . '/includes/class-make-pdf-accessible-connector.php';

class Make_PDF_Accessible_Plugin {
    private $api_key;
    private $connector;

    public function __construct() {
        $this->api_key = get_option('make_pdf_accessible_api_key', '');
        $this->connector = new Make_PDF_Accessible_Connector();
        $this->connector->register();

        add_action('init', [$this, 'init']);
        add_action('admin_init', [$this, 'register_settings']);
        add_action('admin_menu', [$this, 'add_admin_menu']);

        add_filter('attachment_fields_to_edit', [$this, 'add_accessibility_fields'], 10, 2);
        add_filter('attachment_fields_to_save', [$this, 'save_accessibility_fields'], 10, 2);

        (new Make_PDF_Accessible_Markdown())->register();

        $inventory = new Make_PDF_Accessible_Inventory();
        $inventory->register();
        if (is_admin()) {
            (new Make_PDF_Accessible_Inventory_Page($inventory))->register();
        }
    }

    public function init() {
        // Register settings
        add_option('make_pdf_accessible_api_key', '');
        add_option('make_pdf_accessible_auto_process', false);
        add_option('make_pdf_accessible_serve_markdown', true);
        add_option('make_pdf_accessible_publish_policy', 'replace_pdf');
        add_option('make_pdf_accessible_redirect', true);
    }

    public function register_settings() {
        register_setting('make_pdf_accessible_settings', 'make_pdf_accessible_api_key', [
            'type' => 'string',
            'sanitize_callback' => 'sanitize_text_field',
        ]);
        register_setting('make_pdf_accessible_settings', 'make_pdf_accessible_auto_process', [
            'type' => 'boolean',
            'sanitize_callback' => 'rest_sanitize_boolean',
        ]);
        register_setting('make_pdf_accessible_settings', 'make_pdf_accessible_serve_markdown', [
            'type' => 'boolean',
            'sanitize_callback' => 'rest_sanitize_boolean',
        ]);
        register_setting('make_pdf_accessible_settings', 'make_pdf_accessible_api_base', [
            'type' => 'string',
            'sanitize_callback' => 'esc_url_raw',
        ]);
        register_setting('make_pdf_accessible_settings', 'make_pdf_accessible_webhook_secret', [
            'type' => 'string',
            'sanitize_callback' => 'sanitize_text_field',
        ]);
        register_setting('make_pdf_accessible_settings', 'make_pdf_accessible_publish_policy', [
            'type' => 'string',
            'sanitize_callback' => ['Make_PDF_Accessible_Connector', 'policy'],
        ]);
        register_setting('make_pdf_accessible_settings', 'make_pdf_accessible_redirect', [
            'type' => 'boolean',
            'sanitize_callback' => 'rest_sanitize_boolean',
        ]);
    }

    public function add_admin_menu() {
        add_options_page(
            'Make PDF Accessible Settings',
            'Make PDF Accessible',
            'manage_options',
            'make-pdf-accessible-settings',
            [$this, 'settings_page']
        );
    }
    
    public function add_accessibility_fields($form_fields, $post) {
        if (strpos($post->post_mime_type, 'application/pdf') !== 0) {
            return $form_fields;
        }
        
        $form_fields['make_pdf_accessible_info'] = [
            'label' => 'Make PDF Accessible',
            'input' => 'html',
            'html' => $this->render_accessibility_status($post->ID),
            'show_in_edit' => true,
        ];

        return $form_fields;
    }
    
    public function save_accessibility_fields($post, $attachment) {
        // This function handles saving any manual accessibility overrides
        return $post;
    }
    
    private function render_accessibility_status($attachment_id) {
        $labels = [
            'queued' => 'Waiting to be sent',
            'processing' => 'Being made accessible',
            'completed' => 'Accessible version ready',
            'partial' => 'Partly done: some pages need review',
            'draft_ready' => 'Draft page ready to review',
            'published' => 'Published',
            'failed' => 'Failed',
        ];
        $status = get_post_meta($attachment_id, Make_PDF_Accessible_Connector::META_STATUS, true);
        $error = get_post_meta($attachment_id, Make_PDF_Accessible_Connector::META_ERROR, true);
        $page = (int) get_post_meta($attachment_id, Make_PDF_Accessible_Connector::META_PAGE, true);
        ob_start();
        if (!$status) {
            echo '<p>Not sent yet. Use <strong>Make accessible</strong> in the Media Library list.</p>';
        } else {
            printf('<p><strong>Status:</strong> %s</p>', esc_html(isset($labels[$status]) ? $labels[$status] : $status));
            if ($page && get_post($page)) {
                printf('<p><a href="%s">Edit the accessible page</a></p>', esc_url(get_edit_post_link($page)));
            }
            if ($error) {
                printf('<p class="description">%s</p>', esc_html($error));
            }
        }
        return ob_get_clean();
    }

    public function settings_page() {
        ?>
        <div class="wrap">
            <h1>Make PDF Accessible Settings</h1>
            <form method="post" action="options.php">
                <?php settings_fields('make_pdf_accessible_settings'); ?>
                <table class="form-table">
                    <?php $connection = $this->connector->connection_status(isset($_GET['settings-updated'])); // phpcs:ignore WordPress.Security.NonceVerification.Recommended -- Only refreshes a status. ?>
                    <tr>
                        <th scope="row"><label for="make_pdf_accessible_api_key">Connector key</label></th>
                        <td>
                            <input type="password" id="make_pdf_accessible_api_key" name="make_pdf_accessible_api_key" value="<?php echo esc_attr($this->api_key); ?>" class="regular-text" autocomplete="off" />
                            <p class="description">Add this site as a WordPress connector in your Make PDF Accessible dashboard and paste the key it shows.</p>
                            <p class="description" role="status"><strong><?php echo esc_html($connection['message']); ?></strong></p>
                        </td>
                    </tr>
                    <tr>
                        <th scope="row"><label for="make_pdf_accessible_api_base">Service address</label></th>
                        <td>
                            <input type="url" id="make_pdf_accessible_api_base" name="make_pdf_accessible_api_base" value="<?php echo esc_attr(get_option('make_pdf_accessible_api_base', '')); ?>" placeholder="<?php echo esc_attr(Make_PDF_Accessible_Connector::DEFAULT_API_BASE); ?>" class="regular-text" />
                            <p class="description">Leave empty unless you were given another address.</p>
                        </td>
                    </tr>
                    <tr>
                        <th scope="row">When a PDF is ready</th>
                        <td>
                            <?php $policy = Make_PDF_Accessible_Connector::policy(get_option('make_pdf_accessible_publish_policy', 'replace_pdf')); ?>
                            <fieldset>
                                <legend class="screen-reader-text">When a PDF is ready</legend>
                                <label><input type="radio" name="make_pdf_accessible_publish_policy" value="replace_pdf" <?php checked($policy, 'replace_pdf'); ?> /> Replace the PDF with its accessible version, at the same address</label><br />
                                <label><input type="radio" name="make_pdf_accessible_publish_policy" value="draft_html" <?php checked($policy, 'draft_html'); ?> /> Make a draft page from it for you to review and publish</label><br />
                                <label><input type="radio" name="make_pdf_accessible_publish_policy" value="auto_publish" <?php checked($policy, 'auto_publish'); ?> /> Make a page from it and publish it</label>
                            </fieldset>
                            <p class="description">The original is always kept as a download.</p>
                        </td>
                    </tr>
                    <tr>
                        <th scope="row">Redirect</th>
                        <td>
                            <label for="make_pdf_accessible_redirect">
                                <input type="checkbox" id="make_pdf_accessible_redirect" name="make_pdf_accessible_redirect" value="1" <?php checked(get_option('make_pdf_accessible_redirect', true)); ?> />
                                When a page made from a PDF is published, send visitors from the PDF's address to the page (301)
                            </label>
                        </td>
                    </tr>
                    <tr>
                        <th scope="row"><label for="make_pdf_accessible_webhook_secret">Webhook signing secret</label></th>
                        <td>
                            <input type="password" id="make_pdf_accessible_webhook_secret" name="make_pdf_accessible_webhook_secret" value="<?php echo esc_attr(get_option('make_pdf_accessible_webhook_secret', '')); ?>" class="regular-text" autocomplete="off" />
                            <p class="description">Optional, for faster updates: add a webhook endpoint for <code>job.completed</code> and <code>job.failed</code> at <code><?php echo esc_html(Make_PDF_Accessible_Connector::webhook_url()); ?></code> in your dashboard and paste its secret. Without it, this site checks running jobs every five minutes.</p>
                        </td>
                    </tr>
                    <tr>
                        <th scope="row">Auto-Process PDFs</th>
                        <td>
                            <label for="make_pdf_accessible_auto_process">
                                <input type="checkbox" id="make_pdf_accessible_auto_process" name="make_pdf_accessible_auto_process" value="1" <?php checked(get_option('make_pdf_accessible_auto_process', false)); ?> />
                                Send new PDF uploads automatically
                            </label>
                            <p class="description">Or choose <strong>Make accessible</strong> on any PDF in the Media Library, one at a time or in bulk.</p>
                        </td>
                    </tr>
                    <tr>
                        <th scope="row">Markdown for AI agents</th>
                        <td>
                            <label for="make_pdf_accessible_serve_markdown">
                                <input type="checkbox" id="make_pdf_accessible_serve_markdown" name="make_pdf_accessible_serve_markdown" value="1" <?php checked(get_option('make_pdf_accessible_serve_markdown', true)); ?> />
                                Serve a Markdown version of published posts and pages
                            </label>
                            <p class="description">AI agents read Markdown more reliably than full web pages. Visitors always see the normal page.</p>
                        </td>
                    </tr>
                </table>
                <?php submit_button(); ?>
            </form>

            <hr style="margin: 30px 0;" />

            <h2>PDF inventory</h2>
            <p>See every PDF on your site, which ones need accessibility work, and which pages link to them: <a href="<?php echo esc_url(Make_PDF_Accessible_Inventory_Page::url()); ?>">Media → PDF Inventory</a>.</p>

            <h2>How Markdown versions work</h2>
            <ul style="list-style: disc; padding-left: 20px;">
                <?php if (get_option('permalink_structure')): ?>
                    <li>Add <code>.md</code> to any post or page address to get its Markdown version, for example <code><?php echo esc_html(untrailingslashit(home_url('/about')) . '.md'); ?></code>.</li>
                <?php else: ?>
                    <li>Add <code>?make_pdf_accessible_md=1</code> to any post or page address to get its Markdown version. Turn on pretty permalinks to use <code>.md</code> addresses instead.</li>
                <?php endif; ?>
                <li>Agents that ask for <code>text/markdown</code> in their <code>Accept</code> header get Markdown from the normal address.</li>
                <li>Each page links to its Markdown version with <code>&lt;link rel="alternate" type="text/markdown"&gt;</code>.</li>
                <li>Drafts, private posts and password-protected posts are never served.</li>
                <li>If a page cache or CDN serves your HTML, agents asking for Markdown on the normal address may get the cached HTML. The <code>.md</code> addresses always work.</li>
            </ul>
        </div>
        <?php
    }
}

// Initialize the plugin
new Make_PDF_Accessible_Plugin();

register_activation_hook(__FILE__, ['Make_PDF_Accessible_Markdown', 'activate']);
register_deactivation_hook(__FILE__, ['Make_PDF_Accessible_Markdown', 'deactivate']);
register_deactivation_hook(__FILE__, ['Make_PDF_Accessible_Connector', 'deactivate']);
