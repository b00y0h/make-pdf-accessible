import { describe, expect, it } from 'vitest';
import {
  blocksPath,
  FOREIGN_SOFTWARE_EXPRESSION,
  HIDDEN_FILES_EXPRESSION,
  LEAKED_FILES_EXPRESSION,
  SCANNER_RULES,
} from '../src/platform/scanner-block.ts';

// Probes seen in production analytics (December 2026) and other common ones.
const PROBES = [
  '/.env',
  '/.env2',
  '/.env.bak',
  '/.ENV',
  '/tmp/.env',
  '/job/.env',
  '/api/.env',
  '/.git/config',
  '/.git/HEAD',
  '/.aws/credentials',
  '/.DS_Store',
  '/.vscode/sftp.json',
  '/wp-content/uploads/backup.sql',
  '/wp-login.php',
  '/wp-admin/setup-config.php',
  '/wordpress/wp-admin/',
  '/xmlrpc.php',
  '/phpinfo.php',
  '/index.php/api',
  '/phpmyadmin/',
  '/cgi-bin/luci',
  '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php',
  '/actuator/env',
  '/server-status',
  '/backup.zip',
  '/db.sql',
  '/dump.sql.gz',
  '/site.tar.gz',
  '/config.yml',
  '/docker-compose.yml',
  '/web.config',
  '/config.json',
  '/id_rsa',
  '/server.key',
  '/error.log',
];

// What the site and the API serve: pages, Next.js assets, icons, crawler files, API routes.
const LEGITIMATE = [
  '/',
  '/pricing/',
  '/pdf-remediation-services/',
  '/resources/',
  '/_next/static/chunks/app/page-0a1b2c3d.js',
  '/_next/static/css/1234abcd.css',
  '/_next/static/media/public-sans.woff2',
  '/__next._tree.txt',
  '/index.txt',
  '/favicon.ico',
  '/icon.svg',
  '/apple-icon.png',
  '/robots.txt',
  '/sitemap.xml',
  '/404.html',
  '/.well-known/security.txt',
  '/.well-known/acme-challenge/abc',
  '/health',
  '/openapi.json',
  '/v1/public/checks',
  '/v1/public/leads',
  '/v1/billing/webhook',
  '/v1/sign-in/discover',
  '/sign-in',
];

describe('scanner block rules', () => {
  it.each(PROBES)('blocks %s', (path) => {
    expect(blocksPath(path)).toBe(true);
  });

  it.each(LEGITIMATE)('lets %s through', (path) => {
    expect(blocksPath(path)).toBe(false);
  });

  it('fits the Free plan: at most 5 rules, no regular expressions, short expressions', () => {
    expect(SCANNER_RULES.length).toBeLessThanOrEqual(5);
    for (const expression of [
      HIDDEN_FILES_EXPRESSION,
      FOREIGN_SOFTWARE_EXPRESSION,
      LEAKED_FILES_EXPRESSION,
    ]) {
      expect(expression).not.toMatch(/ matches /);
      expect(expression.length).toBeLessThan(4096);
    }
    for (const rule of SCANNER_RULES) {
      expect(rule.action).toBe('block');
      expect(rule.expression).toContain('lower(http.request.uri.path)');
    }
  });

  it('keeps /.well-known/ open in the hidden-files rule itself', () => {
    expect(HIDDEN_FILES_EXPRESSION).toContain(
      'not starts_with(lower(http.request.uri.path), "/.well-known/")'
    );
  });
});
