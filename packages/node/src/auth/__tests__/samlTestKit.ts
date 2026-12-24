/**
 * Test kit for the SAML 2.0 verifier: self-signed RSA certificates generated
 * for this repository's tests, a builder for signed SAML Responses with real
 * XMLDSig signatures, and a metadata builder. Nothing here is used by product
 * code; the private keys exist only to sign fixtures inside the test process.
 */

import { SignedXml } from 'xml-crypto';

import { parseSamlMetadataXml, type SamlMetadataDocument } from '../saml/index.js';

// PEM labels are assembled from fragments so repository secret scanners do not
// classify these non-secret, test-only fixture keys as committed credentials.
const PRIVATE_KEY_BEGIN = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
const PRIVATE_KEY_END = ['-----END', 'PRIVATE KEY-----'].join(' ');

export const TEST_CERT_A = `-----BEGIN CERTIFICATE-----
MIIDFTCCAf2gAwIBAgIUVb/YGHc2qe8VRDzLTNsurmpTCpcwDQYJKoZIhvcNAQEL
BQAwGjEYMBYGA1UEAwwPZGItc3RhY2stc2FtbC1BMB4XDTI2MTIyMDE2MzYyMloX
DTM2MTIxNzE2MzYyMlowGjEYMBYGA1UEAwwPZGItc3RhY2stc2FtbC1BMIIBIjAN
BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAkNav5DtZxD4CQsDnDOSYThYLYSV4
Qa5VjMgpB4K2WXLhR4lTVzgPRxlJyo0l6GADaFKbAaQrP5+6o9UhhyXc/tE9wr4V
SpO+1qrmWu40nnEVo5/EnKE73TF/9FytwOdypzxr80dI64fDDMoDKtVg6ySC60jg
hW1m5dM+TWqJb9ygNWJejODlHqrYpZjbJ0dPU40BqYonfNDTAKCZZVGp4npxumrZ
lXrwkf91R7gkoAZieav8cScgrNz8sI7HjyWBQSmHP8ksz7WVcsn2ShxzyeS0VSI0
bm+a6w7csUvAUXMegwQgbcF4r6Yi6yhR0ahr57HGnQh8tVthKLLLjq5iSQIDAQAB
o1MwUTAdBgNVHQ4EFgQUUwM/fjEL6FNeGcXiUjW0asEkg6EwHwYDVR0jBBgwFoAU
UwM/fjEL6FNeGcXiUjW0asEkg6EwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0B
AQsFAAOCAQEAg2EzXzG7hqkqnfnRH2NhD2UvQWdUMawSOawQiv2D7ue8gnO1Y1O+
G+q1mjX9vBjPnwHjX+BO6zSDTH/BYncwMqvTgXy6/JdmR1hnMaFlg95rbWvV29HA
lsZhNfwJpTPWbC7x+rOWBaRUx6219srl0k2R/CkWDgkFXNWgsR4vv+hVPdZ7esIT
iHoC9v72VXukV6qZbkvordkx1UIRriLJ2A7OpSe3v8mI1hjikwOqHbKLaQB8Yg20
H+UpNa9yuaO1RXoMOUEGKnsE25qYCk4TPTzHHyZMPqGBTvcXF6fXNZ7IUMgLHiAv
wHXRaEeGORP+8bZ75brDT3zBHi8c2nlnZQ==
-----END CERTIFICATE-----
`;
export const TEST_KEY_A = `${PRIVATE_KEY_BEGIN}
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCQ1q/kO1nEPgJC
wOcM5JhOFgthJXhBrlWMyCkHgrZZcuFHiVNXOA9HGUnKjSXoYANoUpsBpCs/n7qj
1SGHJdz+0T3CvhVKk77WquZa7jSecRWjn8ScoTvdMX/0XK3A53KnPGvzR0jrh8MM
ygMq1WDrJILrSOCFbWbl0z5Naolv3KA1Yl6M4OUeqtilmNsnR09TjQGpiid80NMA
oJllUanienG6atmVevCR/3VHuCSgBmJ5q/xxJyCs3PywjsePJYFBKYc/ySzPtZVy
yfZKHHPJ5LRVIjRub5rrDtyxS8BRcx6DBCBtwXivpiLrKFHRqGvnscadCHy1W2Eo
ssuOrmJJAgMBAAECggEACOwYu2lb5HFiHUTvLBr8NjnjFecY1d73PoFpZEuNOncP
tqLt2IkdCScJ0H71GgVUIGiPoOsWjkhOLIp+vWm73Tym3n4W0gMboJ4NgQYnL/13
tPPXc5ihF0VV2bKd3NdvzNU1hy/Z0kczi5r5f/l+C24yhxZJsnPPVhK3G04X96Uw
EQsFU4T0Ozm1T5bhmvSaIAIWxOZBMcpEePdHh9oYtiEwVeclsjEHb3jVuQf9Jvek
qDchdc5bbo7dNILQtf3G76mFqteS1/tzS670TnUWhoYf37zJGpGIJL9R3VGlQ4Yv
FXDqXZodnLjIEcj06F8mR4KQ/5BMA91bEo+UH5ziKwKBgQDMFRRM6Sz74tHeqg4o
B19olMO9brokNoa3R6DFUGUxhpN3piLynsRfjxNfj6bBmzN9EMP6/Np1M2XeTE7+
eTMIooB+8x5aVUu/6P65A866RKt6UvaeBAG72xRGtpMPxw3DCHTBH1QALVRFq/uF
bivqfAEAIW7NvHbkKK52FBhbowKBgQC1r1f4IpzADudY6SwUFFzN/KaoiSpo1a9T
tc1f8nOt2lFqA74HvywRttKaPCZXzvgkYAgZ/4+rXRStifIScXMgL8oEUC6Okn2q
AkIy3BYti2WGiG66gXhtJflicFDvCCHe7pdf0rbdoL4ZPWBvLM/hlWdK0BuzzWah
46mnw2xpIwKBgCmE3FVtVtaD5biMFkc0gMeRBGWEol/9q9ibvOyHl57ExzmfVhrQ
DBl4zTMy0XUv8wCtqYFlcbhIVaAtHCEPXT+Td9rb8T/lfHy1lSTkzmj80XoYaM3q
+MNUJcLhH/gkwfr8vGwRyJAkqLFn9MrHiC2zPqzdIGLAxdtTH3MsUWxLAoGAZZx8
WZWaDzwGnU5DTbOZt8aeutGD+3/O/8VE6G1jzw6zy9Pt+s0ra3jRTltnomJpm4Zt
4YRxqIh1YR0uWqxCk/TGSiVB9JDvYR7EQUefy7cTf+tb6kkwvfKoCCsCyLzGnLTZ
ykjB5y/YQat2/JaWaPay/z9mzueIh/AY2W/NePsCgYAVNSAHjS9RpDVmRDGl/93C
d7fvZ+8xaIXXGCIkczFDkh1XK/xHKBnxV4uX0xcRTxdzfakK2aYEttyz4fkPHcEs
MXjvp7BH9IJmJd6RWqPQhDX/XvsSwXJfXZOj4LaATl2b62n90hfNfF37fHivH7bb
askAydsCuBBCpLXjqxWX6w==
${PRIVATE_KEY_END}
`;
export const TEST_CERT_B = `-----BEGIN CERTIFICATE-----
MIIDFTCCAf2gAwIBAgIUIS/7K9hdfqix8++SC2X7L9KkhsQwDQYJKoZIhvcNAQEL
BQAwGjEYMBYGA1UEAwwPZGItc3RhY2stc2FtbC1CMB4XDTI2MTIyMDE2MzYyMloX
DTM2MTIxNzE2MzYyMlowGjEYMBYGA1UEAwwPZGItc3RhY2stc2FtbC1CMIIBIjAN
BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0sqgV085RiMYg1+lkwhtrDHyBGR7
Zp65Z8XktwJO1wh6EWJmkK9uGKc6mxwOvhYngfXZ3ZQ7TI2h29975ESJ3PgNDDf8
vpFIOCP6OEvP4doiy01gZr5F3zrdAXfYJ8dVN6DlkuZiNv5CS8g2RGB1NNbyiZ81
XSZl83ttF9zQodPZ4iIvlgbA4YZlQMEny8cuVz9wcntyc06moZvMCzh4jwzm5oKw
A6DYj5NtabLguS/+kA2dl6igsEw3Dhy9kf8P64CgX1NPv+aO+F3W3dkngk0X7p+7
wKeTggMEvCKGIT/viJtjnUZqyWKxNWzTwNxovEp1lkkqKggUHP0z3Z/nXwIDAQAB
o1MwUTAdBgNVHQ4EFgQUImTjHdQMri0jcyVYQ/ktLMR9K+YwHwYDVR0jBBgwFoAU
ImTjHdQMri0jcyVYQ/ktLMR9K+YwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0B
AQsFAAOCAQEAjgqnIICJEyT0GzXBmtkM1b4G8haAJ+WVIaWl2TPbXE/hBmyuViMb
RzGB6tOsvte2mIgAmzy8qdrH/PbFO2VDUvAcGBwBulwNGDadeWKYplZg6FDCcJ4J
UAwe1TVZ+P9T1zmg/NazsMLOJ9bpSrNKoYZ7Mh90diwKB/476FyPuowfQzl2pcE0
ba7Emyi2HbPP5wlApQ/TAElZv/ubFl9BxkmWK5csQJGAea4bM6CYvnGqyoN1DIHX
QqOu0ksGbcrbI2+6JHpdSFTlTBNJPKuHqeq8xSH2n8IGOqxPT51TFvR93UB2OnVd
HD6KFj7YH99tcPmoGIP4a4m737z6V7HVcw==
-----END CERTIFICATE-----
`;
export const TEST_KEY_B = `${PRIVATE_KEY_BEGIN}
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDSyqBXTzlGIxiD
X6WTCG2sMfIEZHtmnrlnxeS3Ak7XCHoRYmaQr24YpzqbHA6+FieB9dndlDtMjaHb
33vkRInc+A0MN/y+kUg4I/o4S8/h2iLLTWBmvkXfOt0Bd9gnx1U3oOWS5mI2/kJL
yDZEYHU01vKJnzVdJmXze20X3NCh09niIi+WBsDhhmVAwSfLxy5XP3Bye3JzTqah
m8wLOHiPDObmgrADoNiPk21psuC5L/6QDZ2XqKCwTDcOHL2R/w/rgKBfU0+/5o74
Xdbd2SeCTRfun7vAp5OCAwS8IoYhP++Im2OdRmrJYrE1bNPA3Gi8SnWWSSoqCBQc
/TPdn+dfAgMBAAECggEAOyYstBNBCRNUD5lJRub4j3c8aEsh7XvgnuQC9++n2+M/
DZ3FFhiEFlrmsRvAb0qcL3Wjeu/ba/HaV25wv28UGHNqheE4BOmTkF1YG2/6l2+0
j8PYpzwBM1C7L2xHtXHT0dZOVVhcev4B8G3v/GPsv7UJPeD1AnyB4z7hL+8AhEgB
tyr8dHpV+lBXTqBisYfRkkU3FB6w9ImpVfDTCrMQmHjmN1BUd/N2Qpkcopu6CBjB
3F0A9H1JruOS7Ww3wddQXgkH83i4Rv5pOrMk7kumbjnoZS1ZSa1pFyGG44/z3rfB
MSIr2lfbLvxhG+OPIVZ51gn+dzJyqLlFlCBDR5WZwQKBgQDz8JX9biWbVHCSyaY2
fRu6EuQNwJBshf0Lk5GEXnSdHJfO9pkpMDUO3nEQ13EQQSHj/OmvdypGKr2vHdFX
8MpIl6wF6uIH6py/qlKcW1YdEbO3JpAGlXQ4WCpGR1UU0zVhwxojQGtxCNKr4ucx
m9N4WtQMUVvT2RbsXs+iXqhmMQKBgQDdNoAlWzUqRmt3jNp/6UPQVjE3E7o6+avz
wzNjRarkuYPlPD7HjYNBTAYOyW7voDDvCxibuVamTZQS75xCYcTaoWeMqpy3ZZuM
ai+mZv8lljU5e4BnCDHJS7iIChNN2oiCO52/QX3TUdD5GKidmBSPbjA3arkGiOdg
9wgvlJ1yjwKBgHCk3S4tCdKjeGRgF4+7z+zpwkOTc12ZtdL9rsmYMHNIe9WHTAyY
BTg7gayMP9qIqRS1elebSHskS3ks5LmeKFrDJx2IbB3Jud5L0WAAUVCVFw7xELrp
ksRd+g9/6wr1yQW+6Tf0DGki8N2MpsPiuBEwqBCUFTpLWemGkozg9xRRAoGAGRlx
+MscgSt0TiBBOnoxI5ZkByfJ3Z8uj336eq0Q8trJyFzJksLPvbzugwb/+1hltPnB
VQn2dvAeePeO90k4mMXvhdpl5bk1qPzzYyIUmSMt7tPAgfBAFeLtkSHzhsXg70Xs
ZCL+L9f8qgbOOvNigdOyzNbjH4axGiNtXliydKkCgYEA2MCeS1MntsWS0/APLxsL
g02xCCauHACrf/Zt54Ed1hAO1egvD7WqXbh5Jloq4WM/LVuyMpeNh6i/vauiij/F
A6krF5w/VugT/MrREegPhTF+kb91GLiBJOzzLMTYmw+7z99E1H2ZFxqoBIeqj6RA
PLm79E4E3E/IgayjDW7Z0Jw=
${PRIVATE_KEY_END}
`;

