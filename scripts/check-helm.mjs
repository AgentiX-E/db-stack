#!/usr/bin/env node
/**
 * check-helm — the reference chart must render the deployment it promises.
 *
 * A Helm chart is executable configuration: `helm lint` catches syntax, but not a
 * chart that quietly drops the pod anti-affinity, renders a `PodDisruptionBudget`
 * that can drain a majority, stops mounting the mTLS secret read-only, or leaves
 * the certificate bundle absent on rotation. This gate renders five
 * configurations and asserts those invariants in the YAML:
 *
 *   1. default: three voters, three-zone spread, quorum-safe PDB, Opaque TLS secret
 *      with one leaf per voter, peer network policy, read-only root filesystem;
 *   2. five voters: five leaf certificates and five peer addresses;
 *   3. rotation: a bumped `tls.generation` changes the `checksum/tls` annotation;
 *   4. existing Secret: no chart-generated Secret, mounts the named Secret;
 *   5. ServiceMonitor: renders the scrape object when enabled;
 *   6. refused: two voters is rejected before rendering.
 *
 * Usage: node scripts/check-helm.mjs
 */

import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
export const CHART_DIR = join(ROOT, "deploy/helm/db-stack");
export const RELEASE = "check";

/**
 * Run one helm command. `spawn` is injectable so the driver can be tested without
 * a helm binary; the CLI passes the real spawnSync.
 */
export function runHelm(args, options = {}) {
  const spawn = options.spawn ?? spawnSync;
  return spawn(options.bin ?? "helm", args, {
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120_000,
  });
}

/** The scenarios the gate renders, with the expectations each one must satisfy. */
export function scenarios(chartDir = CHART_DIR) {
  return [
    {
      name: "default",
      args: ["template", RELEASE, chartDir],
      audit: {
        replicas: 3,
        secretMode: "generated",
        generation: 1,
        serviceMonitor: false,
      },
    },
    {
      name: "five-voters",
      args: ["template", RELEASE, chartDir, "--set", "replicaCount=5"],
      audit: {
        replicas: 5,
        secretMode: "generated",
        generation: 1,
        serviceMonitor: false,
      },
    },
    {
      name: "rotation",
      args: ["template", RELEASE, chartDir, "--set", "tls.generation=2"],
      audit: {
        replicas: 3,
        secretMode: "generated",
        generation: 2,
        serviceMonitor: false,
      },
    },
    {
      name: "existing-secret",
      args: [
        "template",
        RELEASE,
        chartDir,
        "--set",
        "tls.existingSecret=prod-tls",
        "--set",
        "tls.secretRevision=rev-1",
      ],
      audit: {
        replicas: 3,
        secretMode: "existing",
        existingSecret: "prod-tls",
        generation: 1,
        serviceMonitor: false,
      },
    },
    {
      name: "service-monitor",
      args: [
        "template",
        RELEASE,
        chartDir,
        "--set",
        "serviceMonitor.enabled=true",
      ],
      audit: {
        replicas: 3,
        secretMode: "generated",
        generation: 1,
        serviceMonitor: true,
      },
    },
  ];
}

function token(rendered, text, failures, message) {
  if (!rendered.includes(text)) failures.push(message);
}

/** Parse the `"peers": [...]` array rendered into the ConfigMap. */
function peersOf(rendered) {
  const match = /"peers": (\[[^\n]*\])/.exec(rendered);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

/** Extract every image reference rendered into a container. */
function imagesOf(rendered) {
  return [
    ...rendered.matchAll(/^\s*(?:-\s+)?image:\s*"?([^\s"]+)"?\s*$/gm),
  ].map((match) => match[1]);
}

/** Extract the checksum/tls annotation value. */
function tlsChecksumOf(rendered) {
  const match = /checksum\/tls:\s*"([0-9a-f]+)"/.exec(rendered);
  return match ? match[1] : null;
}

