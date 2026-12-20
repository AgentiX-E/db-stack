# db-stack Helm chart

A reference chart for a three-zone Raft cluster of db-stack nodes. It renders a
`StatefulSet` whose voters discover each other through a headless Service, mount a
mutual-TLS bundle, protect quorum with a `PodDisruptionBudget`, and expose health and
Prometheus metrics.

## What the container image must provide

The chart deploys your image; the packages are a library, not a daemon. Your image's
entrypoint starts one node and must honour this contract:

| Input                                       | Meaning                                                                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `POD_NAME` / `DBSTACK_NODE_NAME`            | StatefulSet pod name; the ordinal suffix (`-0`, `-1`, …) plus 1 is the node id and selects `node-<id>.crt` / `node-<id>.key`. |
| `DBSTACK_CONFIG_FILE`                       | Path to `node.json` (shardId, peerPort, metricsPort, dataDir, tlsDir, peers).                                                 |
| `DBSTACK_PEERS`                             | Comma-separated peer addresses built from the headless Service.                                                               |
| `DBSTACK_TLS_DIR`, `DBSTACK_TLS_CA`         | Directory containing `ca.crt`, `node-<id>.crt` and `node-<id>.key`.                                                           |
| `DBSTACK_DATA_DIR`                          | Writable persistent volume for Raft log, snapshots and engine data.                                                           |
| `DBSTACK_PEER_PORT`, `DBSTACK_METRICS_PORT` | Ports the pod listens on.                                                                                                     |

HTTP endpoints on `DBSTACK_METRICS_PORT`:

- `GET /health/live` — process liveness
- `GET /health/ready` — node readiness (not started, no quorum for lease reads, etc.)
- `GET /metrics` — Prometheus exposition, including per-tenant labels where applicable

## Install

```bash
helm upgrade --install db-stack deploy/helm/db-stack \
  --namespace db-stack --create-namespace \
  --set image.repository=registry.example.com/your-org/db-stack-node \
  --set image.tag=3.0.0
```

The three voters are spread across `topology.kubernetes.io/zone` with `DoNotSchedule`, so
a zonal outage removes at most one voter and the remaining two keep quorum.

## Certificates and rotation

- **Chart-generated bundle (default).** On first install the chart creates an `Opaque`
  Secret named `<release>-db-stack-tls` with `ca.crt`, `ca.key` and `node-1..N` leaf
  certificates (DNS SANs include the pod name and headless Service FQDN). The Secret is
  annotated with the generation that produced it, and preserves both the CA and its key
  on later upgrades so a leaf rotation never invalidates the trust chain.
- **Rotate leaves in one command.** Bump `tls.generation`. The checksum annotation on the
  StatefulSet changes; Kubernetes performs the ordered rolling update one voter at a time
  and waits for readiness. Because the CA is reused, old and new voters still verify each
  other while the roll is in progress.

  ```bash
  helm upgrade db-stack deploy/helm/db-stack --reuse-values --set tls.generation=2
  ```

- **Bring your own PKI.** Set `tls.existingSecret` to a Secret with the same keys and
  disable generation. After replacing the Secret, bump `tls.secretRevision` to trigger a
  rolling restart:

  ```bash
  helm upgrade db-stack deploy/helm/db-stack --reuse-values \
    --set tls.existingSecret=my-pki --set tls.secretRevision=2026-12-17
  ```

- **Never drop below quorum.** `podDisruptionBudget.maxUnavailable` defaults to `1`, and
  draining one voter at a time keeps two of three voters available. The StatefulSet uses
  `podManagementPolicy: OrderedReady`.

## Observability

`serviceMonitor.enabled=true` renders a Prometheus Operator `ServiceMonitor` targeting
the metrics Service on `/metrics`. The metrics Service selects the same labels as the
StatefulSet, so per-tenant series exported by the node are scraped with the pod and
namespace labels attached.

## Lint and render check

The repository gates this chart in CI:

```bash
node scripts/check-helm.mjs
```

The check runs `helm lint`, renders default, five-voter, existing-Secret, rotated and
ServiceMonitor configurations, and asserts the rendered invariants (three voters, zone
spread, quorum-safe disruption budget, peer network policy, read-only root filesystem,
mTLS secret mounted read-only, no `:latest` image).
