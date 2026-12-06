# Examples

## HTTP Health Check Endpoint (Express/Koa)

```typescript
import { HealthOrchestrator } from '@agentix-e/db-node/health';
import express from 'express';

const health = new HealthOrchestrator();
const app = express();

// Register probes for each subsystem
health.registerFunctional('database', 'SQLite Engine', {
  liveness: () => ({ ok: true }),
  // Probes may be synchronous or return a promise. An async probe is awaited
  // under a deadline (the readiness budget), so a dependency that stalls turns
  // into a named failure instead of a `/readyz` request that never answers. A
  // probe that needs I/O can therefore do a fresh check here; the verdict is
  // awaited before the endpoint responds.
  readiness: async () => {
    const last = await db.ping(); // { at: number; error: string | null }
    return last.error === null
      ? { ok: true, details: { ageMs: Date.now() - last.at } }
      : { ok: false, message: last.error };
  },
});

health.registerFunctional('cache', 'In-Memory Cache', {
  liveness: () => ({ ok: true }),
  readiness: () => {
    const hitRate = cache.getHitRate();
    return { ok: hitRate > 0.1, message: `Hit rate: ${hitRate}` };
  },
});

// K8s-compatible endpoints — every verdict is awaited before it is answered
app.get('/healthz', async (req, res) => {
  const result = await health.liveness();
  res.status(result.ok ? 200 : 503).json(result);
});

app.get('/readyz', async (req, res) => {
  const result = await health.readiness();
  res.status(result.ok ? 200 : 503).json(result);
});

app.get('/health', async (req, res) => {
  res.json(await health.getHealthStatus());
});
```

## Class-Based Probe

```typescript
import { IHealthProbe } from '@agentix-e/db-node/health';
import { ProbeResult } from '@agentix-e/db-node/core/types';

class StorageEngineProbe implements IHealthProbe {
  readonly probeId = 'storage-engine';
  readonly componentName = 'Storage Engine';

  private healthy = true;
  private errors: string[] = [];

  liveness(): ProbeResult {
    return { ok: this.healthy };
  }

  readiness(): ProbeResult {
    if (!this.healthy) {
      return { ok: false, message: 'Storage engine is down' };
    }
    if (this.errors.length > 5) {
      return { ok: true, message: 'Degraded', details: { errorCount: this.errors.length } };
    }
    return { ok: true };
  }

  startup(): ProbeResult {
    return { ok: true };
  }

  // Called by the storage engine on error
  reportError(err: Error): void {
    this.errors.push(err.message);
    if (this.errors.length > 10) {
      this.healthy = false;
    }
  }
}

// Usage
const probe = new StorageEngineProbe();
health.registerComponent(probe, { critical: true });
```

## Console Summary

```typescript
// Quick status for CLI / logs
console.log(health.getSummary());
// Example output:
// "Status: degraded | Uptime: 3600s | Components: 3/4 healthy | Failing: 1 component(s) | Last error: [cache] Connection timeout"
```
