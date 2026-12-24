/**
 * TlsConfig — eager validation of TLS material and PEM CRLs.
 *
 * The CRL must be refused while the transport is being configured, not on the
 * first handshake; these cases pin the named error, its code and the coverage of
 * every missing/blank field branch with real PEM material from the test CA.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { TlsConfigurationError, validateTlsCrl, validateTlsMaterial } from '../../consensus/transport/TlsConfig';
import { generateClusterCerts, generateTestCrl, type TestClusterCerts } from '../../testing/test-certs';

let certs: TestClusterCerts;
let validCrl: string;

beforeAll(() => {
  certs = generateClusterCerts(2);
  validCrl = generateTestCrl(certs.caPem, certs.caKeyPem, [certs.nodes[1]!.serialNumber]);
});

describe('validateTlsCrl', () => {
  it('accepts a valid PEM CRL as a string or Buffer', () => {
    expect(() => validateTlsCrl(undefined)).not.toThrow();
    expect(() => validateTlsCrl(validCrl)).not.toThrow();
    expect(() => validateTlsCrl(Buffer.from(validCrl, 'utf8'))).not.toThrow();
  });

  it('rejects empty and malformed CRLs with a named configuration error', () => {
    for (const bad of [
      '',
      '   ',
      Buffer.alloc(0),
      'not a crl',
      '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
    ]) {
      let caught: unknown;
      try {
        validateTlsCrl(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected ${JSON.stringify(String(bad))} to be refused`).toBeInstanceOf(TlsConfigurationError);
      const error = caught as TlsConfigurationError;
      expect(error.name).toBe('TlsConfigurationError');
      expect(error.code).toBe('ERR_INVALID_CRL');
      expect(error.message).toMatch(/CRL/);
    }
  });
});

describe('generateTestCrl serial encoding', () => {
  it('encodes odd-length and high-bit serials as valid DER integers', () => {
    // '1' is odd-length (left-padded) and its DER content has the high bit clear;
    // '80' is even-length with the high bit set and needs a leading zero byte;
    // '00ff' exercises leading-zero stripping.
    for (const serial of ['1', '80', '7f', '00ff']) {
      const crl = generateTestCrl(certs.caPem, certs.caKeyPem, [serial]);
      expect(() => validateTlsCrl(crl), `serial ${serial}`).not.toThrow();
    }
  });
});

describe('validateTlsMaterial', () => {
  const material = (): { cert: string; key: string; ca: string } => ({
    cert: certs.nodes[0]!.cert,
    key: certs.nodes[0]!.key,
    ca: certs.caPem,
  });

  it('accepts a complete bundle with and without a CRL, as strings and Buffers', () => {
    expect(() => validateTlsMaterial(material())).not.toThrow();
    expect(() => validateTlsMaterial({ ...material(), crl: validCrl })).not.toThrow();
    const base = material();
    expect(() =>
      validateTlsMaterial({
        cert: Buffer.from(base.cert),
        key: Buffer.from(base.key),
        ca: Buffer.from(base.ca),
        crl: Buffer.from(validCrl),
      }),
    ).not.toThrow();
  });

  it('names every missing field as ERR_INVALID_TLS_CONFIGURATION', () => {
    for (const field of ['cert', 'key', 'ca'] as const) {
      for (const empty of ['', '   ', Buffer.alloc(0)]) {
        let caught: unknown;
        try {
          validateTlsMaterial({ ...material(), [field]: empty });
        } catch (err) {
          caught = err;
        }
        expect(caught, `${field} should refuse ${String(empty)}`).toBeInstanceOf(TlsConfigurationError);
        const error = caught as TlsConfigurationError;
        expect(error.code).toBe('ERR_INVALID_TLS_CONFIGURATION');
        expect(error.message).toContain(field);
      }
    }
  });

  it('reports unparseable certificate material as a named configuration error', () => {
    let caught: unknown;
    try {
      validateTlsMaterial({ ...material(), cert: 'not a certificate' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TlsConfigurationError);
    const error = caught as TlsConfigurationError;
    expect(error.code).toBe('ERR_INVALID_TLS_CONFIGURATION');
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.message).toMatch(/Invalid TLS configuration/);
  });

  it('keeps the CRL error code when the CRL is the invalid field', () => {
    let caught: unknown;
    try {
      validateTlsMaterial({ ...material(), crl: 'garbage' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TlsConfigurationError);
    expect((caught as TlsConfigurationError).code).toBe('ERR_INVALID_CRL');
  });
});