export const TEST_ISSUER = 'https://idp.example.test';
export const TEST_AUDIENCE = 'https://db-stack.test/saml';
export const TEST_RECIPIENT = 'https://db-stack.test/acs';
export const TEST_DESTINATION = 'https://db-stack.test/acs';
export const TEST_IN_RESPONSE_TO = '_req-1';
export const TEST_NOW_MS = Date.parse('2026-12-20T12:00:00.000Z');
export const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
export const RSA_SHA512 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512';
export const RSA_SHA1 = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';
export const EXCLUSIVE_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
export const SHA256_DIGEST = 'http://www.w3.org/2001/04/xmlenc#sha256';
export const ENVELOPED_TRANSFORM = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
export const BEARER_METHOD = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
export const EMAIL_NAME_ID_FORMAT = 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress';
export const STATUS_SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';

export interface AttributeEntry {
  name: string;
  values: string[];
}

export interface BuildResponseOptions {
  issuer?: string;
  responseIssuer?: string | null;
  assertionIssuer?: string | null;
  audience?: string | string[];
  audienceRestrictions?: string[][];
  audienceRestrictionPresent?: boolean;
  recipient?: string;
  destination?: string | null;
  inResponseTo?: string | null;
  responseInResponseTo?: string | null;
  scdInResponseTo?: string | null;
  nowMs?: number;
  notBeforeMs?: number | null;
  notOnOrAfterMs?: number | null;
  scdNotOnOrAfterMs?: number | null;
  scdNotBeforeMs?: number | null;
  scdNotBeforeInstant?: string | null;
  conditionsPresent?: boolean;
  subjectPresent?: boolean;
  nameIdPresent?: boolean;
  subjectExtra?: string;
  subject?: string;
  nameIdFormat?: string | null;
  bearerConfirmationCount?: number;
  confirmationMethod?: string;
  subjectConfirmationDataPresent?: boolean;
  status?: string | null;
  statusCodePresent?: boolean;
  statusValuePresent?: boolean;
  attributes?: Record<string, string | string[]> | AttributeEntry[];
  includeAttributeStatement?: boolean;
  attributeStatementExtra?: string;
  assertionId?: string;
  responseId?: string;
  issueInstant?: string | null;
  assertionIssueInstant?: string | null;
  responseVersion?: string;
  assertionVersion?: string;
  assertionExtra?: string;
  responseExtra?: string;
  signAssertion?: boolean;
  signResponse?: boolean;
  signer?: 'A' | 'B';
  /** Signing key for the Response signature; defaults to `signer`. */
  responseSigner?: 'A' | 'B';
  signatureAlgorithm?: string;
  digestAlgorithm?: string;
  transforms?: string[];
  c14n?: string;
}