/**
 * Assert the rendered manifests satisfy the deployment contract.
 *
 * Pure text checks on purpose: the gate has no templating engine of its own, and
 * the assertions name the exact field or resource that disappeared so a failing
 * run points at the template rather than at "something in the chart".
 */
export function auditRendered(rendered, options) {
  const {
    replicas = 3,
    secretMode = "generated",
    existingSecret = "",
    generation = 1,
    serviceMonitor = false,
  } = options ?? {};
  const failures = [];
  const add = (condition, message) => {
    if (!condition) failures.push(message);
  };

  token(rendered, "kind: StatefulSet", failures, "missing StatefulSet");
  token(
    rendered,
    `replicas: ${replicas}`,
    failures,
    `StatefulSet must render ${replicas} replicas`,
  );
  token(
    rendered,
    "podManagementPolicy: OrderedReady",
    failures,
    "StatefulSet must use OrderedReady",
  );
  token(
    rendered,
    "type: RollingUpdate",
    failures,
    "StatefulSet must roll one voter at a time",
  );
  token(
    rendered,
    "topology.kubernetes.io/zone",
    failures,
    "StatefulSet must spread voters across zones",
  );
  token(
    rendered,
    "kind: PodDisruptionBudget",
    failures,
    "missing PodDisruptionBudget",
  );
  token(rendered, "maxUnavailable: 1", failures, "PDB must not drain a quorum");
  token(
    rendered,
    "clusterIP: None",
    failures,
    "missing headless service for peer discovery",
  );
  token(
    rendered,
    "publishNotReadyAddresses: true",
    failures,
    "headless service must publish peers before readiness",
  );
  token(rendered, "kind: NetworkPolicy", failures, "missing NetworkPolicy");
  token(
    rendered,
    "policyTypes:",
    failures,
    "NetworkPolicy must select ingress and egress",
  );
  token(
    rendered,
    "port: 7001",
    failures,
    "NetworkPolicy/peer port 7001 must be rendered",
  );
  token(
    rendered,
    "runAsNonRoot: true",
    failures,
    "containers must run as non-root",
  );
  token(
    rendered,
    "allowPrivilegeEscalation: false",
    failures,
    "privilege escalation must be disabled",
  );
  token(
    rendered,
    "readOnlyRootFilesystem: true",
    failures,
    "root filesystem must be read-only",
  );
  token(rendered, "path: /health/live", failures, "missing liveness probe");
  token(rendered, "path: /health/ready", failures, "missing readiness probe");
  token(
    rendered,
    "checksum/tls:",
    failures,
    "pod template must carry checksum/tls",
  );
  token(
    rendered,
    "readOnly: true",
    failures,
    "TLS/config mounts must be read-only",
  );

  const images = imagesOf(rendered);
  add(images.length > 0, "no container image rendered");
  for (const image of images) {
    const tag = image.slice(image.lastIndexOf(":") + 1);
    add(
      image.includes("@sha256:") ||
        (image.includes(":") && tag !== "latest" && !tag.includes("/")),
      `image ${image} must be pinned to a non-latest tag or digest`,
    );
  }

  const peers = peersOf(rendered);
  add(peers !== null, "ConfigMap must render a peers array");
  if (peers) {
    add(
      peers.length === replicas,
      `expected ${replicas} peer addresses, found ${peers.length}`,
    );
    for (let i = 0; i < replicas; i++) {
      add(
        peers.some((peer) => peer.includes(`-${i}.`) && peer.endsWith(":7001")),
        `peer address for ordinal ${i} is missing`,
      );
    }
  }

  if (secretMode === "generated") {
    token(
      rendered,
      "kind: Secret",
      failures,
      "chart-generated TLS secret is missing",
    );
    token(
      rendered,
      "type: Opaque",
      failures,
      "TLS bundle secret must be Opaque",
    );
    token(
      rendered,
      `"db-stack/tls-generation": "${generation}"`,
      failures,
      "secret must record its generation",
    );
    token(rendered, "ca.crt:", failures, "TLS secret must include ca.crt");
    token(
      rendered,
      "ca.key:",
      failures,
      "TLS secret must retain ca.key for rotation",
    );
    for (let i = 1; i <= replicas; i++) {
      token(
        rendered,
        `node-${i}.crt:`,
        failures,
        `TLS secret must include node-${i}.crt`,
      );
      token(
        rendered,
        `node-${i}.key:`,
        failures,
        `TLS secret must include node-${i}.key`,
      );
    }
  } else {
    add(
      !/kind: Secret\b/.test(rendered),
      "an existingSecret must not render a chart-generated Secret",
    );
    token(
      rendered,
      `secretName: ${existingSecret}`,
      failures,
      `pod template must mount existing secret ${existingSecret}`,
    );
  }

  if (serviceMonitor) {
    token(
      rendered,
      "kind: ServiceMonitor",
      failures,
      "serviceMonitor.enabled must render ServiceMonitor",
    );
    token(
      rendered,
      "path: /metrics",
      failures,
      "ServiceMonitor must scrape /metrics",
    );
  } else {
    add(
      !/kind: ServiceMonitor\b/.test(rendered),
      "ServiceMonitor must stay disabled by default",
    );
  }

  if (tlsChecksumOf(rendered) === null)
    failures.push("checksum/tls must be a hex digest");
  return failures;
}

