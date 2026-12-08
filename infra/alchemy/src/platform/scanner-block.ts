// WAF custom rules on the makepdfaccessible.com zone that block vulnerability scanners at
// Cloudflare's edge, before a request reaches any Worker. Scanners walk every public host asking
// for secrets and backups (/.env, /.git/config, /wp-content/uploads/backup.sql, ...); none of those
// exist here, but each probe still ran a Worker and showed up in the analytics.
//
// The rules cover every host in the zone (the apex, www, api and any later one). Dev and staging
// serve on workers.dev, which has no zone to hang rules on; there the probes get a plain 404.
//
// Free and Pro plans have no regular expressions in rules, so the expressions use only `contains`,
// `starts_with` and `ends_with`, and fit in 3 rules (the Free plan allows 5).
//
// The ruleset owns the zone's whole `http_request_firewall_custom` phase: a custom rule added in
// the dashboard is removed on the next deploy. Add rules here instead.
import * as Cloudflare from '@alchemy.run/cloudflare';
import * as Effect from 'effect/Effect';
import { ROOT_DOMAIN } from '../config.ts';
import { isOffline } from '../runtime.ts';

/** The zone id an offline plan pretends makepdfaccessible.com has (32 hex digits). */
export const OFFLINE_ZONE_ID = '0ff11000000000000000000000002e00';

/** The path, lower-cased, so /.ENV and /.env match alike. */
const PATH = 'lower(http.request.uri.path)';

/** One rule's path tests, kept as data so tests can check paths against the same lists. */
export type PathTests = {
  startsWith?: readonly string[];
  contains?: readonly string[];
  endsWith?: readonly string[];
};

/**
 * Hidden files and folders: any path segment that starts with a dot (/.env, /.env.bak,
 * /tmp/.env, /job/.env, /.git/config, /.aws/credentials, /.DS_Store, /.vscode/sftp.json, ...).
 * The site and the API serve none. /.well-known/ stays open (security.txt, ACME, Apple and
 * Microsoft domain checks).
 */
export const HIDDEN_FILES: PathTests = { contains: ['/.'] };
export const HIDDEN_FILES_EXCEPTION = '/.well-known/';

/**
 * Software we do not run: WordPress, PHP, CGI, phpMyAdmin, Java and Spring endpoints, and the
 * well-known router and Exchange probes. The WordPress plugin talks to the API's /v1/ routes from
 * customers' own sites, so nothing of ours lives under /wp-*.
 */
export const FOREIGN_SOFTWARE: PathTests = {
  startsWith: [
    '/wp-',
    '/wordpress/',
    '/cgi-bin/',
    '/phpmyadmin',
    '/pma/',
    '/myadmin',
  ],
  contains: [
    '/wp-admin',
    '/wp-content/',
    '/wp-includes/',
    '/wp-login',
    'xmlrpc.php',
    '.php/',
    '/vendor/phpunit',
    '/actuator',
    '/server-status',
    '/boaform/',
    '/hnap1',
    '/autodiscover/',
    '/solr/',
  ],
  endsWith: [
    '.php',
    '.php7',
    '.phtml',
    '.asp',
    '.aspx',
    '.jsp',
    '.jspx',
    '.cgi',
  ],
};

/**
 * Backups, dumps, archives, keys and server config: what a scanner hopes was left in the web
 * root. Real downloads (evidence packs, remediated PDFs) come from R2 through presigned URLs on
 * R2's own host, never as these names on a host in this zone.
 */
export const LEAKED_FILES: PathTests = {
  endsWith: [
    '.sql',
    '.sql.gz',
    '.sql.zip',
    '.db',
    '.sqlite',
    '.sqlite3',
    '.mdb',
    '.dump',
    '.bak',
    '.backup',
    '.old',
    '.orig',
    '.save',
    '.swp',
    '.tmp',
    '~',
    '.tar',
    '.tar.gz',
    '.tgz',
    '.rar',
    '.7z',
    '.zip',
    '.gz',
    '.env',
    '.ini',
    '.cfg',
    '.conf',
    '.log',
    '.pem',
    '.key',
    '.yml',
    '.yaml',
    '/web.config',
    '/wp-config',
    '/config.json',
    '/credentials',
    '/id_rsa',
    '/id_ed25519',
    '/dockerfile',
    '/package.json',
    '/composer.json',
  ],
};

