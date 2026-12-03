/**
 * IT-163 — InstallSnapshotHandlerConfig.compression is documented but unused.
 *
 * Contract (InstallSnapshotHandler.ts:10,51): "Compression support (zstd via
 * @mongodb-js/zstd)" and "Compression algorithm: 'none' | 'zstd' (default:
 * 'none')". createChunks() emitted raw file bytes regardless of the setting, so
 * configuring 'zstd' had no effect on the wire data.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { InstallSnapshotHandler } from '../../consensus/extensions/InstallSnapshotHandler';
import type { ShardSnapshotMeta, RaftAdapter } from '../../consensus/core/RaftAdapter';
import type { InstallSnapshotRequest } from '../../interfaces/types';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const ZSTC = Buffer.from([0x5a, 0x53, 0x54, 0x43]);
const meta: ShardSnapshotMeta = {
  lastIncludedIndex: 10,
  lastIncludedTerm: 2,
  nodeId: 1,
  timestamp: 1,
};

describe('IT-163: snapshot compression is applied when configured', () => {
  let dir: string;
  let snapshotPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'it163-compression-'));
    snapshotPath = path.join(dir, 'snapshot.bin');
    // Larger than MessageCompressor's 1024-byte threshold so zstd engages.
    fs.writeFileSync(snapshotPath, Buffer.alloc(4096, 0x61));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('emits a zstd-framed chunk when compression is zstd', async () => {
    const handler = new InstallSnapshotHandler(dir, 1, { compression: 'zstd' });
    const chunks = [];
    for await (const chunk of handler.createChunks(snapshotPath, meta, 'leader-1', 8192)) {
      chunks.push(chunk);
    }

    expect(chunks.length).toBe(1);
    expect((chunks[0]!.data as Buffer).subarray(0, 4).equals(ZSTC)).toBe(true);
  });

  it('round-trips compressed chunks back to the original bytes', async () => {
    const sender = new InstallSnapshotHandler(dir, 1, { compression: 'zstd' });
    const receiver = new InstallSnapshotHandler(dir, 2, { compression: 'zstd' });
    const original = fs.readFileSync(snapshotPath);

    let installed: Buffer | undefined;
    const raft = { getTerm: async () => 2 } as unknown as RaftAdapter;
    const callback = async (data: Buffer): Promise<void> => {
      installed = data;
    };
    let offset = 0;
    for await (const chunk of sender.createChunks(snapshotPath, meta, 'leader-1', 8192)) {
      const req = { ...chunk, term: 2 } as InstallSnapshotRequest;
      await receiver.handleChunk(req, raft, callback);
      offset++;
    }

    expect(offset).toBe(1);
    expect(installed).toBeDefined();
    expect(installed!.equals(original)).toBe(true);
  });

  it('leaves chunks raw under the default none setting (CONTROL)', async () => {
    const handler = new InstallSnapshotHandler(dir, 1, { compression: 'none' });
    const chunks = [];
    for await (const chunk of handler.createChunks(snapshotPath, meta, 'leader-1', 8192)) {
      chunks.push(chunk);
    }

    expect((chunks[0]!.data as Buffer).subarray(0, 4).equals(ZSTC)).toBe(false);
    expect((chunks[0]!.data as Buffer).length).toBe(4096);
  });
});
