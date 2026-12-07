import { describe, expect, it } from 'vitest';
import {
  NAMEID_PERSISTENT,
  acsUrl,
  idpMetadata,
  pemBody,
  spEntityId,
  spMetadataXml,
} from '../src/saml.ts';

const CERT =
  '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ\nabc=\n-----END CERTIFICATE-----\n';

describe('SP metadata', () => {
  it('names our entity and ACS per connection', () => {
    expect(spEntityId('https://auth.example.com', 'stateu')).toBe(
      'https://auth.example.com/api/auth/sso/saml2/sp/metadata?providerId=stateu'
    );
    expect(acsUrl('https://auth.example.com', 'stateu')).toBe(
      'https://auth.example.com/api/auth/sso/saml2/sp/acs/stateu'
    );
  });

  it('asks for persistent IDs, signed assertions, and carries our signing certificate', () => {
    const xml = spMetadataXml({
      entityId: 'https://auth.example.com/x?providerId=a&b',
      acsUrl: 'https://auth.example.com/acs/a',
      certificatePem: CERT,
    });
    expect(xml).toContain(
      `<md:NameIDFormat>${NAMEID_PERSISTENT}</md:NameIDFormat>`
    );
    expect(xml).toContain(
      'AuthnRequestsSigned="true" WantAssertionsSigned="true"'
    );
    expect(xml).toContain(
      '<ds:X509Certificate>MIIBszCCAVmgAwIBAgIUQabc=</ds:X509Certificate>'
    );
    expect(xml).toContain(
      'entityID="https://auth.example.com/x?providerId=a&amp;b"'
    );
  });

  it('rejects a certificate that is not PEM', () => {
    expect(() => pemBody('nope')).toThrow(/PEM/);
  });
});

describe('IdP metadata', () => {
  const fetcher = (async () =>
    new Response(
      '<md:EntityDescriptor entityID="x"/>'
    )) as unknown as typeof fetch;

  it('uses inline XML as given', async () => {
    expect(
      await idpMetadata({ metadataXml: '<x/>' }, () => false, fetcher)
    ).toBe('<x/>');
  });

  it('fetches over https only, unless the origin is allowed', async () => {
    await expect(
      idpMetadata(
        { metadataUrl: 'http://idp.campus.edu/md' },
        () => false,
        fetcher
      )
    ).rejects.toThrow(/https/);
    expect(
      await idpMetadata(
        { metadataUrl: 'http://localhost:8180/md' },
        () => true,
        fetcher
      )
    ).toContain('EntityDescriptor');
    expect(
      await idpMetadata(
        { metadataUrl: 'https://idp.campus.edu/md' },
        () => false,
        fetcher
      )
    ).toContain('EntityDescriptor');
  });

  it('refuses what is not SAML metadata', async () => {
    const html = (async () =>
      new Response('<html></html>')) as unknown as typeof fetch;
    await expect(
      idpMetadata(
        { metadataUrl: 'https://idp.campus.edu/md' },
        () => false,
        html
      )
    ).rejects.toThrow(/not return SAML metadata/);
  });
});

describe('idpWantsSignedRequests', () => {
  it('follows the IdP metadata', async () => {
    const { idpWantsSignedRequests } = await import('../src/saml.ts');
    expect(
      idpWantsSignedRequests(
        '<md:EntityDescriptor><md:IDPSSODescriptor WantAuthnRequestsSigned="true" protocolSupportEnumeration="x"></md:IDPSSODescriptor></md:EntityDescriptor>'
      )
    ).toBe(true);
    // Entra ID leaves the attribute out.
    expect(
      idpWantsSignedRequests(
        '<EntityDescriptor><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"></IDPSSODescriptor></EntityDescriptor>'
      )
    ).toBe(false);
  });
});
