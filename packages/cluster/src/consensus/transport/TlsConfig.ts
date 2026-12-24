/**
 * Shared TLS material types and validation for the Raft transports.
 *
 * The certificate revocation list is validated while the configuration is being
 * installed, not on the first handshake. A CRL whose PEM label or ASN.1 body is
 * malformed is a configuration error, and an operator pasting the wrong block
 * should learn that when the transport is constructed or rotated rather than
 * from a peer connection that silently never establishes.
 *
 * CRL enforcement itself happens in Node's TLS stack: the server checks client
 * certificates against `crl` when `requestCert` / `rejectUnauthorized` are on,
 * and a dialling client checks the server certificate against the same option
 * when it supplies one.
 */

import tls from 'node:tls';

/**
 * Peer identity verification options for the cluster transport.
 */
export interface PeerTlsVerifyOptions {
  /** CN prefix allowlist. Verifies the certificate CN starts with any of these prefixes.
   *  Default: ["raft-node-"], validates CN === "raft-node-{peerId}".
   *  Set ["*"] or empty array to skip CN check. */
  allowedCNPrefixes?: string[];
  /** SAN DNS entry prefix allowlist. Verifies SAN contains a DNS: entry starting with this prefix.
   *  Default: ["raft-node-"], requires SAN to contain "DNS:raft-node-{peerId}". */
  allowedSANPrefixes?: string[];
  /** Whether to skip ext_key_usage check. Set true to accept certs without extKeyUsage.
   *  Node.js v24+ maps extKeyUsage OID to OID strings instead of friendly names,
   *  when false (default), matches both friendly names and OID strings. */
  skipExtKeyUsageCheck?: boolean;
}

/**
 * TLS material consumed by `RaftTcpTransport`, `ConnectionPool` and
 * `TcpSecureTransport`: a certificate, its private key, the CA that signs peers,
 * an optional PEM CRL, and the peer verification options.
 */
export interface RaftTcpTransportTlsConfig {
  cert: Buffer | string;
  key: Buffer | string;
  ca: Buffer | string;
  /**
   * PEM-encoded X.509 certificate revocation list. When present it is enforced
   * at the TLS handshake: on the server side for client certificates (with
   * `requestCert` / `rejectUnauthorized` active) and on the client side for the
   * server certificate. Omit it for the previous behaviour.
   */
  crl?: Buffer | string;
  verify?: PeerTlsVerifyOptions;
}

/** Error codes raised when TLS material or a CRL cannot be accepted. */
export type TlsConfigurationErrorCode = 'ERR_INVALID_CRL' | 'ERR_INVALID_TLS_CONFIGURATION';

/**
 * A TLS configuration refusal: missing or unparseable material, or an invalid
 * PEM CRL. Thrown eagerly by transport construction and by live rotation.
 */
export class TlsConfigurationError extends Error {
  readonly code: TlsConfigurationErrorCode;

  constructor(code: TlsConfigurationErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TlsConfigurationError';
    this.code = code;
  }
}

function isBlankMaterial(value: Buffer | string): boolean {
  return typeof value === 'string' ? value.trim().length === 0 : value.length === 0;
}

/**
 * Validate an optional PEM CRL.
 *
 * `tls.createSecureContext({ crl })` parses and checks the CRL synchronously
 * (Node 22), so the failure lands here rather than on a handshake.
 */
export function validateTlsCrl(crl: Buffer | string | undefined): void {
  if (crl === undefined) return;
  if (isBlankMaterial(crl)) {
    throw new TlsConfigurationError('ERR_INVALID_CRL', 'Invalid TLS CRL: the CRL material is empty');
  }
  try {
    tls.createSecureContext({ crl });
  } catch (cause) {
    throw new TlsConfigurationError(
      'ERR_INVALID_CRL',
      `Invalid TLS CRL: expected a PEM-encoded X.509 CRL (${String(cause)})`,
      { cause },
    );
  }
}

/**
 * Validate a complete TLS bundle before it replaces the live material.
 *
 * Every field is checked before anything is swapped, so a refused rotation
 * leaves the previous (last known good) configuration serving.
 */
export function validateTlsMaterial(config: RaftTcpTransportTlsConfig): void {
  if (isBlankMaterial(config.cert)) {
    throw new TlsConfigurationError('ERR_INVALID_TLS_CONFIGURATION', 'Invalid TLS configuration: cert is empty');
  }
  if (isBlankMaterial(config.key)) {
    throw new TlsConfigurationError('ERR_INVALID_TLS_CONFIGURATION', 'Invalid TLS configuration: key is empty');
  }
  if (isBlankMaterial(config.ca)) {
    throw new TlsConfigurationError('ERR_INVALID_TLS_CONFIGURATION', 'Invalid TLS configuration: ca is empty');
  }
  validateTlsCrl(config.crl);
  try {
    tls.createSecureContext({
      cert: config.cert,
      key: config.key,
      ca: config.ca,
      ...(config.crl !== undefined ? { crl: config.crl } : {}),
    });
  } catch (cause) {
    throw new TlsConfigurationError('ERR_INVALID_TLS_CONFIGURATION', `Invalid TLS configuration: ${String(cause)}`, {
      cause,
    });
  }
}
