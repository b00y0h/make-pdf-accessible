import { describe, expect, it } from 'vitest';
import { discoverOidc } from '../src/oidc.ts';

const ISSUER = 'https://login.microsoftonline.com/tenant-id/v2.0';
const DOC = {
  issuer: ISSUER,
  authorization_endpoint:
    'https://login.microsoftonline.com/tenant-id/oauth2/v2.0/authorize',
  token_endpoint:
    'https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token',
  jwks_uri: 'https://login.microsoftonline.com/tenant-id/discovery/v2.0/keys',
  userinfo_endpoint: 'https://graph.microsoft.com/oidc/userinfo',
  token_endpoint_auth_methods_supported: [
    'client_secret_post',
    'private_key_jwt',
    'client_secret_basic',
  ],
};
const noHttp = () => false;
const serve =
  (body: unknown, status = 200, seen: string[] = []) =>
  async (url: RequestInfo | URL) => {
    seen.push(String(url));
    return new Response(JSON.stringify(body), { status });
  };

describe('discoverOidc', () => {
  it('reads the endpoints from the issuer’s discovery document', async () => {
    const seen: string[] = [];
    const endpoints = await discoverOidc(
      { issuer: ISSUER },
      noHttp,
      serve(DOC, 200, seen) as typeof fetch
    );
    expect(seen).toEqual([`${ISSUER}/.well-known/openid-configuration`]);
    expect(endpoints).toMatchObject({
      authorizationEndpoint: DOC.authorization_endpoint,
      tokenEndpoint: DOC.token_endpoint,
      jwksEndpoint: DOC.jwks_uri,
      userInfoEndpoint: DOC.userinfo_endpoint,
      tokenEndpointAuthentication: 'client_secret_basic',
    });
  });

  it('refuses a document that names another issuer', async () => {
    await expect(
      discoverOidc(
        { issuer: ISSUER },
        noHttp,
        serve({ ...DOC, issuer: 'https://evil.example' }) as typeof fetch
      )
    ).rejects.toThrow(/names issuer/);
  });

  it('refuses http issuers and endpoints unless allowed', async () => {
    await expect(
      discoverOidc(
        { issuer: 'http://idp.example' },
        noHttp,
        serve(DOC) as typeof fetch
      )
    ).rejects.toThrow(/must use https/);
    await expect(
      discoverOidc(
        { issuer: ISSUER },
        noHttp,
        serve({
          ...DOC,
          token_endpoint: 'http://10.0.0.1/token',
        }) as typeof fetch
      )
    ).rejects.toThrow(/token_endpoint must use https/);
  });

  it('uses client_secret_post when that is all the issuer offers', async () => {
    const endpoints = await discoverOidc(
      { issuer: ISSUER },
      noHttp,
      serve({
        ...DOC,
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      }) as typeof fetch
    );
    expect(endpoints.tokenEndpointAuthentication).toBe('client_secret_post');
  });

  it('reports a failed fetch', async () => {
    await expect(
      discoverOidc({ issuer: ISSUER }, noHttp, serve({}, 404) as typeof fetch)
    ).rejects.toThrow(/HTTP 404/);
  });
});