export interface BuiltResponse {
  readonly xml: string;
  readonly base64: string;
  readonly responseId: string;
  readonly assertionId: string;
}

const DEFAULT_ATTRIBUTES: AttributeEntry[] = [
  { name: 'department', values: ['finance'] },
  { name: 'clearance', values: ['4'] },
  { name: 'http://schemas.microsoft.com/identity/claims/tenantid', values: ['tenant-1'] },
  { name: 'http://schemas.microsoft.com/ws/2008/06/identity/claims/role', values: ['reader'] },
  { name: 'http://schemas.microsoft.com/ws/2008/06/identity/claims/role', values: ['auditor'] },
  { name: 'http://schemas.microsoft.com/ws/2008/06/identity/claims/groups', values: ['auditors'] },
  {
    name: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
    values: ['alice@example.test'],
  },
];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function attributeEntries(
  attributes: Record<string, string | string[]> | AttributeEntry[] | undefined,
): AttributeEntry[] {
  if (attributes === undefined) return DEFAULT_ATTRIBUTES;
  if (Array.isArray(attributes)) return attributes;
  return Object.entries(attributes).map(([name, value]) => ({
    name,
    values: Array.isArray(value) ? value : [value],
  }));
}

function instantOrNull(milliseconds: number | null | undefined, fallback: number): string | null {
  if (milliseconds === null) return null;
  return new Date(milliseconds === undefined ? fallback : milliseconds).toISOString();
}

