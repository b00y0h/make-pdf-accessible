<?php
/**
 * Tests for the publish-back connector's pure helpers.
 *
 * Run: php integrations/wordpress/tests/connector-test.php
 * Plain PHP; WordPress is not loaded.
 */

require __DIR__ . '/fixtures/wp-shims.php';
require __DIR__ . '/../includes/class-make-pdf-accessible-connector.php';
require __DIR__ . '/../includes/class-make-pdf-accessible-admin.php';

$failures = 0;
$total = 0;

function check($name, $expected, $actual) {
    global $failures, $total;
    $total++;
    if ($expected === $actual) {
        echo "ok   $name\n";
        return;
    }
    $failures++;
    echo "FAIL $name\n--- expected\n" . var_export($expected, true) . "\n--- actual\n" . var_export($actual, true) . "\n";
}

$c = 'Make_PDF_Accessible_Connector';

// Signatures: the service's format, checked against a known answer.
// HMAC-SHA256('whsec_test', '1700000000.{"a":1}'), as the pipeline Worker's test also pins.
$header = 't=1700000000, v1=38877139021993b830af32feea6e18a8da83eb2f6e49ee50bd9e4cf4ca4d3789';
check('signature: known answer', true, $c::verify_signature('whsec_test', '{"a":1}', $header, 1700000000));
check('signature: four minutes old is fine', true, $c::verify_signature('whsec_test', '{"a":1}', $header, 1700000240));
check('signature: too old', false, $c::verify_signature('whsec_test', '{"a":1}', $header, 1700000301));
check('signature: from the future', false, $c::verify_signature('whsec_test', '{"a":1}', $header, 1699999600));
check('signature: changed body', false, $c::verify_signature('whsec_test', '{"a":2}', $header, 1700000000));
check('signature: other secret', false, $c::verify_signature('whsec_other', '{"a":1}', $header, 1700000000));
check('signature: no secret set', false, $c::verify_signature('', '{"a":1}', $header, 1700000000));
check('signature: malformed', false, $c::verify_signature('whsec_test', '{"a":1}', 'v1=abc', 1700000000));
check('signature: upper-case hex', true, $c::verify_signature('whsec_test', '{"a":1}', 't=1700000000, v1=' . strtoupper('38877139021993b830af32feea6e18a8da83eb2f6e49ee50bd9e4cf4ca4d3789'), 1700000000));

// Policies and profiles.
check('profile: replace', 'pdf_ua1_standard', $c::profile_for('replace_pdf'));
check('profile: draft page', 'html_first', $c::profile_for('draft_html'));
check('profile: published page', 'html_first', $c::profile_for('auto_publish'));
check('policy: unknown falls back', 'replace_pdf', $c::policy('email_it'));
check('policy: kept', 'draft_html', $c::policy('draft_html'));

// Files and paths.
check('original path', '/var/www/wp-content/uploads/2026/12/report-original.pdf', $c::original_path('/var/www/wp-content/uploads/2026/12/report.pdf'));
check('original path: dots in name', '/u/a.b-original.pdf', $c::original_path('/u/a.b.pdf'));
check('request path: query dropped', '/wp-content/uploads/my report.pdf', $c::request_path('/wp-content/uploads/my%20report.pdf?x=1'));
check('request path: full URL', '/wp-content/uploads/a.pdf', $c::request_path('https://example.edu/wp-content/uploads/a.pdf'));

// The page body.
$html = '<!doctype html><html lang="en"><head><title>T</title><style>p{}</style></head>'
    . '<body><a href="#main">Skip</a><main id="main"><h1>Report</h1><script>alert(1)</script><p>Text</p></main></body></html>';
check('body: inside main, no scripts', '<h1>Report</h1><p>Text</p>', $c::extract_body($html));
check('body: falls back to body', '<p>Only</p>', $c::extract_body('<html><body><p>Only</p></body></html>'));
check('body: empty', '', $c::extract_body(''));

// Job states.
check('state: queued', 'queued', $c::status_for(['status' => 'queued']));
check('state: running', 'processing', $c::status_for(['status' => 'merging']));
check('state: cancelled is failed', 'failed', $c::status_for(['status' => 'cancelled']));
check('state: partial', 'partial', $c::status_for(['status' => 'partial']));

// The key only goes to the service's own host.
$base = 'https://api.makepdfaccessible.com';
check('service url: same host', true, $c::is_service_url('https://api.makepdfaccessible.com/v1/jobs/j1/output', $base));
check('service url: host case', true, $c::is_service_url('https://API.makepdfaccessible.com/x', $base));
check('service url: other host', false, $c::is_service_url('https://evil.example/x', $base));
check('service url: look-alike host', false, $c::is_service_url('https://api.makepdfaccessible.com.evil.example/x', $base));
check('service url: plain http', false, $c::is_service_url('http://api.makepdfaccessible.com/x', $base));
check('service url: other port', false, $c::is_service_url('https://api.makepdfaccessible.com:8443/x', $base));
check('service url: local dev port', true, $c::is_service_url('http://localhost:8787/v1/jobs', 'http://localhost:8787'));

// One-click connect: the PKCE challenge (RFC 7636, appendix B), as the service computes it.
$a = 'Make_PDF_Accessible_Admin';
check('pkce: S256 challenge', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', $a::challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'));
check('pkce: verifier length', 64, strlen($a::base64url(random_bytes(48))));
check('pkce: url-safe', 1, preg_match('/^[A-Za-z0-9_-]+$/', $a::base64url("\xfb\xff\xfe")));

echo "\n" . ($total - $failures) . "/$total passed\n";
exit($failures ? 1 : 0);
