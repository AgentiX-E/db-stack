/**
 * InstallSnapshotHandler Unit Tests
 *
 * Iteration 20 — G17 InstallSnapshot RPC protocol implementation.
 *
 * Tests the streaming snapshot transfer protocol: chunk creation,
 * chunk assembly, checksum verification, and snapshot installation.
 *
 * Acceptance Criteria:
 *   AC 20.1: Constructor creates snapshot dir
 *   AC 20.2: createChunks splits file into chunks by chunkSize
 *   AC 20.3: createChunks sets done=true on last chunk
 *   AC 20.4: createChunks computes SHA-256 per chunk
 *   AC 20.5: handleChunk rejects stale leader (term < localTerm)
 *   AC 20.6: handleChunk assembles chunks and calls callback on last chunk
 *   AC 20.7: handleChunk fails when assembly callback throws
 *   AC 20.8: handleChunk detects gaps in offset ordering
 *   AC 20.9: sendSnapshot streams chunks via raft.step()
 *   AC 20.10: sendSnapshot returns false for missing file
 *   AC 20.11: getAssemblyProgress returns current assembly state
 *   AC 20.12: getSnapshotDir returns config path
 *   AC 20.13: getChunkSize returns current size
 *   AC 20.14: setChunkSize updates size (min 4KB)
 *   AC 20.15: reset clears all incoming assembly states
 *   AC 20.16: cleanStaleStates removes timed-out assemblies
 *   AC 20.17: sendSnapshot returns false when file is missing (via existsSync)
 *   AC 20.18: handleChunk verifies offset ordering properly
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { InstallSnapshotHandler } from '../../consensus/extensions/InstallSnapshotHandler';
import type { InstallSnapshotRequest } from '../../interfaces/types';
import type { RaftAdapter } from '../../consensus/core/RaftAdapter';

// ── Helpers ────────────────────────────────────────────────────────

/**
 * Per-process, not per-machine.
 *
 * This suite wipes its snapshot directory before and after every case. A fixed
 * path meant a second run on the same machine deleted the first run's files
 * mid-test, which read as a snapshot-corruption failure in the product.
 */
const SNAPSHOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-snapshots-'));
const NODE_ID = 1;

/** Create a minimal mock RaftAdapter */
function createMockRaft(term: number = 1, leader?: string): any {
  return {
    getTerm: vi.fn().mockResolvedValue(term),
    getLeader: vi.fn().mockResolvedValue(leader ?? null),
    step: vi.fn(),
  };
}

type ChunkOverrides = Omit<Partial<InstallSnapshotRequest>, 'data'> & { data?: string | Buffer };

/** Create a mock InstallSnapshotRequest */
function makeChunk(overrides: ChunkOverrides = {}): InstallSnapshotRequest {
  const { data, ...rest } = overrides;
  return {
    term: 1,
    leaderId: 1,
    lastIncludedIndex: 100,
    lastIncludedTerm: 1,
    offset: 0,
    done: false,
    ...rest,
    data: Buffer.from(data ?? 'data'),
  };
}

