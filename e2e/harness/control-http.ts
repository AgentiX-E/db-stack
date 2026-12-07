/**
 * One HTTP exchange against a control plane, for the acceptance suites.
 *
 * The suites that drive a real node share three facts about the wire: a body is
 * JSON, a refusal is a problem document rather than a 200 with an `error` field,
 * and an empty response body is `null` rather than `{}`. Writing that three times
 * is how one suite ends up parsing a refusal as an answer.
 *
 * Nothing here knows an endpoint: the path, the method and the body belong to the
 * caller, because a helper that offered `status()`/`group()` methods would be a
 * second copy of the contract this repository generates from one table.
 */

import { request } from 'node:http';

/** What one exchange produced. `body` is parsed JSON, or `null` for an empty reply. */
export interface ControlAnswer {
  readonly status: number;
  readonly body: any;
}

/** Send one request to `127.0.0.1:<port>` and read the whole reply. */
export function controlCall(port: number, method: string, path: string, body?: unknown): Promise<ControlAnswer> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers:
          payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(payload.length) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          // Node sets `statusCode` before the handler runs, so there is no default
          // worth inventing: a `?? 0` here is a branch no server can produce, and a
          // status of zero is a value no endpoint sends. A conversion keeps the type
          // honest without a fallback that would hide a missing status behind `0`.
          resolve({ status: Number(res.statusCode), body: text.length === 0 ? null : JSON.parse(text) });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}