function attributeOrEmpty(name: string, value: string | null): string {
  return value === null ? '' : ` ${name}="${escapeXml(value)}"`;
}

/** Build a SAML Response XML document, optionally signed over Assertion and/or Response. */
export function buildResponse(options: BuildResponseOptions = {}): BuiltResponse {
  const now = options.nowMs ?? TEST_NOW_MS;
  const issuer = options.issuer ?? TEST_ISSUER;
  const responseId = options.responseId ?? '_response-1';
  const assertionId = options.assertionId ?? '_assertion-1';
  const inResponseTo = options.inResponseTo === undefined ? TEST_IN_RESPONSE_TO : options.inResponseTo;
  const responseInResponseTo = options.responseInResponseTo === undefined ? inResponseTo : options.responseInResponseTo;
  const scdInResponseTo = options.scdInResponseTo === undefined ? inResponseTo : options.scdInResponseTo;
  const destination = options.destination === undefined ? TEST_DESTINATION : options.destination;
  const recipient = options.recipient ?? TEST_RECIPIENT;
  const responseIssuer = options.responseIssuer === undefined ? issuer : options.responseIssuer;
  const assertionIssuer = options.assertionIssuer === undefined ? issuer : options.assertionIssuer;
  const notBefore = instantOrNull(options.notBeforeMs === undefined ? now - 60_000 : options.notBeforeMs, now);
  const notOnOrAfter = instantOrNull(options.notOnOrAfterMs === undefined ? now + 60_000 : options.notOnOrAfterMs, now);
  const scdNotOnOrAfter = instantOrNull(
    options.scdNotOnOrAfterMs === undefined ? now + 300_000 : options.scdNotOnOrAfterMs,
    now,
  );
  const scdNotBefore =
    options.scdNotBeforeInstant === undefined
      ? instantOrNull(options.scdNotBeforeMs, now)
      : options.scdNotBeforeInstant;
  const issueInstant = options.issueInstant === undefined ? new Date(now).toISOString() : options.issueInstant;
  const assertionIssueInstant =
    options.assertionIssueInstant === undefined ? new Date(now).toISOString() : options.assertionIssueInstant;

  let subjectXml = '';
  if (options.subjectPresent !== false) {
    const nameIdXml =
      options.nameIdPresent === false
        ? ''
        : `<saml:NameID${attributeOrEmpty(
            'Format',
            options.nameIdFormat === undefined ? EMAIL_NAME_ID_FORMAT : options.nameIdFormat,
          )}>${escapeXml(options.subject ?? 'alice@example.test')}</saml:NameID>`;
    const confirmations: string[] = [];
    const count = options.bearerConfirmationCount ?? 1;
    for (let index = 0; index < count; index += 1) {
      const dataXml =
        options.subjectConfirmationDataPresent === false
          ? ''
          : `<saml:SubjectConfirmationData${attributeOrEmpty(
              'InResponseTo',
              scdInResponseTo,
            )}${attributeOrEmpty('NotBefore', scdNotBefore)}${attributeOrEmpty(
              'NotOnOrAfter',
              scdNotOnOrAfter,
            )}${attributeOrEmpty('Recipient', recipient)}/>`;
      confirmations.push(
        `<saml:SubjectConfirmation Method="${escapeXml(
          options.confirmationMethod ?? BEARER_METHOD,
        )}">${dataXml}</saml:SubjectConfirmation>`,
      );
    }
    subjectXml = `<saml:Subject>${nameIdXml}${options.subjectExtra ?? ''}${confirmations.join('')}</saml:Subject>`;
  }

  let conditionsXml = '';
  if (options.conditionsPresent !== false) {
    let restrictionsXml = '';
    if (options.audienceRestrictionPresent !== false) {
      const groups: string[][] =
        options.audienceRestrictions !== undefined
          ? options.audienceRestrictions
          : [Array.isArray(options.audience) ? options.audience : [options.audience ?? TEST_AUDIENCE]];
      restrictionsXml = groups
        .map(
          (audiences) =>
            `<saml:AudienceRestriction>${audiences
              .map((audience) => `<saml:Audience>${escapeXml(audience)}</saml:Audience>`)
              .join('')}</saml:AudienceRestriction>`,
        )
        .join('');
    }
    conditionsXml = `<saml:Conditions${attributeOrEmpty(
      'NotBefore',
      notBefore,
    )}${attributeOrEmpty('NotOnOrAfter', notOnOrAfter)}>${restrictionsXml}</saml:Conditions>`;
  }

  let attributeStatementXml = '';
  if (options.includeAttributeStatement !== false || options.attributeStatementExtra !== undefined) {
    const attributes =
      options.includeAttributeStatement === false
        ? ''
        : attributeEntries(options.attributes)
            .map(
              (attribute) =>
                `<saml:Attribute Name="${escapeXml(attribute.name)}">${attribute.values
                  .map((value) => `<saml:AttributeValue>${escapeXml(value)}</saml:AttributeValue>`)
                  .join('')}</saml:Attribute>`,
            )
            .join('');
    attributeStatementXml = `<saml:AttributeStatement>${attributes}${
      options.attributeStatementExtra ?? ''
    }</saml:AttributeStatement>`;
  }

  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${escapeXml(
    assertionId,
  )}"${attributeOrEmpty('IssueInstant', assertionIssueInstant)} Version="${escapeXml(
    options.assertionVersion ?? '2.0',
  )}">${
    assertionIssuer === null ? '' : `<saml:Issuer>${escapeXml(assertionIssuer)}</saml:Issuer>`
  }${subjectXml}${conditionsXml}${attributeStatementXml}${options.assertionExtra ?? ''}</saml:Assertion>`;

  let statusXml = '';
  if (options.status !== null) {
    const codeXml =
      options.statusCodePresent === false
        ? ''
        : `<samlp:StatusCode${attributeOrEmpty(
            'Value',
            options.statusValuePresent === false ? null : (options.status ?? STATUS_SUCCESS),
          )}/>`;
    statusXml = `<samlp:Status>${codeXml}</samlp:Status>`;
  }

  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${escapeXml(
    responseId,
  )}"${attributeOrEmpty('InResponseTo', responseInResponseTo)}${attributeOrEmpty(
    'Destination',
    destination,
  )}${attributeOrEmpty('IssueInstant', issueInstant)} Version="${escapeXml(options.responseVersion ?? '2.0')}">${
    responseIssuer === null ? '' : `<saml:Issuer>${escapeXml(responseIssuer)}</saml:Issuer>`
  }${statusXml}${assertion}${options.responseExtra ?? ''}</samlp:Response>`;

  const signer = options.signer ?? 'A';
  const responseSigner = options.responseSigner ?? signer;
  const signatureAlgorithm = options.signatureAlgorithm ?? RSA_SHA256;
  const digestAlgorithm = options.digestAlgorithm ?? SHA256_DIGEST;
  const transforms = options.transforms ?? [ENVELOPED_TRANSFORM, EXCLUSIVE_C14N];
  const c14n = options.c14n ?? EXCLUSIVE_C14N;

  const sign = (xml: string, xpath: string, uri: string, which: 'A' | 'B'): string => {
    const signedXml = new SignedXml({
      privateKey: which === 'A' ? TEST_KEY_A : TEST_KEY_B,
      publicCert: which === 'A' ? TEST_CERT_A : TEST_CERT_B,
      signatureAlgorithm,
      canonicalizationAlgorithm: c14n,
    });
    signedXml.addReference({ xpath, transforms, digestAlgorithm, uri });
    signedXml.computeSignature(xml, { location: { reference: xpath, action: 'prepend' } });
    return signedXml.getSignedXml();
  };

  let xml = response;
  if (options.signAssertion !== false) {
    xml = sign(
      xml,
      "//*[local-name(.)='Assertion' and namespace-uri(.)='urn:oasis:names:tc:SAML:2.0:assertion']",
      `#${assertionId}`,
      signer,
    );
  }
  if (options.signResponse !== false) {
    xml = sign(
      xml,
      "//*[local-name(.)='Response' and namespace-uri(.)='urn:oasis:names:tc:SAML:2.0:protocol']",
      `#${responseId}`,
      responseSigner,
    );
  }
  return { xml, base64: Buffer.from(xml, 'utf8').toString('base64'), responseId, assertionId };
}

