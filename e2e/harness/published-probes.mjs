/**
 * The three published features whose behaviour only a consumer process can see.
 *
 * This file is a *child programme*, in the same category as `raft-node.mjs`: it is
 * loaded by a plain `node` process the test runner has not transformed, and it is
 * verified by what that process reports rather than by V8 coverage. The rule is not
 * an exemption for convenience — it is the reason these probes exist. A `require`
 * inside an ESM artefact, a trace id lost across an async boundary and a
 * subscription pump that delivered to no sink all passed the compiler *and* the
 * whole test suite, because the test transform supplies a `require` that a consumer
 * does not have. Instrumenting the code that catches that would put it back inside
 * the runtime it is testing.
 *
 * The bodies are assertions, not a smoke test: each one builds the feature from the
 * published module and checks the value it produces. `published-artefact.ts` runs
 * them and reports the answer.
 */

export const PROBES = [
  {
    name: 'cluster: a Merkle root hashes its leaves, and a trace id survives an async boundary',
    specifier: '@agentix-e/db-cluster',
    expect: ['MerkleTree', 'traceContext'],
    behaviour: async ({ loaded, assert }) => {
      const tree = new loaded.MerkleTree();
      tree.build([
        { key: 'a', hash: 'h1' },
        { key: 'b', hash: 'h2' },
      ]);
      assert.equal(tree.size, 2, 'MerkleTree.build() must not double the leaf set');
      // The digest is a constant computed independently with node:crypto: a tree
      // compared with itself agrees with itself whatever it computes.
      assert.equal(
        tree.computeRoot(),
        'b6de7e0c3068589921fcafd415b705feb8e82bd72ce9d92413ef55e659259894',
        'MerkleTree.computeRoot() must hash the leaves, which a CommonJS require cannot do here',
      );

      const seen = await loaded.traceContext.runWithAsync('trace-probe', async () => {
        await new Promise((done) => setTimeout(done, 1));
        return loaded.traceContext.getTraceId();
      });
      assert.equal(seen, 'trace-probe', 'trace ids must survive an async boundary in the published artefact');
      assert.equal(loaded.traceContext.getTraceId(), undefined, 'trace ids must not leak outside runWithAsync');
    },
  },
  {
    name: 'federation: a change appended to the engine reaches the subscription sink exactly once',
    specifier: '@agentix-e/db-federation',
    expect: ['CDCEngine', 'CDCPublicationRegistry', 'CDCSubscriptionPump', 'CDCSinkResolver', 'InMemoryCDCSink'],
    behaviour: async ({ loaded, assert }) => {
      const engine = new loaded.CDCEngine({ nodeId: 'probe' });
      const registry = new loaded.CDCPublicationRegistry({ nodeId: 'probe', engine });
      await registry.createPublication('probe-pub', ['orders']);
      await registry.createSubscription('probe-sub', 'probe-pub', 'memory://probe');

      const sink = new loaded.InMemoryCDCSink('probe');
      const pump = new loaded.CDCSubscriptionPump({
        engine,
        registry,
        resolveSink: () => new loaded.CDCSinkResolver(sink, { healthCheckIntervalMs: 0 }),
      });
      await pump.start();

      const change = engine.appendChange({
        tableName: 'orders',
        operation: 'insert',
        oldValues: null,
        newValues: { id: 1 },
      });

      // Poll on the pump's own count: the sink receives the event inside `emit()`, a
      // moment before the pump records the delivery, so a poll on the sink would read
      // the pair half-finished.
      for (let i = 0; i < 40 && pump.getStatus().delivered === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      assert.equal(
        sink.getEvents().length,
        1,
        'a change appended to the engine must reach the subscription sink exactly once',
      );
      assert.equal(
        sink.getEvents()[0].id,
        change.lsn + ':' + change.txId,
        'the delivered event must carry the LSN the engine assigned',
      );
      assert.equal(pump.getStatus().delivered, 1, 'the pump must count the delivery');

      await pump.stop();
    },
  },
  {
    name: 'federation/testing: the failure injector injects, counts, and leaves the wrapped sink empty',
    specifier: '@agentix-e/db-federation/testing',
    expect: ['CDCFailureInjector'],
    behaviour: async ({ loaded, assert }) => {
      // A sink written inline rather than imported: the claim is that the injector
      // wraps *any* ICDCSink, and a probe that used the package's own reference sink
      // would pass even if it only worked with that one.
      const events = [];
      const sink = {
        name: 'probe-sink',
        connect: async () => undefined,
        disconnect: async () => undefined,
        emit: async (batch) => {
          events.push(...batch);
        },
      };
      const injector = new loaded.CDCFailureInjector(sink, [
        { type: 'connection_drop', failEveryN: 1, maxFailures: 1, on: 'emit' },
      ]);
      await injector.connect();

      let refused = false;
      try {
        await injector.emit([{ id: 'e1', type: 'insert', table: 't', key: 'k1', data: {}, timestamp: 1n }]);
      } catch {
        refused = true;
      }

      assert.equal(refused, true, 'the configured drop must refuse the write');
      assert.equal(injector.injectedBy('connection_drop'), 1, 'the drop is counted');
      assert.equal(events.length, 0, 'nothing reached the wrapped sink');
      assert.equal(injector.connected, false, 'the injector is disconnected afterwards');

      // The other half of the instrument: with no fault configured the batch reaches
      // the wrapped sink, and closing the injector closes the sink it wraps.
      const healthy = new loaded.CDCFailureInjector(sink, []);
      await healthy.connect();
      await healthy.emit([{ id: 'e2', type: 'insert', table: 't', key: 'k2', data: {}, timestamp: 2n }]);
      assert.equal(events.length, 1, 'a batch without a configured fault reaches the wrapped sink');
      assert.equal(events[0].id, 'e2', 'the delivered event is the one that was emitted');
      await healthy.disconnect();
    },
  },
  {
    name: 'node/core: a provider registers under a token and the registry drives its lifecycle once',
    specifier: '@agentix-e/db-node/core',
    expect: ['ProviderRegistry', 'token'],
    behaviour: async ({ loaded, assert }) => {
      const events = [];
      const registry = new loaded.ProviderRegistry();
      const iface = loaded.token('probe.lifecycle');
      const provider = {
        providerId: 'probe.lifecycle',
        phase: 'created',
        start: async () => {
          events.push('start');
        },
        stop: async () => {
          events.push('stop');
        },
        getHealth: () => null,
      };

      registry.register(iface, provider);
      assert.equal(registry.has(iface), true, 'a registered token must be visible to has()');
      assert.equal(registry.get(iface), provider, 'get() must return the registered provider');
      assert.equal(provider.getHealth(), null, 'a healthy provider reports no health problem');
      await registry.start();
      // Starting an already-started registry is a no-op: a provider that opened a
      // connection twice would double-count every metric and re-register every listener.
      await registry.start();
      await registry.stop();
      assert.deepEqual(events, ['start', 'stop'], 'start/stop must run once each');
      registry.unregister(iface);
      assert.equal(registry.has(iface), false, 'unregister must remove the token');
    },
  },
  {
    name: 'node/health: readiness reports a failing component and recovers when it is unregistered',
    specifier: '@agentix-e/db-node/health',
    expect: ['HealthOrchestrator'],
    behaviour: async ({ loaded, assert }) => {
      const orchestrator = new loaded.HealthOrchestrator();
      let ready = true;
      const probe = {
        probeId: 'probe.storage',
        componentName: 'storage',
        liveness: () => ({ ok: true }),
        readiness: () => (ready ? { ok: true } : { ok: false, message: 'peer quorum lost' }),
        startup: () => ({ ok: true }),
      };
      orchestrator.registerComponent(probe);
      assert.deepEqual(await probe.startup(), { ok: true }, 'startup reports ready');
      assert.deepEqual(await orchestrator.readiness(), { ok: true, errors: [] });

      ready = false;
      const failed = await orchestrator.readiness();
      assert.equal(failed.ok, false, 'a failing readiness probe must make the aggregate fail');
      assert.ok(
        failed.errors.some((line) => line.includes('probe.storage') && line.includes('peer quorum lost')),
        'the aggregate must name the component and its reason',
      );

      orchestrator.unregisterComponent('probe.storage');
      assert.deepEqual(await orchestrator.readiness(), { ok: true, errors: [] });
    },
  },
  {
    name: 'node/metrics: labels separate tenant counters and a snapshot exposes every series',
    specifier: '@agentix-e/db-node/metrics',
    expect: ['MetricsRegistry'],
    behaviour: ({ loaded, assert }) => {
      const registry = new loaded.MetricsRegistry();
      const writes = registry.counter('writes_total', { tenant: 'acme' });
      const other = registry.counter('writes_total', { tenant: 'globex' });
      writes.inc();
      writes.incBy(3);
      other.incBy(7);
      assert.equal(writes.get(), 4, 'a tenant counter must sum its own increments');
      assert.equal(other.get(), 7, 'labels must isolate tenants from each other');

      const snapshot = registry.snapshot();
      assert.ok(
        JSON.stringify(snapshot).includes('writes_total') && JSON.stringify(snapshot).includes('acme'),
        'a snapshot must carry the metric name and its tenant label',
      );
    },
  },
  {
    name: 'node/audit: an in-memory trail chains entries and verifies them',
    specifier: '@agentix-e/db-node/audit',
    expect: ['InMemoryAuditStore'],
    behaviour: async ({ loaded, assert }) => {
      const store = new loaded.InMemoryAuditStore('probe-writer');
      await store.write({ operation: 'put', actor: 'tenant:acme', resource: 'row/1', result: 'success' });
      await store.write({ operation: 'delete', actor: 'tenant:acme', resource: 'row/1', result: 'denied' });
      assert.equal(await store.count(), 2, 'both writes must be retained');
      const verified = await store.verify();
      assert.equal(verified.ok, true, 'a freshly written trail must verify');
      assert.equal(verified.entries, 2, 'verification must count both entries');
    },
  },
  {
    name: 'cluster/testing: the published conformance kit runs its full suite against the published engine',
    specifier: '@agentix-e/db-cluster/testing',
    expect: ['runEngineConformance'],
    behaviour: async ({ loaded, assert }) => {
      const cluster = await import('@agentix-e/db-cluster');
      const encode = (body) => Buffer.from(JSON.stringify(body), 'utf8');
      const codec = {
        put: (key, value) => encode({ op: 'put', key, value }),
        del: (key) => encode({ op: 'del', key }),
        get: (key) => encode({ op: 'get', key }),
        keys: () => encode({ op: 'keys' }),
        decodeGet: (response) => JSON.parse(response.toString('utf8')).value ?? null,
        decodeKeys: (response) => JSON.parse(response.toString('utf8')).keys,
      };
      const cases = [];
      let describes = 0;
      loaded.runEngineConformance({
        label: 'published-memory',
        create: () => new cluster.MemoryStorageEngine(),
        codec,
        framework: {
          describe(_name, fn) {
            describes += 1;
            fn();
          },
          it(name, fn) {
            cases.push({ name, fn });
          },
        },
      });
      assert.equal(describes, 1, 'the kit must register one describe block');
      assert.equal(cases.length, 24, 'the published kit must register its 24 contract cases');
      for (const entry of cases) await entry.fn();
    },
  },
];

/**
 * The probes that must *fail*, and the reason they are programmes too.
 *
 * A runner that has never reported a failure is a runner whose green is
 * indistinguishable from a runner that did not run. These three are the shapes a
 * probe can break in — an assertion that does not hold, an exit with no output, and
 * a symbol the published module does not export — and each is run through the same
 * child process as the real ones, so the failure path is measured rather than
 * assumed.
 */
export const CONTROLS = [
  {
    name: 'a probe whose assertion does not hold',
    specifier: '@agentix-e/db-cluster',
    expect: ['RaftAdapter'],
    behaviour: ({ assert }) => {
      assert.equal(1, 2, 'the artefact must export one');
    },
  },
  {
    name: 'a probe that exits without a word',
    specifier: '@agentix-e/db-cluster',
    expect: ['RaftAdapter'],
    behaviour: () => {
      process.exit(1);
    },
  },
  {
    name: 'a probe naming a symbol the artefact does not publish',
    specifier: '@agentix-e/db-cluster',
    expect: ['RaftAdapter', 'NotARealExport'],
  },
];
