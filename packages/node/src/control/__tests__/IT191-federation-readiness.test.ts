/**
 * IT-191 — "not wired" and "wired but not running" are two different refusals.
 *
 * A control plane that answered `200 {}` for a subsystem that is not running
 * would be telling an operator the federation has no peers and owes nothing. The
 * two cases below are the distinction, through the listener:
 *
 *   - the host supplied no callback (`501 E_CAPABILITY_GAP`, naming the member) —
 *     a configuration to change;
 *   - the host supplied the callback and it answered `null` (`503 E_NOT_READY`) —
 *     a deployment to finish starting.
 *
 * The federation port is the first to have a nullable answer, because a
 * `FederationManager` exists before `start()` does: the object can be constructed,
 * wired and asked, and every protocol it owns is still absent.
 */

import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { ControlServer } from '../server/ControlServer.js';
import type { ControlHostPorts } from '../ports.js';

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly json: unknown;
}

function call(port: number, method: string, path: string, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' } }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, text, json });
        });
      },
    );
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

const servers: ControlServer[] = [];

async function listening(capabilities: ControlHostPorts): Promise<number> {
  const server = new ControlServer({
    port: 0,
    capabilities,
    authorize: () => ['read', 'admin', 'audit'],
  });
  await server.start();
  servers.push(server);
  return server.port!;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop();
});

const C23 = ['GET', '/control/federation/status'] as const;
const C24 = ['GET', '/control/federation/positions'] as const;
const C25 = ['POST', '/control/federation/sweep'] as const;
const C26 = ['POST', '/control/federation/verify/convergence'] as const;

describe('IT-191 — the federation endpoints refuse by name', () => {
  it('answers 503 when the callback exists and the subsystem does not', async () => {
    const port = await listening({
      federation: {
        status: () => null,
        positions: () => null,
        sweep: () => null,
        verifyConvergence: () => null,
      },
    });

    for (const [method, path] of [C23, C24, C25]) {
      const answer = await call(port, method, path);
      expect(answer.status, path).toBe(503);
      expect(answer.json, path).toMatchObject({
        code: 'E_NOT_READY',
        status: 503,
        instance: path,
        detail: expect.stringContaining('federation subsystem is not running'),
      });
    }

    const convergence = await call(port, C26[0], C26[1], JSON.stringify({ left: 'dc-a', right: 'dc-b' }));
    expect(convergence.status).toBe(503);
    expect(convergence.json).toMatchObject({ code: 'E_NOT_READY' });
  });

  it('answers 501 naming the member when the host supplied no callback', async () => {
    const port = await listening({ federation: {} });

    const answer = await call(port, C25[0], C25[1]);

    expect(answer.status).toBe(501);
    expect(answer.json).toMatchObject({
      code: 'E_CAPABILITY_GAP',
      detail: expect.stringContaining('federation.sweep'),
    });
  });

  it('answers the endpoint when the subsystem is running', async () => {
    const port = await listening({
      federation: {
        sweep: () => ({
          swept: false,
          peersAsked: 0,
          answered: 0,
          bucketsPushed: 0,
          entriesPushed: 0,
          selfRoot: null,
          elapsedMs: 0,
        }),
      },
    });

    const answer = await call(port, C25[0], C25[1]);

    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ swept: false, elapsedMs: 0 });
  });
});
