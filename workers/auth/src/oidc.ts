// OIDC discovery for a campus connection, done once when the connection is added.
//
// BetterAuth's SSO plugin will only fetch a discovery document from an origin listed in
// `trustedOrigins`, the same list that decides where users may be redirected after sign-in.
// Campus issuers (login.microsoftonline.com, accounts.google.com, a campus's own Okta or
// Shibboleth OP) can't all go in that list, and shouldn't become redirect targets. So we fetch
// and check the document here and register the connection with explicit endpoints. BetterAuth
// still refuses token, JWKS and userinfo endpoints that are not publicly routable.

const MAX_DOCUMENT = 100 * 1024;

export interface OidcEndpoints {
  discoveryEndpoint: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksEndpoint: string;
  userInfoEndpoint?: string;
  tokenEndpointAuthentication: 'client_secret_basic' | 'client_secret_post';
}

const trimSlash = (value: string) => value.replace(/\/+$/, '');

function checkedUrl(
  name: string,
  value: unknown,
  allowHttp: (url: URL) => boolean
): URL {
  if (typeof value !== 'string' || !value) {
    throw new Error(`the discovery document has no ${name}`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && allowHttp(url))
  ) {
    throw new Error(`${name} must use https`);
  }
  return url;
}

/** Fetches and checks the issuer's discovery document; returns the endpoints to register. */
export async function discoverOidc(
  input: { issuer: string; discoveryEndpoint?: string },
  allowHttp: (url: URL) => boolean,
  fetcher: typeof fetch = fetch
): Promise<OidcEndpoints> {
  const issuer = checkedUrl('oidc.issuer', input.issuer, allowHttp);
  const discovery = checkedUrl(
    'oidc.discoveryEndpoint',
    input.discoveryEndpoint ??
      `${trimSlash(issuer.toString())}/.well-known/openid-configuration`,
    allowHttp
  );
  const response = await fetcher(discovery.toString(), {
    headers: { accept: 'application/json' },
    redirect: 'manual', // a redirect fails the !response.ok check below
  });
  if (!response.ok) {
    throw new Error(
      `fetching the discovery document failed with HTTP ${response.status}`
    );
  }
  const text = await response.text();
  if (text.length > MAX_DOCUMENT) {
    throw new Error('the discovery document is larger than 100 KB');
  }
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error('the discovery document is not JSON');
  }
  if (
    typeof doc.issuer !== 'string' ||
    trimSlash(doc.issuer) !== trimSlash(input.issuer)
  ) {
    throw new Error(
      `the discovery document names issuer ${JSON.stringify(doc.issuer)}, not ${input.issuer}`
    );
  }
  const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
    ? (doc.token_endpoint_auth_methods_supported as unknown[])
    : ['client_secret_basic'];
  return {
    discoveryEndpoint: discovery.toString(),
    authorizationEndpoint: checkedUrl(
      'authorization_endpoint',
      doc.authorization_endpoint,
      allowHttp
    ).toString(),
    tokenEndpoint: checkedUrl(
      'token_endpoint',
      doc.token_endpoint,
      allowHttp
    ).toString(),
    jwksEndpoint: checkedUrl('jwks_uri', doc.jwks_uri, allowHttp).toString(),
    ...(doc.userinfo_endpoint
      ? {
          userInfoEndpoint: checkedUrl(
            'userinfo_endpoint',
            doc.userinfo_endpoint,
            allowHttp
          ).toString(),
        }
      : {}),
    tokenEndpointAuthentication:
      methods.includes('client_secret_basic') ||
      !methods.includes('client_secret_post')
        ? 'client_secret_basic'
        : 'client_secret_post',
  };
}