/**
 * Render every scenario and collect failures.
 *
 * `execute(args)` returns `{ status, stdout, stderr }`; the default runs the
 * installed helm. The return value exposes both failures and the raw renders so a
 * test can compare them, and the CLI prints only the failures.
 */
export function run(chartDir = CHART_DIR, options = {}) {
  const execute = options.execute ?? ((args) => runHelm(args, options));
  const failures = [];
  const renders = {};

  const lint = execute(["lint", chartDir]);
  if (lint.status !== 0) {
    failures.push(
      `helm lint failed: ${(lint.stderr || lint.stdout || "no output").trim()}`,
    );
  }

  const list = scenarios(chartDir);
  for (const scenario of list) {
    const result = execute(scenario.args);
    if (result.status !== 0) {
      failures.push(
        `${scenario.name}: helm template exited ${result.status}: ${(result.stderr || result.stdout || "no output").trim()}`,
      );
      continue;
    }
    renders[scenario.name] = result.stdout;
    for (const problem of auditRendered(result.stdout, scenario.audit)) {
      failures.push(`${scenario.name}: ${problem}`);
    }
  }

  // The rotation scenario must actually change the roll-out checksum; otherwise a
  // bumped generation would leave every voter serving the old certificate.
  if (renders["default"] && renders["rotation"]) {
    const before = tlsChecksumOf(renders["default"]);
    const after = tlsChecksumOf(renders["rotation"]);
    if (before === null || after === null || before === after) {
      failures.push(
        "rotation: bumping tls.generation must change checksum/tls",
      );
    }
  }

  const refused = execute([
    "template",
    RELEASE,
    chartDir,
    "--set",
    "replicaCount=2",
  ]);
  const refusalOutput = `${refused.stdout ?? ""}\n${refused.stderr ?? ""}`;
  if (refused.status === 0) {
    failures.push("refused: two voters must be rejected");
  } else if (!/replicaCount/i.test(refusalOutput)) {
    failures.push(
      `refused: failure must name replicaCount, got: ${refusalOutput.trim() || "no output"}`,
    );
  }

  return { failures, renders };
}

/** CLI wrapper: print the verdict and return an exit code. */
export function main(options = {}) {
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const result = run(options.chartDir ?? CHART_DIR, options);
  if (result.failures.length > 0) {
    error(`✗ helm-chart: ${result.failures.length} finding(s)`);
    for (const failure of result.failures) error(`  ${failure}`);
    return 1;
  }
  log(
    `✓ helm-chart: ${Object.keys(result.renders).length} render(s), lint, rotation and refusal checks passed`,
  );
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main();
}
