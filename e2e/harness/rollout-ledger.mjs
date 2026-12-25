/**
 * A cross-process rollout ledger for the E2E suites.
 *
 * `IExtensionRolloutCoordinator` is the port the host backs with whatever shared state
 * it already runs. This host has a directory all node processes mount, so the ledger
 * is one JSON file written through a temporary file and an atomic rename. Every method
 * is synchronous because the port is synchronous; the suites drive node processes one
 * at a time, so one writer at a time is the deployment shape they measure.
 *
 * The verdict rules mirror the shipped in-process coordinator: a strict majority for
 * `quorum`, every named node for `all`, a refusal that cannot be undone, and a closed
 * ledger that refuses further reports.
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs';

import { ExtensionRolloutError } from '@agentix-e/db-node/extension';

function requiredConfirmations(policy, nodeCount) {
  return policy === 'all' ? nodeCount : Math.floor(nodeCount / 2) + 1;
}

/** The product's own error class, so the control surface maps its codes the same way. */
function failure(code, message) {
  return new ExtensionRolloutError(code, message);
}

export class FileRolloutCoordinator {
  constructor(file) {
    this.file = file;
  }

  #load() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed.rollouts) ? parsed.rollouts : [];
    } catch {
      return [];
    }
  }

  #save(rollouts) {
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ rollouts }));
    renameSync(temporary, this.file);
  }

  #find(rollouts, slotId, version) {
    return rollouts.find((entry) => entry.slotId === slotId && entry.version === version);
  }

  #snapshot(state) {
    const confirmed = [];
    const failed = [];
    const missing = [];
    for (const nodeId of state.nodes) {
      const report = state.reports[nodeId];
      if (report === undefined) missing.push(nodeId);
      else if (report.ok) confirmed.push(nodeId);
      else failed.push({ nodeId, ...(report.reason === undefined ? {} : { reason: report.reason }) });
    }
    return {
      slotId: state.slotId,
      version: state.version,
      policy: state.policy,
      phase: state.phase,
      nodes: [...state.nodes],
      confirmed,
      failed,
      missing,
      ready: state.phase === 'ready' || state.phase === 'promoted',
      ...(state.reason === undefined ? {} : { reason: state.reason }),
    };
  }

  open(target) {
    if (target.nodes.length === 0) {
      throw failure('E_ROLLOUT_INVALID_TARGET', 'a rollout target needs at least one node');
    }
    if (new Set(target.nodes).size !== target.nodes.length) {
      throw failure('E_ROLLOUT_INVALID_TARGET', 'a rollout target lists a node twice');
    }
    const rollouts = this.#load();
    if (this.#find(rollouts, target.slotId, target.version) !== undefined) {
      throw failure('E_ROLLOUT_DUPLICATE', `a rollout for "${target.slotId}@${target.version}" is already open`);
    }
    const state = {
      slotId: target.slotId,
      version: target.version,
      policy: target.policy ?? 'all',
      nodes: [...target.nodes],
      reports: {},
      phase: 'collecting',
    };
    rollouts.push(state);
    this.#save(rollouts);
    return this.#snapshot(state);
  }

  report(slotId, version, nodeId, ok, reason) {
    const rollouts = this.#load();
    const state = this.#find(rollouts, slotId, version);
    if (state === undefined) {
      throw failure('E_ROLLOUT_UNKNOWN', `no rollout confirmation is open for "${slotId}@${version}"`);
    }
    if (state.phase === 'promoted' || state.phase === 'failed') {
      throw failure('E_ROLLOUT_CLOSED', `the rollout for "${slotId}@${version}" is already ${state.phase}`);
    }
    if (!state.nodes.includes(nodeId)) {
      throw failure('E_ROLLOUT_NODE_UNKNOWN', `node "${nodeId}" is not a target of "${slotId}@${version}"`);
    }
    state.reports[nodeId] = reason === undefined ? { ok } : { ok, reason };
    const required = requiredConfirmations(state.policy, state.nodes.length);
    const confirmed = state.nodes.filter((node) => state.reports[node]?.ok === true).length;
    const failures = state.nodes.filter((node) => {
      const entry = state.reports[node];
      return entry !== undefined && !entry.ok;
    }).length;
    if (confirmed >= required) state.phase = 'ready';
    else if (state.nodes.length - failures < required) state.phase = 'failed';
    else state.phase = 'collecting';
    this.#save(rollouts);
    return this.#snapshot(state);
  }

  verdict(slotId, version) {
    const state = this.#find(this.#load(), slotId, version);
    return state === undefined ? null : this.#snapshot(state);
  }

  promote(slotId, version) {
    const rollouts = this.#load();
    const state = this.#find(rollouts, slotId, version);
    if (state === undefined) {
      throw failure('E_ROLLOUT_UNKNOWN', `no rollout confirmation is open for "${slotId}@${version}"`);
    }
    if (state.phase === 'promoted') return this.#snapshot(state);
    if (state.phase !== 'ready') {
      throw failure(
        'E_ROLLOUT_NOT_READY',
        `the rollout for "${slotId}@${version}" is ${state.phase}, not ready to promote`,
      );
    }
    state.phase = 'promoted';
    this.#save(rollouts);
    return this.#snapshot(state);
  }

  fail(slotId, version, reason) {
    const rollouts = this.#load();
    const state = this.#find(rollouts, slotId, version);
    if (state === undefined) {
      throw failure('E_ROLLOUT_UNKNOWN', `no rollout confirmation is open for "${slotId}@${version}"`);
    }
    if (state.phase === 'promoted') {
      throw failure('E_ROLLOUT_CLOSED', `the rollout for "${slotId}@${version}" is already promoted`);
    }
    state.phase = 'failed';
    state.reason = reason;
    this.#save(rollouts);
    return this.#snapshot(state);
  }

  close(slotId, version) {
    const rollouts = this.#load().filter((entry) => !(entry.slotId === slotId && entry.version === version));
    this.#save(rollouts);
  }

  list() {
    return this.#load().map((state) => this.#snapshot(state));
  }
}