/** A Rules language expression matching any of the tests. Only functions every plan has. */
export const expressionFor = (tests: PathTests) =>
  [
    ...(tests.startsWith ?? []).map(
      (value) => `starts_with(${PATH}, "${value}")`
    ),
    ...(tests.contains ?? []).map((value) => `${PATH} contains "${value}"`),
    ...(tests.endsWith ?? []).map((value) => `ends_with(${PATH}, "${value}")`),
  ]
    .map((test) => `(${test})`)
    .join(' or ');

export const HIDDEN_FILES_EXPRESSION = `(${expressionFor(HIDDEN_FILES)}) and not starts_with(${PATH}, "${HIDDEN_FILES_EXCEPTION}")`;
export const FOREIGN_SOFTWARE_EXPRESSION = expressionFor(FOREIGN_SOFTWARE);
export const LEAKED_FILES_EXPRESSION = expressionFor(LEAKED_FILES);

const matchesTests = (path: string, tests: PathTests) =>
  (tests.startsWith ?? []).some((value) => path.startsWith(value)) ||
  (tests.contains ?? []).some((value) => path.includes(value)) ||
  (tests.endsWith ?? []).some((value) => path.endsWith(value));

/** What the three rules decide for a path, as Cloudflare evaluates the expressions above. */
export const blocksPath = (rawPath: string) => {
  const path = rawPath.toLowerCase();
  return (
    (matchesTests(path, HIDDEN_FILES) &&
      !path.startsWith(HIDDEN_FILES_EXCEPTION)) ||
    matchesTests(path, FOREIGN_SOFTWARE) ||
    matchesTests(path, LEAKED_FILES)
  );
};

export const SCANNER_RULES: Cloudflare.Ruleset.Rule[] = [
  {
    ref: 'block_hidden_files',
    description:
      'Block scanners: hidden files and folders (/.env, /.git), except /.well-known/',
    expression: HIDDEN_FILES_EXPRESSION,
    action: 'block',
    enabled: true,
  },
  {
    ref: 'block_foreign_software',
    description:
      'Block scanners: WordPress, PHP, CGI and admin consoles we do not run',
    expression: FOREIGN_SOFTWARE_EXPRESSION,
    action: 'block',
    enabled: true,
  },
  {
    ref: 'block_leaked_files',
    description: 'Block scanners: backups, dumps, archives and config files',
    expression: LEAKED_FILES_EXPRESSION,
    action: 'block',
    enabled: true,
  },
];

/** The zone's custom WAF phase, holding only SCANNER_RULES. */
export const ScannerBlockRules = (zone: Cloudflare.Zone.Zone) =>
  Cloudflare.Ruleset.Ruleset('ScannerBlockRules', {
    zone,
    phase: 'http_request_firewall_custom',
    name: 'default',
    description: `Custom WAF rules for ${ROOT_DOMAIN} (infra/alchemy/src/platform/scanner-block.ts)`,
    rules: SCANNER_RULES,
  });

export const ZoneSecurity = () =>
  Effect.gen(function* () {
    // The zone was moved to the prod account by hand (README, Cloudflare); it is read, never
    // managed, here.
    // Offline plans answer as an empty account with no zones, so they stand in a fake zone id.
    const zone = isOffline
      ? ({
          zoneId: OFFLINE_ZONE_ID,
          name: ROOT_DOMAIN,
        } as unknown as Cloudflare.Zone.Zone)
      : Cloudflare.Zone.Zone.lookup({ name: ROOT_DOMAIN });
    return yield* ScannerBlockRules(zone);
  });
