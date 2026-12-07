// SAML settings we apply to every campus connection (ADR-0007, research item 6 and
// prototypes/shibboleth-cognito/RESULTS.md).

/** Ask for a stable, opaque per-service identifier; transient IDs change every sign-in. */
export const NAMEID_PERSISTENT =
  'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent';

/**
 * Attribute names to read, by preset. InCommon and most Shibboleth campuses release
 * attributes under their OID names (the REFEDS / eduPerson URIs); Entra ID, Okta and Google
 * use claim URIs; Keycloak and many others use plain names.
 */
export const MAPPING_PRESETS = {
  incommon: {
    email: 'urn:oid:0.9.2342.19200300.100.1.3', // mail
    name: 'urn:oid:2.16.840.1.113730.3.1.241', // displayName
    firstName: 'urn:oid:2.5.4.42', // givenName
    lastName: 'urn:oid:2.5.4.4', // sn
    extraFields: {
      eppn: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.6', // eduPersonPrincipalName
      affiliation: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.9', // eduPersonScopedAffiliation
    },
  },
  entra: {
    email: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
    name: 'http://schemas.microsoft.com/identity/claims/displayname',
    firstName:
      'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname',
    lastName: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname',
  },
  basic: {
    email: 'email',
    name: 'displayName',
    firstName: 'givenName',
    lastName: 'surname',
  },
} as const;

export type MappingPreset = keyof typeof MAPPING_PRESETS;

export const isMappingPreset = (value: unknown): value is MappingPreset =>
  typeof value === 'string' && value in MAPPING_PRESETS;

/** Our SP entity ID for a connection: the URL its SP metadata is served at. */
export const spEntityId = (authBaseUrl: string, providerId: string): string =>
  `${authBaseUrl}/api/auth/sso/saml2/sp/metadata?providerId=${encodeURIComponent(providerId)}`;

export const acsUrl = (authBaseUrl: string, providerId: string): string =>
  `${authBaseUrl}/api/auth/sso/saml2/sp/acs/${encodeURIComponent(providerId)}`;

const MAX_METADATA = 100 * 1024;

const xmlAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** The base64 body of a PEM certificate, as X509Certificate elements want it. */
export function pemBody(pem: string): string {
  const match = pem.match(
    /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/
  );
  if (!match?.[1])
    throw new Error('SAML_SP_CERTIFICATE is not a PEM certificate');
  return match[1].replace(/\s+/g, '');
}

/**
 * Our SP metadata for one connection. BetterAuth would generate one, but without our signing
 * certificate; campuses need the certificate to check our signed AuthnRequests, and a
 * NameIDFormat of persistent so a Shibboleth IdP does not fall back to transient IDs
 * (prototypes/shibboleth-cognito/RESULTS.md).
 */
export function spMetadataXml(input: {
  entityId: string;
  acsUrl: string;
  certificatePem: string;
  authnRequestsSigned?: boolean;
  organization?: string;
}): string {
  const cert = pemBody(input.certificatePem);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${xmlAttr(input.entityId)}">`,
    `<md:SPSSODescriptor AuthnRequestsSigned="${input.authnRequestsSigned === false ? 'false' : 'true'}" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">`,
    `<md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${cert}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`,
    `<md:NameIDFormat>${NAMEID_PERSISTENT}</md:NameIDFormat>`,
    `<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${xmlAttr(input.acsUrl)}" index="0" isDefault="true"/>`,
    '</md:SPSSODescriptor>',
    '</md:EntityDescriptor>',
  ].join('');
}

/**
 * Whether the IdP asks for signed AuthnRequests. Shibboleth and Keycloak say so in their
 * metadata; Entra ID doesn't (it accepts signed requests but never requires them). samlify
 * refuses to build a request when our flag and the IdP's disagree, so we follow the IdP.
 */
export function idpWantsSignedRequests(metadata: string): boolean {
  const descriptor =
    metadata.match(/<(?:\w+:)?IDPSSODescriptor\b[^>]*>/)?.[0] ?? '';
  return /\bWantAuthnRequestsSigned\s*=\s*["'](?:true|1)["']/.test(descriptor);
}

/** The IdP's metadata XML, given inline or fetched once from its URL. */
export async function idpMetadata(
  input: { metadataXml?: string; metadataUrl?: string },
  allowHttp: (url: URL) => boolean,
  fetcher: typeof fetch = fetch
): Promise<string> {
  if (input.metadataXml) return input.metadataXml;
  if (!input.metadataUrl)
    throw new Error('send saml.metadataXml or saml.metadataUrl');
  let url: URL;
  try {
    url = new URL(input.metadataUrl);
  } catch {
    throw new Error('saml.metadataUrl is not a URL');
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && allowHttp(url))
  ) {
    throw new Error('saml.metadataUrl must use https');
  }
  const response = await fetcher(url.toString(), {
    headers: {
      accept: 'application/samlmetadata+xml, application/xml, text/xml',
    },
  });
  if (!response.ok)
    throw new Error(
      `fetching the IdP metadata failed with HTTP ${response.status}`
    );
  const text = await response.text();
  if (text.length > MAX_METADATA)
    throw new Error('the IdP metadata is larger than 100 KB');
  if (!text.includes('EntityDescriptor'))
    throw new Error('the URL did not return SAML metadata');
  return text;
}
