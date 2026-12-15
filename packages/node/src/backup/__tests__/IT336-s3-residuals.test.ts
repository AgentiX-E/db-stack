/**
 * IT-336 — the S3 backend's decisions that a mocked send never had to answer.
 *
 * The backend is a translation layer: a configuration becomes a client, a file becomes a
 * checksummed request, a refusal becomes a retry or a name. The existing suite stubs
 * `send` and checks most command shapes, so the survivors left in the mutation report are
 * the places where a stub accepts anything: the defaults handed to the SDK, the checksum
 * value, the backoff schedule, the exact threshold, an empty response body, the pagination
 * loop and the guards around a missing client. These cases judge each one through a real
 * `S3Client` whose constructor argument is captured before the SDK normalises it.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Upload } from '@aws-sdk/lib-storage';
import type { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** The raw configuration each S3Client was constructed with, in creation order. */
const capturedConfigs: Array<Record<string, unknown>> = [];

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  class CapturingS3Client extends actual.S3Client {
    constructor(config: NonNullable<ConstructorParameters<typeof actual.S3Client>[0]>) {
      capturedConfigs.push(config as unknown as Record<string, unknown>);
      super(config);
    }
  }
  return { ...actual, S3Client: CapturingS3Client };
});

import { S3StorageBackend, type S3StorageBackendConfig } from '../impl/S3StorageBackend.js';

type UploadResult = Awaited<ReturnType<Upload['done']>>;

function s3Error(status: number, name: string, message: string): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
}

const BASE: S3StorageBackendConfig = {
  bucket: 'test-bucket',
  region: 'us-east-1',
  accessKeyId: 'AKIA-test',
  secretAccessKey: 'test-secret',
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  capturedConfigs.length = 0;
  vi.restoreAllMocks();
});

function tempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 's3-it336-'));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, content, 'utf-8');
  return path;
}

async function backendWith(
  overrides: Partial<S3StorageBackendConfig> = {},
): Promise<{ backend: S3StorageBackend; mockSend: ReturnType<typeof vi.fn> }> {
  const mockSend = vi.fn();
  const backend = new S3StorageBackend({ ...BASE, ...overrides });
  await (backend as unknown as { connection(): Promise<unknown> }).connection();
  const client = Reflect.get(backend, 'client') as S3Client;
  Object.assign(client, { send: mockSend });
  return { backend, mockSend };
}

/** Run retries without waiting: record each requested delay and fire it immediately. */
async function withInstantTimers<T>(run: () => Promise<T>): Promise<{ result: T; delays: number[] }> {
  const delays: number[] = [];
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    handler();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  try {
    const result = await run();
    return { result, delays };
  } finally {
    spy.mockRestore();
  }
}

describe('IT-336 — the configuration handed to the SDK', () => {
  it('passes the region and explicit credentials through, and honours timeout overrides', async () => {
    const backend = new S3StorageBackend({
      ...BASE,
      region: 'eu-west-1',
      requestTimeoutMs: 1_234,
      connectTimeoutMs: 567,
      forcePathStyle: true,
    });
    await (backend as unknown as { connection(): Promise<unknown> }).connection();

    const config = capturedConfigs.at(-1)!;
    expect(config['region']).toBe('eu-west-1');
    expect(config['credentials']).toEqual({ accessKeyId: 'AKIA-test', secretAccessKey: 'test-secret' });
    expect(config['requestHandler']).toEqual({ requestTimeout: 1_234, connectionTimeout: 567 });
    expect(config['forcePathStyle']).toBe(true);
  });

  it('defaults absent credentials to empty strings and timeouts to 30s/5s, without forcing path style', async () => {
    const backend = new S3StorageBackend({ bucket: 'b', region: 'us-east-1' });
    await (backend as unknown as { connection(): Promise<unknown> }).connection();

    const config = capturedConfigs.at(-1)!;
    expect(config['credentials']).toEqual({ accessKeyId: '', secretAccessKey: '' });
    expect(config['requestHandler']).toEqual({ requestTimeout: 30_000, connectionTimeout: 5_000 });
    expect(config['forcePathStyle']).toBeUndefined();
    // An absent endpoint is an absent key, not a key set to undefined: the SDK decides
    // whether to build a custom endpoint from the property's presence in some paths.
    expect('endpoint' in config).toBe(false);
  });

  it('resolves the peer SDK once per process and shares the loaded pair across backends', async () => {
    const first = new S3StorageBackend(BASE);
    const second = new S3StorageBackend(BASE);
    await (first as unknown as { connection(): Promise<unknown> }).connection();
    await (second as unknown as { connection(): Promise<unknown> }).connection();

    expect(Reflect.get(first, 'sdk')).toBeDefined();
    expect(Reflect.get(first, 'sdk')).toBe(Reflect.get(second, 'sdk'));
  });
});

