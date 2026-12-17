/**
 * Tests for the Helm chart gate.
 *
 * The gate runs helm in CI; these cases run its judgement without helm. A fixture
 * render carries every field the contract requires, then each case removes or
 * corrupts one field and asserts the gate names it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { auditRendered, main, run, runHelm } from "./check-helm.mjs";

function fixture(options = {}) {
  const {
    replicas = 3,
    secretMode = "generated",
    existingSecret = "prod-tls",
    generation = 1,
    serviceMonitor = false,
  } = options;
  const peers = Array.from(
    { length: replicas },
    (_, i) =>
      `"check-db-stack-${i}.check-db-stack-headless.default.svc.cluster.local:7001"`,
  ).join(",");
  const secretKeys =
    secretMode === "generated"
      ? [
          '  ca.crt: "Y2E="',
          '  ca.key: "a2V5"',
          ...Array.from(
            { length: replicas },
            (_, i) => `  node-${i + 1}.crt: "Y3J0"`,
          ),
          ...Array.from(
            { length: replicas },
            (_, i) => `  node-${i + 1}.key: "a2V5"`,
          ),
        ].join("\n")
      : "";
  const secretBlock =
    secretMode === "generated"
      ? `kind: Secret
metadata:
  annotations:
    "db-stack/tls-generation": "${generation}"
type: Opaque
data:
${secretKeys}
`
      : `secret:
  secretName: ${existingSecret}
`;
  const monitor = serviceMonitor
    ? `kind: ServiceMonitor
path: /metrics
`
    : "";
  const checksum = generation.toString(16).padStart(64, "0");

  return `kind: StatefulSet
spec:
  replicas: ${replicas}
  podManagementPolicy: OrderedReady
  updateStrategy:
    type: RollingUpdate
  template:
    metadata:
      annotations:
        checksum/tls: "${checksum}"
    spec:
      securityContext:
        runAsNonRoot: true
      topologySpreadConstraints:
        - topologyKey: topology.kubernetes.io/zone
      containers:
        - image: "ghcr.io/agentix-e/db-stack-node:2.1.0"
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
          livenessProbe:
            httpGet:
              path: /health/live
          readinessProbe:
            httpGet:
              path: /health/ready
          volumeMounts:
            - name: tls
              readOnly: true
      volumes:
        - name: tls
          ${secretBlock.trim()}
kind: PodDisruptionBudget
spec:
  maxUnavailable: 1
kind: Service
spec:
  clusterIP: None
  publishNotReadyAddresses: true
kind: NetworkPolicy
spec:
  policyTypes:
    - Ingress
    - Egress
  ports:
    - port: 7001
kind: ConfigMap
data:
  node.json: |
    {
      "peers": [${peers}]
    }
${monitor}`;
}

const defaultOptions = {
  replicas: 3,
  secretMode: "generated",
  generation: 1,
  serviceMonitor: false,
};

test("a complete render passes every rule", () => {
  assert.deepEqual(auditRendered(fixture(), defaultOptions), []);
});

test("each missing invariant is named", () => {
  const cases = [
    ["kind: StatefulSet", "StatefulSet"],
    ["podManagementPolicy: OrderedReady", "OrderedReady"],
    ["topology.kubernetes.io/zone", "zones"],
    ["kind: PodDisruptionBudget", "PodDisruptionBudget"],
    ["maxUnavailable: 1", "quorum"],
    ["clusterIP: None", "headless"],
    ["publishNotReadyAddresses: true", "publish peers"],
    ["kind: NetworkPolicy", "NetworkPolicy"],
    ["port: 7001", "port 7001"],
    ["runAsNonRoot: true", "non-root"],
    ["allowPrivilegeEscalation: false", "privilege"],
    ["readOnlyRootFilesystem: true", "read-only"],
    ["path: /health/live", "liveness"],
    ["path: /health/ready", "readiness"],
    ["checksum/tls:", "checksum/tls"],
    ["readOnly: true", "read-only"],
  ];
  for (const [needle, expected] of cases) {
    const broken = fixture().replace(needle, "");
    const failures = auditRendered(broken, defaultOptions);
    assert.ok(
      failures.some((failure) => failure.includes(expected)),
      `removing ${needle} should fail with ${expected}, got: ${failures.join("; ")}`,
    );
  }
});

test("a latest tag or an unpinned image is refused", () => {
  const latest = fixture().replace(
    "ghcr.io/agentix-e/db-stack-node:2.1.0",
    "db-stack-node:latest",
  );
  assert.ok(
    auditRendered(latest, defaultOptions).some((failure) =>
      failure.includes("non-latest"),
    ),
  );

  const untagged = fixture().replace(
    "ghcr.io/agentix-e/db-stack-node:2.1.0",
    "db-stack-node",
  );
  assert.ok(
    auditRendered(untagged, defaultOptions).some((failure) =>
      failure.includes("non-latest"),
    ),
  );

  const digest = fixture().replace(
    "ghcr.io/agentix-e/db-stack-node:2.1.0",
    "ghcr.io/agentix-e/db-stack-node@sha256:abcdef",
  );
  assert.deepEqual(auditRendered(digest, defaultOptions), []);
});

test("peer count and every ordinal are checked", () => {
  const fewer = fixture().replace(/,?"check-db-stack-2[^"]*"/, "");
  assert.ok(
    auditRendered(fewer, defaultOptions).some((failure) =>
      failure.includes("peer addresses"),
    ),
  );

  const noConfig = fixture().replace(/"peers": \[[^\n]*\]/, '"peers": null');
  assert.ok(
    auditRendered(noConfig, defaultOptions).some((failure) =>
      failure.includes("peers array"),
    ),
  );

  const malformed = fixture().replace(/"peers": \[[^\n]*\]/, '"peers": [oops]');
  assert.ok(
    auditRendered(malformed, defaultOptions).some((failure) =>
      failure.includes("peers array"),
    ),
  );
});

test("generated secret checks keys, type and generation", () => {
  const missingCa = fixture().replace('  ca.crt: "Y2E="\n', "");
  assert.ok(
    auditRendered(missingCa, defaultOptions).some((failure) =>
      failure.includes("ca.crt"),
    ),
  );

  const missingNode = fixture().replace('  node-3.key: "a2V5"\n', "");
  assert.ok(
    auditRendered(missingNode, defaultOptions).some((failure) =>
      failure.includes("node-3.key"),
    ),
  );

  const wrongGeneration = fixture().replace(
    '"db-stack/tls-generation": "1"',
    '"db-stack/tls-generation": "9"',
  );
  assert.ok(
    auditRendered(wrongGeneration, defaultOptions).some((failure) =>
      failure.includes("generation"),
    ),
  );

  const tlsType = fixture().replace("type: Opaque", "type: kubernetes.io/tls");
  assert.ok(
    auditRendered(tlsType, defaultOptions).some((failure) =>
      failure.includes("Opaque"),
    ),
  );
});

test("existing secret mode forbids a generated Secret and mounts the named one", () => {
  const existing = fixture({
    secretMode: "existing",
    existingSecret: "prod-tls",
  });
  assert.deepEqual(
    auditRendered(existing, {
      replicas: 3,
      secretMode: "existing",
      existingSecret: "prod-tls",
      generation: 1,
      serviceMonitor: false,
    }),
    [],
  );

  const withSecret = `${existing}\nkind: Secret\n`;
  assert.ok(
    auditRendered(withSecret, {
      replicas: 3,
      secretMode: "existing",
      existingSecret: "prod-tls",
    }).some((failure) => failure.includes("must not render")),
  );

  const wrongSecret = existing.replace(
    "secretName: prod-tls",
    "secretName: other",
  );
  assert.ok(
    auditRendered(wrongSecret, {
      replicas: 3,
      secretMode: "existing",
      existingSecret: "prod-tls",
    }).some((failure) => failure.includes("prod-tls")),
  );
});

test("ServiceMonitor renders only when enabled", () => {
  const enabled = fixture({ serviceMonitor: true });
  assert.deepEqual(
    auditRendered(enabled, { ...defaultOptions, serviceMonitor: true }),
    [],
  );
  const unwanted = fixture({ serviceMonitor: true });
  assert.ok(
    auditRendered(unwanted, defaultOptions).some((failure) =>
      failure.includes("stay disabled"),
    ),
  );
  const missing = fixture();
  assert.ok(
    auditRendered(missing, { ...defaultOptions, serviceMonitor: true }).some(
      (failure) => failure.includes("ServiceMonitor"),
    ),
  );
});

test("checksum/tls must be a hex digest", () => {
  const broken = fixture().replace(
    /checksum\/tls: "[0-9a-f]+"/,
    'checksum/tls: "not-hex"',
  );
  assert.ok(
    auditRendered(broken, defaultOptions).some((failure) =>
      failure.includes("checksum/tls"),
    ),
  );
});

function fakeExecute(options = {}) {
  return (args) => {
    if (options.lintFailure && args[0] === "lint") {
      return { status: 1, stdout: "", stderr: "lint exploded" };
    }
    if (options.algorithmFailure && args.includes("replicaCount=2")) {
      return { status: 0, stdout: fixture({ replicas: 2 }), stderr: "" };
    }
    if (args.includes("replicaCount=2")) {
      return { status: 1, stdout: "", stderr: "replicaCount minimum 3" };
    }
    if (options.templateFailure) {
      return { status: 1, stdout: "", stderr: "template exploded" };
    }
    if (args.includes("replicaCount=5")) {
      return { status: 0, stdout: fixture({ replicas: 5 }), stderr: "" };
    }
    if (args.includes("tls.generation=2")) {
      return { status: 0, stdout: fixture({ generation: 2 }), stderr: "" };
    }
    if (args.includes("tls.existingSecret=prod-tls")) {
      return {
        status: 0,
        stdout: fixture({ secretMode: "existing", existingSecret: "prod-tls" }),
        stderr: "",
      };
    }
    if (args.includes("serviceMonitor.enabled=true")) {
      return {
        status: 0,
        stdout: fixture({ serviceMonitor: true }),
        stderr: "",
      };
    }
    return { status: 0, stdout: fixture(), stderr: "" };
  };
}

test("run renders every scenario and the refusal case", () => {
  const result = run(undefined, { execute: fakeExecute() });
  assert.deepEqual(result.failures, []);
  assert.equal(Object.keys(result.renders).length, 5);
});

test("run reports lint failures", () => {
  const result = run(undefined, {
    execute: fakeExecute({ lintFailure: true }),
  });
  assert.ok(
    result.failures.some((failure) => failure.includes("helm lint failed")),
  );
});

test("run reports template failures and missing renders", () => {
  const result = run(undefined, {
    execute: fakeExecute({ templateFailure: true }),
  });
  assert.ok(
    result.failures.some((failure) => failure.includes("helm template exited")),
  );
});

test("run reports a refusal that did not refuse", () => {
  const result = run(undefined, {
    execute: fakeExecute({ algorithmFailure: true }),
  });
  assert.ok(
    result.failures.some((failure) =>
      failure.includes("two voters must be rejected"),
    ),
  );
});

test("run reports a rotation that did not change the checksum", () => {
  const base = fakeExecute();
  const execute = (args) => {
    if (args.includes("tls.generation=2")) {
      return { status: 0, stdout: fixture({ generation: 1 }), stderr: "" };
    }
    if (args.includes("replicaCount=2"))
      return { status: 1, stdout: "", stderr: "replicaCount minimum 3" };
    return base(args);
  };
  const result = run(undefined, { execute });
  assert.ok(
    result.failures.some((failure) =>
      failure.includes("must change checksum/tls"),
    ),
  );
});

test("run reports a refusal whose message does not name replicaCount", () => {
  const base = fakeExecute();
  const execute = (args) => {
    if (args.includes("replicaCount=2"))
      return { status: 1, stdout: "", stderr: "nope" };
    return base(args);
  };
  const result = run(undefined, { execute });
  assert.ok(
    result.failures.some((failure) =>
      failure.includes("must name replicaCount"),
    ),
  );
});

test("run reports a missing hex checksum after all renders", () => {
  const base = fakeExecute();
  const execute = (args) => {
    if (args.includes("tls.generation=2")) {
      return {
        status: 0,
        stdout: fixture({ generation: 2 }).replace(
          /checksum\/tls: "[0-9a-f]+"/,
          "checksum/tls: x",
        ),
        stderr: "",
      };
    }
    return base(args);
  };
  const result = run(undefined, { execute });
  assert.ok(result.failures.some((failure) => failure.includes("hex digest")));
});

test("run with a bad peers array leaves audit non-fatal until the assertion", () => {
  const base = fakeExecute();
  const execute = (args) => {
    if (args.includes("serviceMonitor.enabled=true")) {
      return {
        status: 0,
        stdout: fixture({ serviceMonitor: true }).replace(
          /"peers": \[[^\n]*\]/,
          '"peers": null',
        ),
        stderr: "",
      };
    }
    return base(args);
  };
  const result = run(undefined, { execute });
  assert.ok(result.failures.some((failure) => failure.includes("peers array")));
});

test("main prints the verdict for success and failure", () => {
  const logs = [];
  const errors = [];
  assert.equal(
    main({
      execute: fakeExecute(),
      log: (line) => logs.push(line),
      error: (line) => errors.push(line),
    }),
    0,
  );
  assert.match(logs[0], /helm-chart: 5 render\(s\)/);
  assert.equal(errors.length, 0);

  assert.equal(
    main({
      execute: fakeExecute({ lintFailure: true }),
      log: () => undefined,
      error: (line) => errors.push(line),
    }),
    1,
  );
  assert.ok(errors.some((line) => line.includes("helm-chart: 1 finding(s)")));
  assert.ok(errors.some((line) => line.includes("helm lint failed")));
});

test("runHelm passes the command and options to the injected spawn", () => {
  let captured;
  const spawn = (command, args, options) => {
    captured = { command, args, options };
    return { status: 0, stdout: "ok", stderr: "" };
  };
  const result = runHelm(["version"], { spawn, timeoutMs: 1234 });
  assert.equal(captured.command, "helm");
  assert.deepEqual(captured.args, ["version"]);
  assert.equal(captured.options.timeout, 1234);
  assert.equal(result.stdout, "ok");
});

test("auditRendered applies defaults when options are omitted", () => {
  assert.deepEqual(auditRendered(fixture()), []);
});

test("an image with a registry port but no tag is refused", () => {
  const portOnly = fixture().replace(
    "ghcr.io/agentix-e/db-stack-node:2.1.0",
    "registry.local:5000/db-stack-node",
  );
  assert.ok(
    auditRendered(portOnly, defaultOptions).some((failure) =>
      failure.includes("non-latest"),
    ),
  );
});

test("run uses the default execute path through runHelm", () => {
  const fakeSpawn = (_command, args) => fakeExecute()(args);
  const result = run(undefined, { spawn: fakeSpawn });
  assert.deepEqual(result.failures, []);
  assert.equal(Object.keys(result.renders).length, 5);
});

test("run reports a refusal with no output at all", () => {
  const base = fakeExecute();
  const execute = (args) => {
    if (args.includes("replicaCount=2")) {
      return { status: 1, stdout: "", stderr: "" };
    }
    return base(args);
  };
  const result = run(undefined, { execute });
  assert.ok(
    result.failures.some(
      (failure) =>
        failure.includes("must name replicaCount") &&
        failure.includes("no output"),
    ),
  );
});

test("run reports a missing default checksum against a valid rotation", () => {
  const base = fakeExecute();
  const execute = (args) => {
    if (args.includes("replicaCount=2")) {
      return { status: 1, stdout: "", stderr: "replicaCount minimum 3" };
    }
    if (
      args.includes("replicaCount=5") ||
      args.includes("tls.generation=2") ||
      args.includes("tls.existingSecret=prod-tls") ||
      args.includes("serviceMonitor.enabled=true")
    ) {
      return base(args);
    }
    return {
      status: 0,
      stdout: fixture().replace(
        /checksum\/tls: "[0-9a-f]+"/,
        "checksum/tls: x",
      ),
      stderr: "",
    };
  };
  const result = run(undefined, { execute });
  assert.ok(
    result.failures.some((failure) =>
      failure.includes("must change checksum/tls"),
    ),
  );
});

test("main covers the default log and error sinks", () => {
  const logs = [];
  const errors = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (line) => logs.push(String(line));
  console.error = (line) => errors.push(String(line));
  try {
    const fakeSpawn = (_command, args) => fakeExecute()(args);
    assert.equal(main({ spawn: fakeSpawn }), 0);
    const failingSpawn = (_command, args) => {
      if (args[0] === "lint") {
        return { status: 1, stdout: "", stderr: "lint failed" };
      }
      return fakeExecute()(args);
    };
    assert.equal(main({ spawn: failingSpawn }), 1);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  assert.ok(logs.some((line) => line.includes("helm-chart: 5 render(s)")));
  assert.ok(errors.some((line) => line.includes("helm lint failed")));
});

test("run uses the default spawnSync when no spawn is injected", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-helm-"));
  const bin = join(dir, "helm");
  writeFileSync(bin, '#!/bin/sh\necho fake-helm "$@"\n');
  chmodSync(bin, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${dir}:${previousPath ?? ""}`;
  try {
    const result = runHelm(["version"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /fake-helm version/);
  } finally {
    process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lint failure falls back to stdout and then to a placeholder", () => {
  const base = fakeExecute();
  const stdoutOnly = (args) => {
    if (args[0] === "lint")
      return { status: 1, stdout: "lint stdout", stderr: "" };
    return base(args);
  };
  assert.ok(
    run(undefined, { execute: stdoutOnly }).failures.some((failure) =>
      failure.includes("lint stdout"),
    ),
  );

  const empty = (args) => {
    if (args[0] === "lint") return { status: 1, stdout: "", stderr: "" };
    return base(args);
  };
  assert.ok(
    run(undefined, { execute: empty }).failures.some((failure) =>
      failure.includes("no output"),
    ),
  );
});

test("template failure falls back to stdout and then to a placeholder", () => {
  const base = fakeExecute();
  const stdoutOnly = (args) => {
    if (args[0] === "lint") return base(args);
    return { status: 1, stdout: "template stdout", stderr: "" };
  };
  assert.ok(
    run(undefined, { execute: stdoutOnly }).failures.some((failure) =>
      failure.includes("template stdout"),
    ),
  );

  const empty = (args) => {
    if (args[0] === "lint") return base(args);
    return { status: 1, stdout: "", stderr: "" };
  };
  assert.ok(
    run(undefined, { execute: empty }).failures.some((failure) =>
      failure.includes("no output"),
    ),
  );
});

test("a refusal result missing stdout or stderr still names replicaCount", () => {
  const base = fakeExecute();
  const missingStdout = (args) => {
    if (args.includes("replicaCount=2"))
      return { status: 1, stderr: "replicaCount minimum 3" };
    return base(args);
  };
  assert.deepEqual(run(undefined, { execute: missingStdout }).failures, []);

  const missingStderr = (args) => {
    if (args.includes("replicaCount=2"))
      return { status: 1, stdout: "replicaCount minimum 3" };
    return base(args);
  };
  assert.deepEqual(run(undefined, { execute: missingStderr }).failures, []);
});
