/**
 * Real certificates for the mTLS tests.
 *
 * Generated once per process with `openssl`: a throwaway CA, a server
 * certificate for `localhost` and a client certificate for `CN=operator`.
 * Nothing is stored in the repository, and nothing is faked — the handshake
 * these tests exercise is the one a deployment performs.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** The three PEM pairs plus the CA a client needs to verify the server. */
export interface TestCertificates {
  readonly ca: Buffer;
  readonly serverCert: Buffer;
  readonly serverKey: Buffer;
  readonly clientCert: Buffer;
  readonly clientKey: Buffer;
  /** A client identity signed by the same CA but carrying no common name. */
  readonly unnamedCert: Buffer;
  readonly unnamedKey: Buffer;
}

let cachedPrimary: TestCertificates | null = null;
let cachedForeign: TestCertificates | null = null;

function openssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

/**
 * Generate (once) and return a CA, a server identity and a client identity.
 *
 * `variant` selects an independent PKI, so a test can prove that a certificate
 * from another CA is refused rather than merely that a valid one is accepted.
 */
export function testCertificates(variant: 'primary' | 'foreign' = 'primary'): TestCertificates {
  if (variant === 'primary' && cachedPrimary !== null) return cachedPrimary;
  if (variant === 'foreign' && cachedForeign !== null) return cachedForeign;
  const dir = mkdtempSync(join(tmpdir(), `db-control-certs-${variant}-`));
  const file = (name: string): string => join(dir, name);

  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    file('ca.key'),
    '-out',
    file('ca.crt'),
    '-days',
    '2',
    '-subj',
    `/CN=db-stack ${variant} CA`,
  ]);

  const issue = (name: string, subject: string, extensions?: string): void => {
    openssl([
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      file(`${name}.key`),
      '-out',
      file(`${name}.csr`),
      '-subj',
      subject,
    ]);
    const args = [
      'x509',
      '-req',
      '-in',
      file(`${name}.csr`),
      '-CA',
      file('ca.crt'),
      '-CAkey',
      file('ca.key'),
      '-CAcreateserial',
      '-out',
      file(`${name}.crt`),
      '-days',
      '2',
    ];
    if (extensions !== undefined) {
      const extFile = file(`${name}.ext`);
      writeFileSync(extFile, extensions);
      args.push('-extfile', extFile);
    }
    openssl(args);
  };

  issue('server', '/CN=localhost', 'subjectAltName=DNS:localhost,IP:127.0.0.1');
  issue('client', variant === 'primary' ? '/CN=operator' : '/CN=impostor');
  issue('unnamed', '/O=db-stack test client');

  const certificates: TestCertificates = {
    ca: readFileSync(file('ca.crt')),
    serverCert: readFileSync(file('server.crt')),
    serverKey: readFileSync(file('server.key')),
    clientCert: readFileSync(file('client.crt')),
    clientKey: readFileSync(file('client.key')),
    unnamedCert: readFileSync(file('unnamed.crt')),
    unnamedKey: readFileSync(file('unnamed.key')),
  };
  if (variant === 'primary') cachedPrimary = certificates;
  else cachedForeign = certificates;
  return certificates;
}
