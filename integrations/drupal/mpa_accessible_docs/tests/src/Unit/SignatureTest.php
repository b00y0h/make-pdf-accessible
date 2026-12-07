<?php

declare(strict_types=1);

namespace Drupal\Tests\mpa_accessible_docs\Unit;

use Drupal\mpa_accessible_docs\Publisher;
use Drupal\mpa_accessible_docs\Signature;
use Drupal\Tests\UnitTestCase;

/**
 * The webhook signature and the publisher's pure helpers.
 *
 * @group mpa_accessible_docs
 */
class SignatureTest extends UnitTestCase {

  /**
   * HMAC-SHA256('whsec_test', '1700000000.{"a":1}'), as the pipeline Worker's test pins.
   */
  private const KNOWN = 't=1700000000, v1=38877139021993b830af32feea6e18a8da83eb2f6e49ee50bd9e4cf4ca4d3789';

  public function testKnownAnswer(): void {
    $this->assertTrue(Signature::verify('whsec_test', '{"a":1}', self::KNOWN, 1700000000));
    $this->assertSame(self::KNOWN, Signature::header('whsec_test', '{"a":1}', 1700000000));
  }

  public function testRefusals(): void {
    $this->assertFalse(Signature::verify('whsec_test', '{"a":1}', self::KNOWN, 1700000301));
    $this->assertFalse(Signature::verify('whsec_test', '{"a":2}', self::KNOWN, 1700000000));
    $this->assertFalse(Signature::verify('other', '{"a":1}', self::KNOWN, 1700000000));
    $this->assertFalse(Signature::verify('', '{"a":1}', self::KNOWN, 1700000000));
    $this->assertFalse(Signature::verify('whsec_test', '{"a":1}', 'v1=00', 1700000000));
  }

  public function testHelpers(): void {
    $this->assertSame('public://2026-12/report-original.pdf', Publisher::originalUri('public://2026-12/report.pdf'));
    $this->assertSame('html_first', Publisher::profileFor('draft_html'));
    $this->assertSame('pdf_ua1_standard', Publisher::profileFor('replace_pdf'));
    $this->assertSame('replace_pdf', Publisher::policy('email'));
    $this->assertSame('<h1>T</h1><p>x</p>', Publisher::extractBody('<html><body><main><h1>T</h1><script>a()</script><p>x</p></main></body></html>'));
    $this->assertSame('failed', Publisher::statusFor(['status' => 'cancelled']));
    $this->assertSame('processing', Publisher::statusFor(['status' => 'merging']));
    $this->assertSame('/sites/default/files/a b.pdf', Publisher::requestPath('https://x.edu/sites/default/files/a%20b.pdf?x=1'));
  }

}
