import { describe, it, expect } from 'vitest';
import {
  ControlPlaneRouter,
  type ControlEndpoint,
  type ICommitLog,
  type IEndpointExecutor,
  type DispatchResult,
} from '../ControlPlane.js';

/** A real, Map-backed commit log: one commit point, monotonically increasing index. */
class InMemoryCommitLog implements ICommitLog {
  readonly entries: Array<{ opId: string; endpoint: string }> = [];
  commit(opId: string, endpoint: string): number {
    this.entries.push({ opId, endpoint });
    return this.entries.length;
  }
}

/** A real executor that records calls, keyed by endpoint name. */
class RecordingExecutor implements IEndpointExecutor {
  readonly calls: string[] = [];
  execute(endpoint: string, opId: string): void {
    this.calls.push(`${endpoint}:${opId}`);
  }
}

function endpoint(name: string, overrides: Partial<ControlEndpoint> = {}): ControlEndpoint {
  return { name, ...overrides };
}

describe('ControlPlaneRouter — named endpoint surface over one commit point', () => {
  it('refuses to register a duplicate endpoint name', () => {
    const router = new ControlPlaneRouter(new InMemoryCommitLog(), new RecordingExecutor());
    expect(router.register(endpoint('create_user'))).toBe(true);
    expect(router.register(endpoint('create_user'))).toBe(false);
    expect(router.list()).toEqual(['create_user']);
  });

  it('rejects an empty endpoint name by name', () => {
    const router = new ControlPlaneRouter(new InMemoryCommitLog(), new RecordingExecutor());
    expect(() => router.register(endpoint(''))).toThrow('invalid endpoint name');
  });

  it('dispatches a registered endpoint through exactly one commit point then executes', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    router.register(endpoint('create_user'));
    const result: DispatchResult = router.dispatch('create_user', 'op-1', {});
    expect(result.state).toBe('committed');
    expect(log.entries).toEqual([{ opId: 'op-1', endpoint: 'create_user' }]);
    expect(exec.calls).toEqual(['create_user:op-1']);
    expect(result.commitIndex).toBe(1);
  });

  it('collapses duplicate opId deliveries to one commit and one execution', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    router.register(endpoint('delete_role'));
    const a = router.dispatch('delete_role', 'op-1', {});
    const b = router.dispatch('delete_role', 'op-1', {});
    expect(a.state).toBe('committed');
    expect(b.state).toBe('duplicate');
    expect(log.entries).toHaveLength(1);
    expect(exec.calls).toHaveLength(1);
    expect(b.commitIndex).toBe(a.commitIndex);
  });

  it('names a reused opId with a different endpoint as a conflict without new effects', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    router.register(endpoint('a'));
    router.register(endpoint('b'));
    router.dispatch('a', 'op-1', {});
    const conflict = router.dispatch('b', 'op-1', {});
    expect(conflict.state).toBe('rejected');
    expect(conflict.reason).toBe('E_OP_ID_CONFLICT');
    expect(log.entries).toHaveLength(1);
    expect(exec.calls).toEqual(['a:op-1']);
  });

  it('rejects an unknown endpoint by name with no commit and no execution', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    const result = router.dispatch('missing', 'op-1', {});
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('E_UNKNOWN_ENDPOINT');
    expect(log.entries).toHaveLength(0);
    expect(exec.calls).toHaveLength(0);
  });

  it('fails closed with a named capability gap when no commit log is registered', () => {
    const router = new ControlPlaneRouter(undefined, new RecordingExecutor());
    router.register(endpoint('a'));
    const result = router.dispatch('a', 'op-1', {});
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('E_CAPABILITY_GAP');
  });

  it('fails closed with a named capability gap when no executor is registered', () => {
    const router = new ControlPlaneRouter(new InMemoryCommitLog(), undefined);
    router.register(endpoint('a'));
    const result = router.dispatch('a', 'op-1', {});
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('E_CAPABILITY_GAP');
  });

  it('does not commit or execute when the endpoint is disabled', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    router.register(endpoint('a', { enabled: false }));
    const result = router.dispatch('a', 'op-1', {});
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('E_ENDPOINT_DISABLED');
    expect(log.entries).toHaveLength(0);
    expect(exec.calls).toHaveLength(0);
  });

  it('rejects a lexically impure payload before committing', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    router.register(endpoint('a'));
    const result = router.dispatch('a', 'op-1', { nested: { sql: 'DROP TABLE x' } });
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('E_PLAN_NOT_OPAQUE');
    expect(log.entries).toHaveLength(0);
    expect(exec.calls).toHaveLength(0);
  });

  it('rejects a forbidden key nested inside an array payload', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    router.register(endpoint('a'));
    const result = router.dispatch('a', 'op-1', { batch: [{ ok: 1 }, { connectionString: 'x' }] });
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('E_PLAN_NOT_OPAQUE');
    expect(log.entries).toHaveLength(0);
    expect(exec.calls).toHaveLength(0);
  });

  it('accepts an array payload with no forbidden key', () => {
    const log = new InMemoryCommitLog();
    const exec = new RecordingExecutor();
    const router = new ControlPlaneRouter(log, exec);
    router.register(endpoint('a'));
    const result = router.dispatch('a', 'op-1', { batch: [{ ok: 1 }, { ok: 2 }] });
    expect(result.state).toBe('committed');
    expect(log.entries).toHaveLength(1);
  });

  it('lists registered endpoints in stable insertion order', () => {
    const router = new ControlPlaneRouter(new InMemoryCommitLog(), new RecordingExecutor());
    router.register(endpoint('z'));
    router.register(endpoint('a'));
    router.register(endpoint('m'));
    expect(router.list()).toEqual(['z', 'a', 'm']);
  });

  it('returns a snapshot of commits that cannot corrupt internal state', () => {
    const log = new InMemoryCommitLog();
    const router = new ControlPlaneRouter(log, new RecordingExecutor());
    router.register(endpoint('a'));
    router.dispatch('a', 'op-1', {});
    const snap = router.commitLog();
    (snap as Array<{ opId: string }>).push({ opId: 'forged' });
    expect(router.commitLog()).toHaveLength(1);
  });

  it('rejects an empty opId by name', () => {
    const router = new ControlPlaneRouter(new InMemoryCommitLog(), new RecordingExecutor());
    router.register(endpoint('a'));
    const result = router.dispatch('a', '', {});
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('E_INVALID_OP_ID');
  });

  it('supports the full 24-endpoint control surface without collisions', () => {
    const router = new ControlPlaneRouter(new InMemoryCommitLog(), new RecordingExecutor());
    for (let i = 0; i < 24; i++) {
      expect(router.register(endpoint(`endpoint-${i}`))).toBe(true);
    }
    expect(router.list()).toHaveLength(24);
    expect(new Set(router.list()).size).toBe(24);
  });
});