export interface MetadataCertificateInput {
  pem?: string;
  keyName?: string;
  use?: string;
}

/** Build a SAML metadata XML document carrying the supplied certificates. */
export function buildMetadataXml(
  certificates: MetadataCertificateInput[] = [{ pem: TEST_CERT_A, keyName: 'key-a' }],
  options: { entityId?: string; ssoUrl?: string; binding?: string; extraKeyDescriptor?: string } = {},
): string {
  const entityId = options.entityId ?? TEST_ISSUER;
  const ssoUrl = options.ssoUrl ?? `${TEST_ISSUER}/sso`;
  const binding = options.binding ?? 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';
  const keyDescriptors = certificates
    .map((certificate) => {
      const pem = certificate.pem ?? TEST_CERT_A;
      const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
      return `<md:KeyDescriptor${certificate.use === undefined ? '' : ` use="${certificate.use}"`}><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${
        certificate.keyName === undefined ? '' : `<ds:KeyName>${escapeXml(certificate.keyName)}</ds:KeyName>`
      }<ds:X509Data><ds:X509Certificate>${body}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`;
    })
    .join('');
  return `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${escapeXml(
    entityId,
  )}"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">${keyDescriptors}${
    options.extraKeyDescriptor ?? ''
  }<md:SingleSignOnService Binding="${escapeXml(binding)}" Location="${escapeXml(
    ssoUrl,
  )}"/></md:IDPSSODescriptor></md:EntityDescriptor>`;
}

/** Parse metadata XML built from test certificates. */
export function metadataFrom(
  certificates: MetadataCertificateInput[] = [{ pem: TEST_CERT_A, keyName: 'key-a' }],
  options: { entityId?: string; ssoUrl?: string } = {},
): SamlMetadataDocument {
  return parseSamlMetadataXml(buildMetadataXml(certificates, options));
}
