<?php

declare(strict_types=1);

namespace Drupal\mpa_accessible_docs;

/**
 * Checks the service's webhook signature.
 *
 * Format: `X-MPA-Signature: t=<unix seconds>, v1=<hex HMAC-SHA256 of "<t>.<raw body>">`.
 * A signature more than five minutes from now is refused.
 */
final class Signature {

  public const TOLERANCE = 300;

  public static function verify(string $secret, string $body, string $header, ?int $now = NULL): bool {
    if ($secret === '' || $header === '') {
      return FALSE;
    }
    $parts = [];
    foreach (explode(',', $header) as $part) {
      $pair = explode('=', trim($part), 2);
      if (count($pair) === 2) {
        $parts[$pair[0]] = $pair[1];
      }
    }
    if (!isset($parts['t'], $parts['v1']) || !ctype_digit($parts['t'])) {
      return FALSE;
    }
    $now ??= time();
    if (abs($now - (int) $parts['t']) > self::TOLERANCE) {
      return FALSE;
    }
    $expected = hash_hmac('sha256', $parts['t'] . '.' . $body, $secret);
    return hash_equals($expected, strtolower($parts['v1']));
  }

  /**
   * The header for $body at $t; tests and local tools use it.
   */
  public static function header(string $secret, string $body, int $t): string {
    return sprintf('t=%d, v1=%s', $t, hash_hmac('sha256', $t . '.' . $body, $secret));
  }

}
