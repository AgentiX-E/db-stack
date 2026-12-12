/**
 * OIDC provider — a real HTTPS service that publishes a JWKS and signs JWTs.
 *
 * It owns a freshly generated RSA key, exposes the public part as a JWKS at
 * /.well-known/jwks.json and issues RS256 tokens at /token. The test fetches
 * the JWKS over a real TLS socket (no fixture, no stub) and verifies the token
 * with the host-side verifier. This is the infrastructure the engine-agnostic
 * packages deliberately decline to embed, exercised as a consumer would use it.
 *
 * IPC contract
 * ------------
 *   parent -> provider : { cmd: 'stop' }
 *   provider -> parent : { type: 'ready', data: { port, kid } }
 *                        { type: 'error', data: { message } }
 */

import https from 'node:https';
import { generateKeyPairSync, sign } from 'node:crypto';

const RAW = process.env.JWKS_PROVIDER_CONFIG;
if (!RAW) {
  process.stderr.write('[jwks-provider] JWKS_PROVIDER_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);

function send(message) {
  process.send?.(message);
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const kid = cfg.kid ?? 'provider-key-1';
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
const issuer = cfg.issuer ?? 'https://idp.example';
const audience = cfg.audience ?? 'db-stack';

const b64url = (value) => Buffer.from(value).toString('base64url');

function issueToken(claims) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const payload = b64url(JSON.stringify(claims));
  const input = `${header}.${payload}`;
  const signature = sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  return `${input}.${signature}`;
}

const server = https.createServer(
  { cert: cfg.cert.cert, key: cfg.cert.key, ca: cfg.cert.ca, minVersion: 'TLSv1.3' },
  (req, res) => {
    const url = new URL(req.url ?? '/', `https://${req.headers.host}`);
    if (url.pathname === '/.well-known/jwks.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (url.pathname === '/token') {
      const now = Math.floor(Date.now() / 1000);
      const token = issueToken({
        iss: issuer,
        aud: audience,
        sub: url.searchParams.get('sub') ?? 'user-1',
        iat: now,
        nbf: now,
        exp: now + 300,
      });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(token);
      return;
    }
    res.writeHead(404);
    res.end();
  },
);

server.listen(cfg.port, cfg.host ?? '127.0.0.1', () => {
  send({ type: 'ready', data: { port: cfg.port, kid, issuer, audience } });
});

server.on('error', (err) => send({ type: 'error', data: { message: err.message } }));

process.on('message', (msg) => {
  // `close` without an exit is a process that never leaves: the IPC channel keeps
  // the loop alive, so the harness has to SIGKILL it five seconds later — and a
  // SIGKILLed child writes no V8 coverage dump, which is how this program stayed
  // invisible to `harness/coverage.ts` for as long as the report existed.
  if (msg && msg.cmd === 'stop') {
    server.close();
    setTimeout(() => process.exit(0), 50);
  }
});
