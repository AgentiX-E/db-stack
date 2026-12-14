/**
 * One host's decision, in its own process, reachable over mutual TLS.
 *
 * This harness exists because the defect the adjudicator removes cannot be observed
 * from inside one process. `ProviderRegistry.get()` sorts by priority and returns the
 * first entry, so two hosts that registered the same implementations in a different
 * order serve different ones — and each of them is internally consistent. The only
 * measurement that sees it is a second process comparing its answer with the first.
 *
 * So there is no simulation here: a real `node` process, a real TLS 1.3 socket with a
 * required client certificate, and two endpoints that make the comparison explicit.
 * `/decision` is this host's answer. `/verify` is this host recomputing the decision
 * from its *own* candidate set and comparing it to the one it was handed — so an
 * agreement is two independent computations landing on the same id, not one process
 * reading back what it wrote.
 *
 * The decision inputs never include a clock. `contractEpoch` is supplied by the
 * configuration, exactly as a host would take it from its configuration surface, so
 * "which epoch is newer" is a property of the fixture rather than of the moment the
 * test ran.
 *
 * IPC contract
 * ------------
 *   parent -> member : { cmd: 'stop' }
 *   member -> parent : { type: 'ready', data: { port, member } }
 *                      { type: 'error', data: { message } }
 *
 * HTTP (mutual TLS, TLS 1.3, client certificate required)
 * ------------------------------------------------------
 *   GET  /decision   this host's decision, including its decisionId
 *   POST /verify     body { peer, decision } — recompute locally and compare
 *   GET  /state      what this host decided, and what it has been asked to verify
 */

import https from 'node:https';

import { adjudicate } from '@agentix-e/db-node/contract';
import { ProviderRegistry, token } from '@agentix-e/db-node/core';

const RAW = process.env.CONTRACT_MEMBER_CONFIG;
if (!RAW) {
  process.stderr.write('[contract-member] CONTRACT_MEMBER_CONFIG missing\n');
  process.exit(2);
}
const cfg = JSON.parse(RAW);
const send = (message) => process.send?.(message);

/** The candidate set this host was configured with — its own copy, not a shared one. */
const candidates = cfg.candidates;

const CANDIDATE = token('contract.candidate');

/**
 * The same decision, reached through a real registry.
 *
 * This is the path that had the defect: `get()` used to return `entries[0]`, so the
 * answer depended on the order the two implementations were registered in. The
 * candidates are registered in the order the fixture gives them, and nothing here sorts
 * them — an order-dependence would show up as two hosts disagreeing, which is exactly
 * what the suite compares.
 */
const decideThroughRegistry = () => {
  const registry = new ProviderRegistry({
    contract: {
      contractId: cfg.contractId,
      contractVersion: cfg.contractVersion,
      compatibilityLevel: 'exact',
      contractEpoch: cfg.contractEpoch,
      priorityCeiling: cfg.priorityCeiling,
      allowTieBreakById: cfg.allowTieBreakById === true,
    },
  });
  for (const candidate of candidates) {
    registry.registerScoped(
      CANDIDATE,
      { implId: candidate.implId },
      {
        implId: candidate.implId,
        priority: candidate.effectivePriority,
        configEpoch: candidate.configEpoch,
        globalEpoch: candidate.globalEpoch,
        contractVersion: candidate.contractVersion,
        contractEpoch: candidate.contractEpoch,
      },
    );
  }
  return registry.decisionFor(CANDIDATE);
};

const decide = () =>
  cfg.mode === 'registry'
    ? decideThroughRegistry()
    : adjudicate({
        catalog: cfg.catalog,
        contractId: cfg.contractId,
        contractEpoch: cfg.contractEpoch,
        candidates,
        allowTieBreakById: cfg.allowTieBreakById === true,
      });

const seen = [];
let decisions = 0;

const answer = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** Read a small JSON body, refusing anything larger than a decision needs. */
function bodyOf(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let oversized = false;
    req.on('data', (chunk) => {
      if (oversized) return;
      size += chunk.length;
      if (size > 64 * 1024) {
        // Keep draining instead of destroying the request: the caller is about to be
        // answered with a named 400, and destroying the socket first turns that
        // refusal into a reset the client never reads.
        oversized = true;
        chunks.length = 0;
        reject(new RangeError('the body is larger than a decision needs'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (oversized) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

const server = https.createServer(
  {
    key: cfg.cert.key,
    cert: cfg.cert.cert,
    ca: cfg.cert.ca,
    minVersion: 'TLSv1.3',
    requestCert: true,
    rejectUnauthorized: true,
  },
  async (req, res) => {
    const url = new URL(req.url ?? '/', `https://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/decision') {
      decisions += 1;
      answer(res, 200, { member: cfg.member, epoch: cfg.contractEpoch, decision: decide() });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/verify') {
      let body;
      try {
        body = await bodyOf(req);
      } catch (error) {
        // A refusal names a code, not the parser's sentence. Echoing an exception's
        // message over a socket is how a stack trace reaches a caller — CodeQL flagged
        // the reflection on this harness (`js/stack-trace-exposure`) — and the two
        // cases here are already distinct: a body that is not JSON, and one too large
        // to be a decision.
        answer(res, 400, {
          agree: false,
          code: 'E_MALFORMED_BODY',
          detail: error instanceof RangeError ? 'the body is larger than a decision needs' : 'the body is not JSON',
        });
        return;
      }
      const local = decide();
      const remote = body?.decision;
      const record = { peer: body?.peer ?? 'unknown', remoteId: remote?.decisionId ?? null, at: seen.length };
      if (!remote || typeof remote.decisionId !== 'string') {
        seen.push({ ...record, outcome: 'E_MALFORMED' });
        answer(res, 400, { agree: false, code: 'E_MALFORMED', detail: 'the peer did not send a decision' });
        return;
      }
      // The epoch is compared before the id, because two hosts at different epochs
      // are not disagreeing about a choice — they are not having the same
      // conversation. Naming that first is what makes the report actionable.
      if (remote.contractEpoch !== cfg.contractEpoch) {
        seen.push({ ...record, outcome: 'E_CONTRACT_MISMATCH' });
        answer(res, 200, {
          agree: false,
          code: 'E_CONTRACT_MISMATCH',
          localEpoch: cfg.contractEpoch,
          remoteEpoch: remote.contractEpoch,
          localId: local.decisionId,
          remoteId: remote.decisionId,
        });
        return;
      }
      if (remote.decisionId !== local.decisionId) {
        seen.push({ ...record, outcome: 'E_DECISION_DIVERGED' });
        answer(res, 200, {
          agree: false,
          code: 'E_DECISION_DIVERGED',
          localId: local.decisionId,
          remoteId: remote.decisionId,
          localSelected: local.selected,
          remoteSelected: remote.selected ?? null,
          localReason: local.reason,
          remoteReason: remote.reason ?? null,
        });
        return;
      }
      seen.push({ ...record, outcome: 'agree' });
      answer(res, 200, { agree: true, decisionId: local.decisionId, reason: local.reason });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/state') {
      answer(res, 200, {
        member: cfg.member,
        epoch: cfg.contractEpoch,
        decisions,
        candidates: candidates.length,
        seen,
      });
      return;
    }

    answer(res, 404, { error: 'not found' });
  },
);

server.on('error', (error) => send({ type: 'error', data: { message: error.message } }));

server.listen(cfg.port ?? 0, cfg.host ?? '127.0.0.1', () => {
  send({ type: 'ready', data: { port: server.address().port, member: cfg.member } });
});

process.on('message', (message) => {
  if (message?.cmd === 'stop') {
    server.close(() => process.exit(0));
  }
});