describe('InstallSnapshotHandler - Unit', () => {
  let handler: InstallSnapshotHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    // Clean snapshot dir
    if (fs.existsSync(SNAPSHOT_DIR)) {
      fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
    }
    handler = new InstallSnapshotHandler(SNAPSHOT_DIR, NODE_ID);
  });

  afterEach(() => {
    handler.reset();
    if (fs.existsSync(SNAPSHOT_DIR)) {
      fs.rmSync(SNAPSHOT_DIR, { recursive: true, force: true });
    }
  });

  //
  // AC 20.1: Constructor creates snapshot dir
  //
  it('AC 20.1: Constructor creates snapshot dir', () => {
    expect(fs.existsSync(SNAPSHOT_DIR)).toBe(true);
    expect(handler.getSnapshotDir()).toBe(SNAPSHOT_DIR);
  });

  //
  // AC 20.2: createChunks splits file by chunkSize
  //
  it('AC 20.2: createChunks splits file by chunkSize', async () => {
    const filePath = path.join(SNAPSHOT_DIR, 'test-snap.dat');
    const data = Buffer.alloc(10000, 'A'); // 10KB
    fs.writeFileSync(filePath, data);

    const chunks: InstallSnapshotRequest[] = [];
    for await (const chunk of handler.createChunks(
      filePath,
      {
        lastIncludedIndex: 200,
        lastIncludedTerm: 2,
        nodeId: 1,
        shardId: 0,
        timestamp: Date.now(),
      },
      '1',
      4096,
    )) {
      chunks.push(chunk);
    }

    // 10KB / 4KB = 3 chunks (4KB + 4KB + 2KB)
    expect(chunks.length).toBe(3);
    expect(chunks[0]!.data.length).toBe(4096);
    expect(chunks[1]!.data.length).toBe(4096);
    expect(chunks[2]!.data.length).toBe(10000 - 8192);
  });

  //
  // AC 20.3: createChunks sets done=true on last
  //
  it('AC 20.3: createChunks sets done=true on last chunk', async () => {
    const filePath = path.join(SNAPSHOT_DIR, 'test-small.dat');
    fs.writeFileSync(filePath, Buffer.alloc(100, 'B'));

    const chunks: InstallSnapshotRequest[] = [];
    for await (const chunk of handler.createChunks(
      filePath,
      {
        lastIncludedIndex: 50,
        lastIncludedTerm: 1,
        nodeId: 1,
        shardId: 0,
        timestamp: Date.now(),
      },
      '1',
      4096,
    )) {
      chunks.push(chunk);
    }

    expect(chunks.length).toBe(1);
    expect(chunks[0]!.done).toBe(true);
  });

  //
  // AC 20.4: createChunks computes per-chunk checksum
  //
  it('AC 20.4: createChunks computes per-chunk checksum', async () => {
    const filePath = path.join(SNAPSHOT_DIR, 'test-checksum.dat');
    const content = Buffer.from('hello-snapshot');
    fs.writeFileSync(filePath, content);

    const chunks: any[] = [];
    for await (const chunk of handler.createChunks(
      filePath,
      {
        lastIncludedIndex: 50,
        lastIncludedTerm: 1,
        nodeId: 1,
        shardId: 0,
        timestamp: Date.now(),
      },
      '1',
      4096,
    )) {
      chunks.push(chunk);
    }

    expect(chunks.length).toBe(1);
    expect(chunks[0]._checksum).toBeDefined();
    expect(typeof chunks[0]._checksum).toBe('string');
    expect(chunks[0]._checksum.length).toBe(64); // SHA-256 hex
  });

  //
  // AC 20.5: handleChunk rejects stale leader
  //
  it('AC 20.5: handleChunk rejects stale leader term', async () => {
    const raft = createMockRaft(5); // local term = 5
    const chunk = makeChunk({ data: 'test', term: 3 }); // leader term = 3 < 5

    const res = await handler.handleChunk(chunk, raft as any, vi.fn());
    expect(res.success).toBe(false);
    expect(res.bytesStored).toBe(0);
  });

  //
  // AC 20.6: handleChunk assembles and installs on last chunk
  //
  it('AC 20.6: handleChunk assembles chunks and calls callback', async () => {
    const raft = createMockRaft(1);
    const installCallback = vi.fn().mockResolvedValue(undefined);

    // Chunk 1 (offset 0, not done)
    const res1 = await handler.handleChunk(
      makeChunk({ data: 'chunk1', offset: 0, done: false }),
      raft as any,
      installCallback,
    );
    expect(res1.success).toBe(true);
    expect(res1.bytesStored).toBe(6); // 'chunk1'.length
    expect(installCallback).not.toHaveBeenCalled();

    // Chunk 2 (offset 1, done=true)
    const res2 = await handler.handleChunk(
      makeChunk({ data: 'chunk2', offset: 1, done: true }),
      raft as any,
      installCallback,
    );
    expect(res2.success).toBe(true);
    expect(installCallback).toHaveBeenCalledTimes(1);
  });

  //
  // AC 20.7: handleChunk callback throw propagates
  //
  it('AC 20.7: handleChunk propagates callback failure', async () => {
    const raft = createMockRaft(1);
    const installCallback = vi.fn().mockRejectedValue(new Error('apply failed'));

    await expect(
      handler.handleChunk(makeChunk({ data: 'fail', offset: 0, done: true }), raft as any, installCallback),
    ).rejects.toThrow('apply failed');
  });

  //
  // AC 20.8: an offset break invalidates the assembly.
  //
  // The case used to assert the opposite ("gap detection is best-effort",
  // `success: true`), which pinned the defect: appending chunk 2 after chunk 0
  // makes `Buffer.concat` return something that is not the snapshot, so the
  // engine's restore rejects it, the leader retries, the retry duplicates a
  // chunk and corrupts the next assembly too. The follower then never installs
  // while the leader logs a snapshot RPC timeout once a second.
  it('AC 20.8: a gap discards the assembly and tells the leader to restart', async () => {
    const raft = createMockRaft(1);
    const installCallback = vi.fn().mockResolvedValue(undefined);

    await handler.handleChunk(makeChunk({ data: 'first', offset: 0, done: false }), raft as any, installCallback);
    expect(handler.getAssemblyProgress().length).toBe(1);

    // Chunk at offset 2 (offset 1 never arrived).
    const res = await handler.handleChunk(makeChunk({ data: 'third', offset: 2 }), raft as any, installCallback);

    expect(res.success).toBe(false);
    expect(res.bytesStored).toBe(0);
    expect(handler.getAssemblyProgress()).toHaveLength(0);
    expect(installCallback).not.toHaveBeenCalled();
  });

  it('AC 20.8a: a duplicate chunk discards the assembly instead of doubling its bytes', async () => {
    const raft = createMockRaft(1);
    const installCallback = vi.fn().mockResolvedValue(undefined);

    await handler.handleChunk(makeChunk({ data: 'first', offset: 0, done: false }), raft as any, installCallback);
    // A retransmission of the chunk just stored (the leader timed out waiting).
    const res = await handler.handleChunk(
      makeChunk({ data: 'first', offset: 0, done: false }),
      raft as any,
      installCallback,
    );

    // offset 0 is also how a retry restarts, so this one is accepted as a fresh
    // assembly — with exactly one chunk in it, not two.
    expect(res.success).toBe(true);
    expect(handler.getAssemblyProgress()[0]!.bytesReceived).toBe('first'.length);
    expect(installCallback).not.toHaveBeenCalled();
  });

  it('AC 20.8b: a transfer that restarts at offset 0 replaces the partial assembly', async () => {
    const raft = createMockRaft(1);
    const installCallback = vi.fn().mockResolvedValue(undefined);

    await handler.handleChunk(makeChunk({ data: 'junk', offset: 0, done: false }), raft as any, installCallback);
    await handler.handleChunk(makeChunk({ data: 'junk', offset: 1, done: false }), raft as any, installCallback);
    // The leader gives up on that attempt and starts again.
    await handler.handleChunk(makeChunk({ data: 'AA', offset: 0, done: false }), raft as any, installCallback);
    const res = await handler.handleChunk(
      makeChunk({ data: 'BB', offset: 1, done: true }),
      raft as any,
      installCallback,
    );

    expect(res.success).toBe(true);
    expect(installCallback).toHaveBeenCalledTimes(1);
    // The installed buffer is the second attempt's bytes, not both attempts'.
    expect(installCallback.mock.calls[0]![0].toString()).toBe('AABB');
  });

  it('AC 20.8c: a first chunk that does not start at offset 0 is rejected', async () => {
    const raft = createMockRaft(1);
    const installCallback = vi.fn().mockResolvedValue(undefined);

    const res = await handler.handleChunk(
      makeChunk({ data: 'mid', offset: 3, done: true }),
      raft as any,
      installCallback,
    );

    expect(res.success).toBe(false);
    expect(res.bytesStored).toBe(0);
    expect(installCallback).not.toHaveBeenCalled();
    expect(handler.getAssemblyProgress()).toHaveLength(0);
  });

  //
  // AC 20.9: sendSnapshot streams via raft.step()
  //
  it('AC 20.9: sendSnapshot streams chunks via raft.step()', async () => {
    const filePath = path.join(SNAPSHOT_DIR, 'send-test.dat');
    const content = Buffer.alloc(5000, 'C');
    fs.writeFileSync(filePath, content);

    const raft = createMockRaft(1);

    const result = await handler.sendSnapshot(raft as any, '2', filePath, {
      lastIncludedIndex: 300,
      lastIncludedTerm: 3,
      nodeId: 1,
      shardId: 0,
      timestamp: Date.now(),
    });

    expect(result).toBe(true);
    // 5000 bytes / 8MB (default) = 1 chunk
    expect(raft.step).toHaveBeenCalledTimes(1);
  });

  //
  // AC 20.10: sendSnapshot returns false for missing file
  //
  it('AC 20.10: sendSnapshot returns false for missing file', async () => {
    const raft = createMockRaft(1);
    const missingPath = path.join(SNAPSHOT_DIR, 'missing-snapshot.dat');
    const result = await handler.sendSnapshot(raft as any, '2', missingPath, {
      lastIncludedIndex: 1,
      lastIncludedTerm: 1,
      nodeId: 1,
      shardId: 0,
      timestamp: 0,
    });
    expect(result).toBe(false);
    expect(raft.step).not.toHaveBeenCalled();
  });

  //
  // AC 20.11: getAssemblyProgress returns current state
  //
  it('AC 20.11: getAssemblyProgress returns current state', async () => {
    const raft = createMockRaft(1);
    await handler.handleChunk(makeChunk({ data: 'test', offset: 0 }), raft as any, vi.fn());

    const progress = handler.getAssemblyProgress();
    expect(progress.length).toBeGreaterThanOrEqual(1);
    if (progress.length > 0) {
      expect(progress[0]!.chunks).toBe(1);
      expect(progress[0]!.bytesReceived).toBeGreaterThan(0);
    }
  });

  //
  // AC 20.12: getSnapshotDir returns path
  //
  it('AC 20.12: getSnapshotDir returns config path', () => {
    expect(handler.getSnapshotDir()).toBe(SNAPSHOT_DIR);
  });

  //
  // AC 20.13: getChunkSize returns default
  //
  it('AC 20.13: getChunkSize returns default (8MB)', () => {
    expect(handler.getChunkSize()).toBe(8 * 1024 * 1024);
  });

  //
  // AC 20.14: setChunkSize updates size (min 4KB)
  //
  it('AC 20.14: setChunkSize updates size (min 4KB)', () => {
    handler.setChunkSize(8192);
    expect(handler.getChunkSize()).toBe(8192);

    // Below min 4KB -> clamped to 4096
    handler.setChunkSize(100);
    expect(handler.getChunkSize()).toBe(4096);
  });

  //
  // AC 20.15: reset clears assembly states
  //
  it('AC 20.15: reset clears all incoming assembly states', async () => {
    const raft = createMockRaft(1);
    await handler.handleChunk(makeChunk({ data: 'test', offset: 0 }), raft as any, vi.fn());

    expect(handler.getAssemblyProgress().length).toBeGreaterThan(0);
    handler.reset();
    expect(handler.getAssemblyProgress().length).toBe(0);
  });

  //
  // AC 20.16: createChunks fails for missing file
  //
  it('AC 20.16: createChunks throws for missing file', async () => {
    // A per-run missing path: absolute sentinels like /nonexistent can exist on
    // some hosts and turn "missing file" into "not a regular file".
    const missingPath = path.join(SNAPSHOT_DIR, 'missing-chunks-source.dat');
    await expect(async () => {
      for await (const _chunk of handler.createChunks(
        missingPath,
        {
          lastIncludedIndex: 1,
          lastIncludedTerm: 1,
          nodeId: 1,
          shardId: 0,
          timestamp: 0,
        },
        '1',
      )) {
        // never reached
      }
    }).rejects.toThrow(/not found/);
  });

  //
  // AC 20.17: Full snapshot cycles through handleChunk + createChunks
  //
  it('AC 20.17: Full snapshot cycle — create, transfer, assemble', async () => {
    // Phase 1: Create a snapshot file
    const snapContent = JSON.stringify({ key: 'value', counter: 42 });
    const filePath = path.join(SNAPSHOT_DIR, 'full-cycle.dat');
    fs.writeFileSync(filePath, snapContent);

    // Phase 2: Create chunks from file (sender side)
    const meta = { lastIncludedIndex: 500, lastIncludedTerm: 5, nodeId: 1, shardId: 0, timestamp: Date.now() };
    const chunks: InstallSnapshotRequest[] = [];
    for await (const chunk of handler.createChunks(filePath, meta, '1', 1024)) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBe(1); // small file fits in one chunk
    expect(chunks[0]!.done).toBe(true);

    // Phase 3: Receive and assemble on a new handler (receiver side)
    const receiverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-snapshots-receiver-'));
    const receiver = new InstallSnapshotHandler(receiverDir, 2);
    const raft = createMockRaft(5); // receiver term = 5, leader term = 5
    const installCallback = vi.fn().mockResolvedValue(undefined);

    const res = await receiver.handleChunk(chunks[0]!, raft as any, installCallback);
    expect(res.success).toBe(true);
    expect(installCallback).toHaveBeenCalledTimes(1);

    // Cleanup
    receiver.reset();
    if (fs.existsSync(receiverDir)) {
      fs.rmSync(receiverDir, { recursive: true, force: true });
    }
  });

  //
  // AC 20.19: sendSnapshot continues when a chunk send throws
  //
  it('AC 20.19: sendSnapshot continues after a chunk send failure', async () => {
    const filePath = path.join(SNAPSHOT_DIR, 'send-fail.dat');
    fs.writeFileSync(filePath, Buffer.alloc(5000, 'D'));

    const raft = createMockRaft(1);
    raft.step.mockImplementation(() => {
      throw new Error('transport-down');
    });

    const result = await handler.sendSnapshot(raft as any, '2', filePath, {
      lastIncludedIndex: 300,
      lastIncludedTerm: 3,
      nodeId: 1,
      shardId: 0,
      timestamp: Date.now(),
    });

    // Chunk send failed → failCount > 0 → returns false, but does not throw.
    expect(result).toBe(false);
    expect(raft.step).toHaveBeenCalled();
  });

  //
  // AC 20.20: sendSnapshot swallows an outer failure (e.g. createChunks throw)
  //
  it('AC 20.20: sendSnapshot returns false when chunk creation throws', async () => {
    const raft = createMockRaft(1);
    // A directory path makes fs.openSync/readSync throw inside createChunks.
    const dirPath = path.join(SNAPSHOT_DIR, 'a-dir');
    fs.mkdirSync(dirPath, { recursive: true });

    const result = await handler.sendSnapshot(raft as any, '2', dirPath, {
      lastIncludedIndex: 1,
      lastIncludedTerm: 1,
      nodeId: 1,
      shardId: 0,
      timestamp: Date.now(),
    });

    expect(result).toBe(false);
  });

  //
  // AC 20.21: cleanStaleStates removes timed-out assembly states
  //
  it('AC 20.21: cleanStaleStates removes a timed-out assembly', async () => {
    // Use a handler with a very short assembly timeout.
    const shortHandler = new InstallSnapshotHandler(SNAPSHOT_DIR, NODE_ID, {
      assemblyTimeoutMs: 1,
    });
    const raft = createMockRaft(1);

    await shortHandler.handleChunk(makeChunk({ data: 'stale', offset: 0, done: false }), raft as any, vi.fn());
    expect(shortHandler.getAssemblyProgress().length).toBe(1);

    // Advance past the timeout, then trigger cleanStaleStates via a new chunk.
    await new Promise((r) => setTimeout(r, 5));
    await shortHandler.handleChunk(
      makeChunk({ data: 'new', offset: 0, done: false, leaderId: 2, lastIncludedIndex: 200 }),
      raft as any,
      vi.fn(),
    );

    // The stale entry should have been pruned.
    const progress = shortHandler.getAssemblyProgress();
    expect(progress.some((p) => p.key.includes('stale'))).toBe(false);

    shortHandler.reset();
  });

  //
  // AC 20.22: createChunks with checksum disabled omits the checksum field
  //
  it('AC 20.22: createChunks omits checksum when disabled', async () => {
    const noChecksum = new InstallSnapshotHandler(SNAPSHOT_DIR, NODE_ID, {
      enableChecksum: false,
    });
    const filePath = path.join(SNAPSHOT_DIR, 'no-checksum.dat');
    fs.writeFileSync(filePath, Buffer.alloc(100, 'E'));

    const chunks: any[] = [];
    for await (const chunk of noChecksum.createChunks(
      filePath,
      { lastIncludedIndex: 50, lastIncludedTerm: 1, nodeId: 1, shardId: 0, timestamp: Date.now() },
      '1',
      4096,
    )) {
      chunks.push(chunk);
    }

    expect(chunks.length).toBe(1);
    expect(chunks[0]._checksum).toBe('');
    noChecksum.reset();
  });

  //
  // AC 20.23: sendSnapshot with checksum disabled sends chunks without checksum
  //
  it('AC 20.23: sendSnapshot omits checksum field when disabled', async () => {
    const noChecksum = new InstallSnapshotHandler(SNAPSHOT_DIR, NODE_ID, {
      enableChecksum: false,
    });
    const filePath = path.join(SNAPSHOT_DIR, 'send-no-checksum.dat');
    fs.writeFileSync(filePath, Buffer.alloc(200, 'F'));

    const raft = createMockRaft(1);
    const result = await noChecksum.sendSnapshot(raft as any, '2', filePath, {
      lastIncludedIndex: 100,
      lastIncludedTerm: 1,
      nodeId: 1,
      shardId: 0,
      timestamp: Date.now(),
    });

    expect(result).toBe(true);
    // The step() payload must not carry a checksum field.
    const stepArg = raft.step.mock.calls[0][0];
    expect(stepArg.checksum).toBeUndefined();
    noChecksum.reset();
  });

  //
  // AC 20.24: createChunks reads a full chunk when file is an exact multiple
  //
  it('AC 20.24: createChunks reads a full chunk without subarray truncation', async () => {
    const filePath = path.join(SNAPSHOT_DIR, 'exact-multiple.dat');
    const data = Buffer.alloc(8192, 'G'); // exactly 2 × 4096
    fs.writeFileSync(filePath, data);

    const chunks: InstallSnapshotRequest[] = [];
    for await (const chunk of handler.createChunks(
      filePath,
      { lastIncludedIndex: 50, lastIncludedTerm: 1, nodeId: 1, shardId: 0, timestamp: Date.now() },
      '1',
      4096,
    )) {
      chunks.push(chunk);
    }

    // Both chunks are exactly 4096 bytes (full reads, no truncation).
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.data.length).toBe(4096);
    expect(chunks[1]!.data.length).toBe(4096);
  });
});