describe('IT-336 — the retry schedule and retryable answers', () => {
  it('writes the SHA-256 of the uploaded body as ChecksumSHA256', async () => {
    const source = tempFile('checksum.txt', 'hello s3');
    const { backend, mockSend } = await backendWith();
    mockSend.mockResolvedValueOnce({ ETag: '"ok"' });

    await backend.upload(source, 'backups/checksum.txt');

    const command = mockSend.mock.calls[0]![0];
    const expected = createHash('sha256').update('hello s3').digest('hex');
    expect(command.input.ChecksumSHA256).toBe(expected);
  });

  it('retries a rejection that is not an Error at all', async () => {
    const source = tempFile('null-error.txt', 'payload');
    const { backend, mockSend } = await backendWith();
    mockSend.mockRejectedValueOnce(null).mockResolvedValueOnce({ ETag: '"ok"' });

    const { result } = await withInstantTimers(() => backend.upload(source, 'backups/null-error'));
    expect(result).toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it('retries a 500 response, which is transient just like 503', async () => {
    const source = tempFile('five-hundred.txt', 'payload');
    const { backend, mockSend } = await backendWith();
    mockSend.mockRejectedValueOnce(s3Error(500, 'InternalError', 'boom')).mockResolvedValueOnce({});

    await withInstantTimers(() => backend.upload(source, 'backups/five-hundred'));
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it('waits 500 ms and then 1000 ms between the three attempts', async () => {
    const source = tempFile('backoff.txt', 'payload');
    const { backend, mockSend } = await backendWith();
    mockSend
      .mockRejectedValueOnce(s3Error(503, 'ServiceUnavailable', 'first'))
      .mockRejectedValueOnce(s3Error(503, 'ServiceUnavailable', 'second'))
      .mockResolvedValueOnce({ ETag: '"third"' });

    const { delays } = await withInstantTimers(() => backend.upload(source, 'backups/backoff'));

    expect(mockSend).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([500, 1000]);
  });
});

describe('IT-336 — the threshold, the empty body and the listing edges', () => {
  it('chooses multipart when the file is exactly the threshold size', async () => {
    const source = tempFile('exact.bin', 'four');
    const { backend, mockSend } = await backendWith({ multipartThreshold: 4 });
    const done = vi.spyOn(Upload.prototype, 'done').mockImplementation(function (this: Upload) {
      const params = (this as unknown as { params: { Body?: AsyncIterable<Uint8Array> } }).params;
      return (async () => {
        for await (const _chunk of params.Body ?? []) {
          // drain the stream so the temp file is not left open
        }
        return {} as UploadResult;
      })();
    });

    await backend.upload(source, 'backups/exact.bin');

    expect(done).toHaveBeenCalledTimes(1);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('reports the empty-body refusal by key after the attempts are spent', async () => {
    const destination = tempFile('empty-body.bin', '');
    const { backend, mockSend } = await backendWith();
    mockSend.mockResolvedValue({});

    await expect(withInstantTimers(() => backend.download('backups/empty', destination))).rejects.toThrow(
      'Empty response body for key: backups/empty',
    );
    expect(mockSend).toHaveBeenCalledTimes(3);
  });

  it('lists an empty result when S3 answers without a Contents field', async () => {
    const { backend, mockSend } = await backendWith({ keyPrefix: 'production/' });
    mockSend.mockResolvedValueOnce({});

    expect(await backend.list('backups/')).toEqual([]);
  });

  it('probes health with the bucket and the fixed probe key', async () => {
    const { backend, mockSend } = await backendWith();
    mockSend.mockResolvedValueOnce({ ContentLength: 0 });

    expect(await backend.health()).toEqual({ ok: true });

    const command = mockSend.mock.calls[0]![0];
    expect(command.input.Bucket).toBe('test-bucket');
    expect(command.input.Key).toBe('.health-check');
  });

  it('pages through usage objects with the bucket and key prefix on every page', async () => {
    const { backend, mockSend } = await backendWith({ keyPrefix: 'production/' });
    mockSend
      .mockResolvedValueOnce({ Contents: [{ Size: 5 }], NextContinuationToken: 'page-2' })
      .mockResolvedValueOnce({ Contents: [{ Size: 7 }] });

    expect(await backend.getUsageBytes()).toBe(12);
    expect(mockSend).toHaveBeenCalledTimes(2);

    const first = mockSend.mock.calls[0]![0];
    const second = mockSend.mock.calls[1]![0];
    expect(first.input.Bucket).toBe('test-bucket');
    expect(first.input.Prefix).toBe('production/');
    expect(second.input.ContinuationToken).toBe('page-2');
  });

  it('sends no SSE-C parameters when only the customer key is configured', async () => {
    const source = tempFile('sse-c-key-only.txt', 'payload');
    const { backend, mockSend } = await backendWith({ sseCustomerKey: 'dGVzdC1rZXktMzI=' });
    mockSend.mockResolvedValueOnce({});

    await backend.upload(source, 'backups/sse-c-key-only');

    const command = mockSend.mock.calls[0]![0];
    expect(command.input.SSECustomerAlgorithm).toBeUndefined();
    expect(command.input.SSECustomerKey).toBeUndefined();
  });
});

describe('IT-336 — destroy around a missing or connected client', () => {
  it('releases the connected client on the first destroy and marks the backend closed', async () => {
    const { backend } = await backendWith();
    const destroy = vi.fn();
    Object.assign(Reflect.get(backend, 'client') as object, { destroy });

    backend.destroy();

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(Reflect.get(backend, 'closed')).toBe(true);
  });

  it('tolerates destroy before any connection was made', () => {
    const backend = new S3StorageBackend(BASE);

    expect(() => backend.destroy()).not.toThrow();
    expect(Reflect.get(backend, 'closed')).toBe(true);
  });
});
