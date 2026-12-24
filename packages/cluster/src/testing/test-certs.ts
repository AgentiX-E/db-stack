/**
 * Self-signed TLS certificate generation for integration tests.
 *
 * Uses node-forge to generate CA + server certs per node, and to sign X.509
 * certificate revocation lists for CRL tests. Compatible with Node.js v24+
 * without experimental APIs.
 *
 * CRITICAL NOTES (Node.js v24.14):
 *   1. CN MUST be `raft-node-N` — ConnectionPool._createTLSSocket
 *      checkServerIdentity validates CN against `raft-node-${peerId}`.
 *   2. SAN MUST include `DNS:raft-node-N` — same checkServerIdentity
 *      validates SAN includes this entry.
 *   3. extKeyUsage is OMITTED — Node.js v24 maps it as OID strings
 *      (e.g. "1.3.6.1.5.5.7.3.1") not friendly names ("serverAuth"),
 *      causing includes("serverAuth") check in ConnectionPool to fail.
 *   4. keyUsage IS included (digitalSignature + keyEncipherment).
 *   5. TLS 1.3 only, CA must have basicConstraints: cA=true.
 */

import forge from 'node-forge';

const pki = forge.pki;
const asn1 = forge.asn1;

export interface CertBundle {
  key: string;
  cert: string;
  ca: string;
  /** Hex serial number of the issued certificate; name it to revoke it in a CRL. */
  serialNumber: string;
}

function generateCA(): { key: forge.pki.rsa.PrivateKey; keyPem: string; certPem: string } {
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = Date.now().toString(16);
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);

  const attrs = [{ name: 'commonName', value: 'Integration Test CA' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([{ name: 'basicConstraints', cA: true, critical: true }]);

  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    key: keys.privateKey,
    keyPem: pki.privateKeyToPem(keys.privateKey),
    certPem: pki.certificateToPem(cert),
  };
}

function generateNodeCert(caKey: forge.pki.rsa.PrivateKey, caPemCert: string, nodeName: string): CertBundle {
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  const serialNumber = Date.now().toString(16) + Math.random().toString(16).slice(2);
  cert.serialNumber = serialNumber;
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 365 * 86400000);

  const attrs = [{ name: 'commonName', value: nodeName }];
  cert.setSubject(attrs);
  cert.setIssuer([{ name: 'commonName', value: 'Integration Test CA' }]);

  // IMPORTANT: Only include keyUsage, NOT extKeyUsage.
  // Node.js v24 maps extKeyUsage OIDs as raw OID strings
  // not friendly names, breaking ConnectionPool's checkServerIdentity.
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    {
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: nodeName }, // DNS:raft-node-N (required)
        { type: 2, value: 'localhost' }, // DNS:localhost
        { type: 7, value: '127.0.0.1' }, // IP:127.0.0.1
      ],
    },
  ]);

  cert.sign(caKey, forge.md.sha256.create());

  return {
    key: pki.privateKeyToPem(keys.privateKey),
    cert: pki.certificateToPem(cert),
    ca: caPemCert,
    serialNumber,
  };
}

export interface TestClusterCerts {
  caPem: string;
  /** Private key of the test CA, for signing rotated/re-issued leaves and CRLs. */
  caKeyPem: string;
  nodes: CertBundle[];
  rogue: CertBundle;
}

export function generateClusterCerts(nodeCount: number): TestClusterCerts {
  const ca = generateCA();

  const nodes: CertBundle[] = [];
  for (let i = 1; i <= nodeCount; i++) {
    nodes.push(generateNodeCert(ca.key, ca.certPem, `raft-node-${i}`));
  }

  // Generate a rogue CA + cert for rejection testing
  const rogueCA = generateCA();
  const rogue = generateNodeCert(rogueCA.key, rogueCA.certPem, 'rogue-node');

  return { caPem: ca.certPem, caKeyPem: ca.keyPem, nodes, rogue };
}

/**
 * Issue another leaf certificate from an existing test CA (for example the
 * replacement certificate of a node whose previous certificate was revoked).
 */
export function issueClusterCert(caPem: string, caKeyPem: string, commonName: string): CertBundle {
  return generateNodeCert(pki.privateKeyFromPem(caKeyPem), caPem, commonName);
}

/**
 * Encode a hex serial number as the DER INTEGER content of a CRL entry.
 *
 * Positive integers whose high bit is set need a leading zero byte so the DER
 * decoder does not read them as negative; odd-length hex is left-padded.
 */
function crlSerialBytes(hexSerial: string): string {
  let hex = hexSerial.replace(/^0+/, '');
  if (hex.length % 2 === 1) hex = `0${hex}`;
  const bytes = forge.util.hexToBytes(hex);
  return (bytes.charCodeAt(0) & 0x80) !== 0 ? `\0${bytes}` : bytes;
}

/** OID of sha256WithRSAEncryption (1.2.840.113549.1.1.11). */
const SHA256_WITH_RSA_OID = '1.2.840.113549.1.1.11';

function sha256WithRsaAlgorithm(): forge.asn1.Asn1 {
  return asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(SHA256_WITH_RSA_OID).getBytes()),
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.NULL, false, ''),
  ]);
}

/**
 * Sign a PEM X.509 v2 certificate revocation list with the test CA.
 *
 * Used only by tests: the production packages accept a `crl` PEM and validate
 * it with Node's TLS stack, they never mint one.
 */
export function generateTestCrl(caPem: string, caKeyPem: string, revokedSerialNumbers: readonly string[]): string {
  const caCert = pki.certificateFromPem(caPem);
  const caKey = pki.privateKeyFromPem(caKeyPem);
  const now = new Date();
  const nextUpdate = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const revoked = asn1.create(
    asn1.Class.UNIVERSAL,
    asn1.Type.SEQUENCE,
    true,
    revokedSerialNumbers.map((serial) =>
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.INTEGER, false, crlSerialBytes(serial)),
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.UTCTIME, false, asn1.dateToUtcTime(now)),
      ]),
    ),
  );

  const tbsCertificateList = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    // Version 2 (integer value 1) — required when revokedCertificates is present.
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.INTEGER, false, '\x01'),
    sha256WithRsaAlgorithm(),
    pki.distinguishedNameToAsn1(caCert.subject),
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.UTCTIME, false, asn1.dateToUtcTime(now)),
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.UTCTIME, false, asn1.dateToUtcTime(nextUpdate)),
    revoked,
  ]);

  const digest = forge.md.sha256.create();
  digest.update(asn1.toDer(tbsCertificateList).getBytes());
  const signature = caKey.sign(digest);

  const certificateList = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    tbsCertificateList,
    sha256WithRsaAlgorithm(),
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.BITSTRING, false, `\0${signature}`),
  ]);

  const der = asn1.toDer(certificateList).getBytes();
  const base64 = Buffer.from(der, 'binary').toString('base64');
  const lines = base64.match(/.{1,64}/g)!;
  return `-----BEGIN X509 CRL-----\n${lines.join('\n')}\n-----END X509 CRL-----\n`;
}
