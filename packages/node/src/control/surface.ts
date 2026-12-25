/**
 * The handlers behind the contract.
 *
 * `controlApi.ts` says sixty-six endpoints exist and what each promises.
 * `ControlServer` serves them over a socket. This module is the third piece: for
 * each of the sixty-three endpoints that is not a listener built-in, one
 * function that turns a request into an answer through a host port.
 *
 * The rules every handler follows, without exception:
 *
 *   - **A missing capability is named.** No port, no member, no answer with an
 *     empty body: the refusal says which callback the host did not supply.
 *   - **A missing resource is not an empty answer.** A describe call that
 *     returns `null` becomes `404 E_NOT_FOUND` naming the identifier; it never
 *     becomes `200 {}`, which is indistinguishable from a resource with no
 *     fields.
 *   - **A malformed request never reaches a port.** Path parameters and bodies
 *     are validated here, so a host adapter can assume the shape it declared and
 *     a refusal carries `400 E_PROTOCOL` rather than a type error deep in an
 *     engine.
 *
 * Handlers return replies, not exceptions. A refusal carries a problem
 * document and the status it must be sent with; an exception escaping a handler
 * is a bug, and the listener reports it as `E_HANDLER_FAILED` rather than
 * disguising it as an answer.
 */

import type { ControlHandler, ControlReply, ControlRequestContext } from './server/ControlServer.js';
import { problem } from './server/Problem.js';
import type { ControlProblemCode } from './server/Problem.js';
import type {
  AuditQuery,
  BurstOptions,
  ControlHostPorts,
  ExtensionLifecycleSnapshot,
  JsonRecord,
  LinearizabilityInput,
  PersistenceOptions,
  QuotaLimits,
  TenantResourceQuery,
  ViewPolicy,
} from './ports.js';
import { selectTenantResources } from './tenancy.js';
import type { RollingUpgradePlan } from '../rollingupgrade/interfaces/index.js';

/** Either the value the port produced or the reply to send instead. */
type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reply: ControlReply };

/** A refusal, shaped as a reply so a handler can return it directly. */
function refuse(code: ControlProblemCode, status: number, detail: string, instance?: string): ControlReply {
  return {
    status,
    body: problem(code, status, detail, instance),
    contentType: 'application/problem+json; charset=utf-8',
  };
}

/** The host did not supply the callback this endpoint needs. */
function gap(capability: string, instance: string): ControlReply {
  return refuse(
    'E_CAPABILITY_GAP',
    501,
    `the host supplies no \`${capability}\` callback, which this endpoint requires`,
    instance,
  );
}

/** The resource named in the path does not exist. */
function absent(kind: string, id: string, instance: string): ControlReply {
  return refuse('E_NOT_FOUND', 404, `no ${kind} named "${id}" is known to this node`, instance);
}

/** The host wired the port, but the subsystem behind it is not running. */
function notReady(subsystem: string, instance: string): ControlReply {
  return refuse(
    'E_NOT_READY',
    503,
    `the ${subsystem} subsystem is not running on this node, so this endpoint has nothing to report`,
    instance,
  );
}

/** The request is not the shape the endpoint accepts. */
function malformed(detail: string, instance: string): ControlReply {
  return refuse('E_PROTOCOL', 400, detail, instance);
}

/**
 * Require a port member, or produce the refusal that names it.
 *
 * Written as a generic so the success branch keeps the member's exact
 * signature: a handler cannot call a callback with the wrong arguments because
 * the type came from the port, not from a cast.
 */
function requireMember<T>(member: T | undefined, capability: string, instance: string): Outcome<NonNullable<T>> {
  if (member === undefined) return { ok: false, reply: gap(capability, instance) };
  return { ok: true, value: member as NonNullable<T> };
}

/** The request path, used as the problem document's `instance`. */
function instanceOf(context: ControlRequestContext): string {
  return context.route.path;
}

/**
 * A path parameter, refusing an absent one.
 *
 * The router only matches a segment that exists and is non-empty, so the
 * refusal is for a handler invoked directly — a host embedding the surface
 * without the listener — and it is still a refusal rather than a `undefined`
 * that reaches a port.
 */
function pathParameter(context: ControlRequestContext, name: string): Outcome<string> {
  const value = context.params[name];
  if (value === undefined) {
    return { ok: false, reply: malformed(`the path parameter "${name}" is missing`, instanceOf(context)) };
  }
  return { ok: true, value };
}

/** Whether a value is a JSON object rather than an array or `null`. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read the request body as an object.
 *
 * `required` distinguishes an endpoint that needs a body from one whose body is
 * optional (a burst with defaults). An absent optional body yields `{}`, so a
 * handler reads fields from one place.
 */
function objectBody(context: ControlRequestContext, required: boolean): Outcome<JsonRecord> {
  const body = context.body;
  if (body === undefined) {
    if (required) return { ok: false, reply: malformed('the request body must be a JSON object', instanceOf(context)) };
    return { ok: true, value: {} };
  }
  if (!isRecord(body)) {
    return { ok: false, reply: malformed('the request body must be a JSON object', instanceOf(context)) };
  }
  return { ok: true, value: body };
}

/** A required non-empty string field. */
function stringField(body: JsonRecord, key: string, instance: string): Outcome<string> {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, reply: malformed(`"${key}" must be a non-empty string`, instance) };
  }
  return { ok: true, value };
}

/** An optional non-empty string field. */
function optionalStringField(body: JsonRecord, key: string, instance: string): Outcome<string | undefined> {
  const value = body[key];
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, reply: malformed(`"${key}" must be a non-empty string`, instance) };
  }
  return { ok: true, value };
}

/** A version-only lifecycle action: path parameter plus a body that names the version. */
async function actionOnVersion(
  context: ControlRequestContext,
  member:
    | ((
        slotId: string,
        version: string,
      ) => ExtensionLifecycleSnapshot | null | Promise<ExtensionLifecycleSnapshot | null>)
    | undefined,
  capability: string,
): Promise<ControlReply> {
  const action = requireMember(member, capability, instanceOf(context));
  if (!action.ok) return action.reply;
  const slotId = pathParameter(context, 'slotId');
  if (!slotId.ok) return slotId.reply;
  const body = objectBody(context, true);
  if (!body.ok) return body.reply;
  const instance = instanceOf(context);
  const version = stringField(body.value, 'version', instance);
  if (!version.ok) return version.reply;
  const snapshot = await action.value(slotId.value, version.value);
  if (snapshot === null) return absent('extension slot', slotId.value, instance);
  return { body: snapshot };
}

/**
 * A non-empty array field whose elements must all be non-empty strings.
 *
 * Empty is refused rather than accepted: a partition with no targets and a view
 * with no columns are both requests that name nothing, and an engine that
 * receives one either does nothing or guesses.
 */
function stringArrayField(body: JsonRecord, key: string, instance: string): Outcome<readonly string[]> {
  const value = body[key];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item) => typeof item === 'string' && item.length > 0)
  ) {
    return { ok: false, reply: malformed(`"${key}" must be a non-empty array of non-empty strings`, instance) };
  }
  return { ok: true, value: value as readonly string[] };
}

/** An optional positive integer field, with a default. */
function countField(body: JsonRecord, key: string, fallback: number, instance: string): Outcome<number> {
  const value = body[key];
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return { ok: false, reply: malformed(`"${key}" must be a positive integer`, instance) };
  }
  return { ok: true, value };
}

/** An optional non-negative integer field. */
function limitField(body: JsonRecord, key: string, instance: string): Outcome<number | undefined> {
  const value = body[key];
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return { ok: false, reply: malformed(`"${key}" must be a non-negative integer`, instance) };
  }
  return { ok: true, value };
}

/**
 * An optional integer read from the query string.
 *
 * Query parameters arrive as text, so every numeric one needs a decision about what
 * `?limit=abc` means. It is a refusal naming the parameter rather than a silently
 * ignored filter: a caller that paged with `limit=nope` and received everything would
 * believe the page size was applied.
 */
function queryInteger(context: ControlRequestContext, name: string, instance: string): Outcome<number | undefined> {
  const text = context.query[name];
  if (text === undefined) return { ok: true, value: undefined };
  if (!/^\d+$/.test(text)) {
    return { ok: false, reply: malformed(`"${name}" must be a non-negative integer`, instance) };
  }
  return { ok: true, value: Number(text) };
}

/** One endpoint: its identifier, the callback it needs, and its body. */
interface EndpointHandler {
  readonly id: string;
  /** `port.member` the handler cannot work without. */
  readonly capability: string;
  readonly handle: (context: ControlRequestContext, ports: ControlHostPorts) => Promise<ControlReply> | ControlReply;
}

/**
 * The sixty-three handlers, in identifier order.
 *
 * The capability sits next to the code that uses it, so an endpoint whose port
 * is renamed fails to compile in the same place its refusal text would have
 * gone stale.
 */
const ENDPOINTS: readonly EndpointHandler[] = [
  {
    id: 'C-02',
    capability: 'status.read',
    handle: async (context, ports) => {
      const read = requireMember(ports.status?.read, 'status.read', instanceOf(context));
      if (!read.ok) return read.reply;
      return { body: await read.value() };
    },
  },
  {
    id: 'C-03',
    capability: 'config.read',
    handle: async (context, ports) => {
      const read = requireMember(ports.config?.read, 'config.read', instanceOf(context));
      if (!read.ok) return read.reply;
      return { body: await read.value() };
    },
  },
  {
    id: 'C-04',
    capability: 'config.apply',
    handle: async (context, ports) => {
      const apply = requireMember(ports.config?.apply, 'config.apply', instanceOf(context));
      if (!apply.ok) return apply.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const patch = body.value['patch'];
      if (!isRecord(patch)) return malformed('"patch" must be a JSON object', instance);
      const dryRun = body.value['dryRun'];
      if (dryRun !== undefined && typeof dryRun !== 'boolean') {
        return malformed('"dryRun" must be a boolean', instance);
      }
      return { body: await apply.value(patch, { dryRun: dryRun ?? false }) };
    },
  },
  {
    id: 'C-05',
    capability: 'config.schema',
    handle: async (context, ports) => {
      const schema = requireMember(ports.config?.schema, 'config.schema', instanceOf(context));
      if (!schema.ok) return schema.reply;
      return { body: await schema.value() };
    },
  },
  {
    id: 'C-06',
    capability: 'faces.list',
    handle: async (context, ports) => {
      const list = requireMember(ports.faces?.list, 'faces.list', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-07',
    capability: 'faces.describe',
    handle: async (context, ports) => {
      const describe = requireMember(ports.faces?.describe, 'faces.describe', instanceOf(context));
      if (!describe.ok) return describe.reply;
      const faceId = pathParameter(context, 'faceId');
      if (!faceId.ok) return faceId.reply;
      const detail = await describe.value(faceId.value);
      if (detail === null) return absent('face', faceId.value, instanceOf(context));
      return { body: detail };
    },
  },
  {
    id: 'C-08',
    capability: 'faces.drain',
    handle: async (context, ports) => {
      const drain = requireMember(ports.faces?.drain, 'faces.drain', instanceOf(context));
      if (!drain.ok) return drain.reply;
      const faceId = pathParameter(context, 'faceId');
      if (!faceId.ok) return faceId.reply;
      const body = objectBody(context, false);
      if (!body.ok) return body.reply;
      const timeout = limitField(body.value, 'timeoutMs', instanceOf(context));
      if (!timeout.ok) return timeout.reply;
      const result = await drain.value(faceId.value, timeout.value === undefined ? {} : { timeoutMs: timeout.value });
      if (result === null) return absent('face', faceId.value, instanceOf(context));
      return { body: result };
    },
  },
  {
    id: 'C-09',
    capability: 'faces.restart',
    handle: async (context, ports) => {
      const restart = requireMember(ports.faces?.restart, 'faces.restart', instanceOf(context));
      if (!restart.ok) return restart.reply;
      const faceId = pathParameter(context, 'faceId');
      if (!faceId.ok) return faceId.reply;
      const result = await restart.value(faceId.value);
      if (result === null) return absent('face', faceId.value, instanceOf(context));
      return { body: result };
    },
  },
  {
    id: 'C-10',
    capability: 'faces.reload',
    handle: async (context, ports) => {
      const reload = requireMember(ports.faces?.reload, 'faces.reload', instanceOf(context));
      if (!reload.ok) return reload.reply;
      const faceId = pathParameter(context, 'faceId');
      if (!faceId.ok) return faceId.reply;
      const result = await reload.value(faceId.value);
      if (result === null) return absent('face', faceId.value, instanceOf(context));
      return { body: result };
    },
  },
  {
    id: 'C-11',
    capability: 'cluster.groups',
    handle: async (context, ports) => {
      const groups = requireMember(ports.cluster?.groups, 'cluster.groups', instanceOf(context));
      if (!groups.ok) return groups.reply;
      return { body: await groups.value() };
    },
  },
  {
    id: 'C-12',
    capability: 'cluster.group',
    handle: async (context, ports) => {
      const group = requireMember(ports.cluster?.group, 'cluster.group', instanceOf(context));
      if (!group.ok) return group.reply;
      const groupId = pathParameter(context, 'groupId');
      if (!groupId.ok) return groupId.reply;
      const detail = await group.value(groupId.value);
      if (detail === null) return absent('group', groupId.value, instanceOf(context));
      return { body: detail };
    },
  },
  {
    id: 'C-13',
    capability: 'cluster.leader',
    handle: async (context, ports) => {
      const leader = requireMember(ports.cluster?.leader, 'cluster.leader', instanceOf(context));
      if (!leader.ok) return leader.reply;
      const groupId = pathParameter(context, 'groupId');
      if (!groupId.ok) return groupId.reply;
      const info = await leader.value(groupId.value);
      if (info === null) return absent('group', groupId.value, instanceOf(context));
      return { body: info };
    },
  },
  {
    id: 'C-14',
    capability: 'cluster.replicas',
    handle: async (context, ports) => {
      const replicas = requireMember(ports.cluster?.replicas, 'cluster.replicas', instanceOf(context));
      if (!replicas.ok) return replicas.reply;
      return { body: await replicas.value() };
    },
  },
  {
    id: 'C-15',
    capability: 'cluster.checkpoint',
    handle: async (context, ports) => {
      const checkpoint = requireMember(ports.cluster?.checkpoint, 'cluster.checkpoint', instanceOf(context));
      if (!checkpoint.ok) return checkpoint.reply;
      const body = objectBody(context, false);
      if (!body.ok) return body.reply;
      const groupId = body.value['groupId'];
      if (groupId !== undefined && (typeof groupId !== 'string' || groupId.length === 0)) {
        return malformed('"groupId" must be a non-empty string', instanceOf(context));
      }
      const report = typeof groupId === 'string' ? await checkpoint.value(groupId) : await checkpoint.value(undefined);
      if (report === null) return absent('group', String(groupId), instanceOf(context));
      return { body: report };
    },
  },
  {
    id: 'C-16',
    capability: 'cluster.positions',
    handle: async (context, ports) => {
      const positions = requireMember(ports.cluster?.positions, 'cluster.positions', instanceOf(context));
      if (!positions.ok) return positions.reply;
      return { body: await positions.value() };
    },
  },
  {
    id: 'C-17',
    capability: 'cluster.injectPartition',
    handle: async (context, ports) => {
      const inject = requireMember(ports.cluster?.injectPartition, 'cluster.injectPartition', instanceOf(context));
      if (!inject.ok) return inject.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const groupId = stringField(body.value, 'groupId', instance);
      if (!groupId.ok) return groupId.reply;
      const targets = stringArrayField(body.value, 'targets', instance);
      if (!targets.ok) return targets.reply;
      const duration = limitField(body.value, 'durationMs', instance);
      if (!duration.ok) return duration.reply;
      const request =
        duration.value === undefined
          ? { groupId: groupId.value, targets: targets.value }
          : { groupId: groupId.value, targets: targets.value, durationMs: duration.value };
      return { body: await inject.value(request) };
    },
  },
  {
    id: 'C-18',
    capability: 'cluster.removePartition',
    handle: async (context, ports) => {
      const remove = requireMember(ports.cluster?.removePartition, 'cluster.removePartition', instanceOf(context));
      if (!remove.ok) return remove.reply;
      const partitionId = pathParameter(context, 'partitionId');
      if (!partitionId.ok) return partitionId.reply;
      const removed = await remove.value(partitionId.value);
      if (!removed) return absent('partition', partitionId.value, instanceOf(context));
      return { body: { removed } };
    },
  },
  {
    id: 'C-19',
    capability: 'cluster.verifyLinearizability',
    handle: async (context, ports) => {
      const verify = requireMember(
        ports.cluster?.verifyLinearizability,
        'cluster.verifyLinearizability',
        instanceOf(context),
      );
      if (!verify.ok) return verify.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const history = body.value['history'];
      if (!Array.isArray(history)) return malformed('"history" must be an array of operations', instance);
      const negative = body.value['negative'];
      if (negative !== undefined && !Array.isArray(negative)) {
        return malformed('"negative" must be an array of operations', instance);
      }
      const input: LinearizabilityInput =
        negative === undefined ? { history } : { history, negative: negative as readonly unknown[] };
      return { body: await verify.value(input) };
    },
  },
  {
    id: 'C-20',
    capability: 'cluster.verifySnapshot',
    handle: async (context, ports) => {
      const verify = requireMember(ports.cluster?.verifySnapshot, 'cluster.verifySnapshot', instanceOf(context));
      if (!verify.ok) return verify.reply;
      return { body: await verify.value() };
    },
  },
  {
    id: 'C-21',
    capability: 'cluster.verifyBurst',
    handle: async (context, ports) => {
      const verify = requireMember(ports.cluster?.verifyBurst, 'cluster.verifyBurst', instanceOf(context));
      if (!verify.ok) return verify.reply;
      const body = objectBody(context, false);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const operations = countField(body.value, 'operations', 1_000, instance);
      if (!operations.ok) return operations.reply;
      const concurrency = countField(body.value, 'concurrency', 64, instance);
      if (!concurrency.ok) return concurrency.reply;
      const options: BurstOptions = { operations: operations.value, concurrency: concurrency.value };
      return { body: await verify.value(options) };
    },
  },
  {
    id: 'C-22',
    capability: 'cluster.verifyPersistence',
    handle: async (context, ports) => {
      const verify = requireMember(ports.cluster?.verifyPersistence, 'cluster.verifyPersistence', instanceOf(context));
      if (!verify.ok) return verify.reply;
      const body = objectBody(context, false);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const commits = countField(body.value, 'commits', 200, instance);
      if (!commits.ok) return commits.reply;
      const checkpoints = countField(body.value, 'checkpoints', 5, instance);
      if (!checkpoints.ok) return checkpoints.reply;
      const options: PersistenceOptions = { commits: commits.value, checkpoints: checkpoints.value };
      return { body: await verify.value(options) };
    },
  },
  {
    id: 'C-23',
    capability: 'federation.status',
    handle: async (context, ports) => {
      const status = requireMember(ports.federation?.status, 'federation.status', instanceOf(context));
      if (!status.ok) return status.reply;
      const report = await status.value();
      if (report === null) return notReady('federation', instanceOf(context));
      return { body: report };
    },
  },
  {
    id: 'C-24',
    capability: 'federation.positions',
    handle: async (context, ports) => {
      const positions = requireMember(ports.federation?.positions, 'federation.positions', instanceOf(context));
      if (!positions.ok) return positions.reply;
      const report = await positions.value();
      if (report === null) return notReady('federation', instanceOf(context));
      return { body: report };
    },
  },
  {
    id: 'C-25',
    capability: 'federation.sweep',
    handle: async (context, ports) => {
      const sweep = requireMember(ports.federation?.sweep, 'federation.sweep', instanceOf(context));
      if (!sweep.ok) return sweep.reply;
      const report = await sweep.value();
      if (report === null) return notReady('federation', instanceOf(context));
      return { body: report };
    },
  },
  {
    id: 'C-26',
    capability: 'federation.verifyConvergence',
    handle: async (context, ports) => {
      const verify = requireMember(
        ports.federation?.verifyConvergence,
        'federation.verifyConvergence',
        instanceOf(context),
      );
      if (!verify.ok) return verify.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const left = stringField(body.value, 'left', instance);
      if (!left.ok) return left.reply;
      const right = stringField(body.value, 'right', instance);
      if (!right.ok) return right.reply;
      const report = await verify.value(left.value, right.value);
      if (report === null) return notReady('federation', instance);
      return { body: report };
    },
  },
  {
    id: 'C-27',
    capability: 'errors.catalogue',
    handle: async (context, ports) => {
      const catalogue = requireMember(ports.errors?.catalogue, 'errors.catalogue', instanceOf(context));
      if (!catalogue.ok) return catalogue.reply;
      return { body: await catalogue.value() };
    },
  },
  {
    id: 'C-29',
    capability: 'audit.events',
    handle: async (context, ports) => {
      const events = requireMember(ports.audit?.events, 'audit.events', instanceOf(context));
      if (!events.ok) return events.reply;
      const instance = instanceOf(context);
      const query: { cursor?: string; tenant?: string; limit?: number } = {};
      const cursor = context.query['cursor'];
      if (cursor !== undefined) {
        if (cursor.length === 0) return malformed('"cursor" must not be empty', instance);
        query.cursor = cursor;
      }
      const tenant = context.query['tenant'];
      if (tenant !== undefined) {
        if (tenant.length === 0) return malformed('"tenant" must not be empty', instance);
        query.tenant = tenant;
      }
      const limit = context.query['limit'];
      if (limit !== undefined) {
        if (!/^[0-9]+$/.test(limit)) return malformed('"limit" must be a non-negative integer', instance);
        query.limit = Number(limit);
      }
      return { body: await events.value(query satisfies AuditQuery) };
    },
  },
  {
    id: 'C-30',
    capability: 'policies.list',
    handle: async (context, ports) => {
      const list = requireMember(ports.policies?.list, 'policies.list', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-31',
    capability: 'policies.put',
    handle: async (context, ports) => {
      const put = requireMember(ports.policies?.put, 'policies.put', instanceOf(context));
      if (!put.ok) return put.reply;
      const viewId = pathParameter(context, 'viewId');
      if (!viewId.ok) return viewId.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const columns = stringArrayField(body.value, 'columns', instance);
      if (!columns.ok) return columns.reply;
      const policy = body.value['policy'];
      if (!isRecord(policy)) return malformed('"policy" must be a JSON object', instance);
      const view: ViewPolicy = { viewId: viewId.value, columns: columns.value, policy };
      return { body: await put.value(viewId.value, view) };
    },
  },
  {
    id: 'C-32',
    capability: 'quotas.list',
    handle: async (context, ports) => {
      const list = requireMember(ports.quotas?.list, 'quotas.list', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-33',
    capability: 'quotas.put',
    handle: async (context, ports) => {
      const put = requireMember(ports.quotas?.put, 'quotas.put', instanceOf(context));
      if (!put.ok) return put.reply;
      const scope = pathParameter(context, 'scope');
      if (!scope.ok) return scope.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const concurrency = limitField(body.value, 'concurrency', instance);
      if (!concurrency.ok) return concurrency.reply;
      const rows = limitField(body.value, 'rows', instance);
      if (!rows.ok) return rows.reply;
      const bytes = limitField(body.value, 'bytes', instance);
      if (!bytes.ok) return bytes.reply;
      if (concurrency.value === undefined || rows.value === undefined || bytes.value === undefined) {
        return malformed('"concurrency", "rows" and "bytes" are all required', instance);
      }
      const limits: QuotaLimits = { concurrency: concurrency.value, rows: rows.value, bytes: bytes.value };
      return { body: await put.value(scope.value, limits) };
    },
  },
  {
    id: 'C-34',
    capability: 'experiments.start',
    handle: async (context, ports) => {
      const start = requireMember(ports.experiments?.start, 'experiments.start', instanceOf(context));
      if (!start.ok) return start.reply;
      const body = objectBody(context, false);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const suite = body.value['suite'];
      if (suite !== undefined && (typeof suite !== 'string' || suite.length === 0)) {
        return malformed('"suite" must be a non-empty string', instance);
      }
      const seed = body.value['seed'];
      if (seed !== undefined && (typeof seed !== 'number' || !Number.isInteger(seed))) {
        return malformed('"seed" must be an integer', instance);
      }
      const request: { suite?: string; seed?: number } = {};
      if (typeof suite === 'string') request.suite = suite;
      if (typeof seed === 'number') request.seed = seed;
      return { body: await start.value(request) };
    },
  },
  {
    id: 'C-35',
    capability: 'experiments.get',
    handle: async (context, ports) => {
      const get = requireMember(ports.experiments?.get, 'experiments.get', instanceOf(context));
      if (!get.ok) return get.reply;
      const runId = pathParameter(context, 'runId');
      if (!runId.ok) return runId.reply;
      const report = await get.value(runId.value);
      if (report === null) return absent('experiment run', runId.value, instanceOf(context));
      return { body: report };
    },
  },
  {
    id: 'C-37',
    capability: 'contracts.contracts',
    handle: async (context, ports) => {
      const list = requireMember(ports.contracts?.contracts, 'contracts.contracts', instanceOf(context));
      if (!list.ok) return list.reply;
      const instance = instanceOf(context);
      const contractId = context.query['contractId'];
      if (contractId !== undefined && contractId.length === 0) {
        return malformed('"contractId" must be a non-empty string', instance);
      }
      const rows = await list.value(contractId === undefined ? {} : { contractId });
      // A named contract that no row describes is absent, not an empty answer: the two
      // send an operator to different places, and a page that cannot tell them apart
      // makes a deployment that never declared a contract look like one that is new.
      if (contractId !== undefined && rows.length === 0) return absent('contract', contractId, instance);
      return { body: rows };
    },
  },
  {
    id: 'C-38',
    capability: 'contracts.extensions',
    handle: async (context, ports) => {
      const list = requireMember(ports.contracts?.extensions, 'contracts.extensions', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-39',
    capability: 'contracts.implementations',
    handle: async (context, ports) => {
      const list = requireMember(ports.contracts?.implementations, 'contracts.implementations', instanceOf(context));
      if (!list.ok) return list.reply;
      const instance = instanceOf(context);
      const token = context.query['token'];
      if (token !== undefined && token.length === 0) {
        return malformed('"token" must be a non-empty string', instance);
      }
      const rows = await list.value(token === undefined ? {} : { token });
      if (token !== undefined && rows.length === 0) return absent('interface token', token, instance);
      return { body: rows };
    },
  },
  {
    id: 'C-40',
    capability: 'contracts.decisions',
    handle: async (context, ports) => {
      const read = requireMember(ports.contracts?.decisions, 'contracts.decisions', instanceOf(context));
      if (!read.ok) return read.reply;
      const instance = instanceOf(context);
      const limit = queryInteger(context, 'limit', instance);
      if (!limit.ok) return limit.reply;
      const since = queryInteger(context, 'since', instance);
      if (!since.ok) return since.reply;
      if (limit.value !== undefined && limit.value < 1) {
        return malformed('"limit" must be a positive integer', instance);
      }
      if (since.value !== undefined && since.value < 0) {
        return malformed('"since" must be a non-negative integer', instance);
      }
      const query: { limit?: number; since?: number } = {};
      if (limit.value !== undefined) query.limit = limit.value;
      if (since.value !== undefined) query.since = since.value;
      return { body: await read.value(query) };
    },
  },
  {
    id: 'C-41',
    capability: 'contracts.usage',
    handle: async (context, ports) => {
      const list = requireMember(ports.contracts?.usage, 'contracts.usage', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-42',
    capability: 'contracts.warnings',
    handle: async (context, ports) => {
      const list = requireMember(ports.contracts?.warnings, 'contracts.warnings', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-43',
    capability: 'tenants.list',
    handle: async (context, ports) => {
      const list = requireMember(ports.tenants?.list, 'tenants.list', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-44',
    capability: 'tenants.tenant',
    handle: async (context, ports) => {
      const describe = requireMember(ports.tenants?.tenant, 'tenants.tenant', instanceOf(context));
      if (!describe.ok) return describe.reply;
      const tenantId = pathParameter(context, 'tenantId');
      if (!tenantId.ok) return tenantId.reply;
      const detail = await describe.value(tenantId.value);
      if (detail === null) return absent('tenant', tenantId.value, instanceOf(context));
      return { body: detail };
    },
  },
  {
    id: 'C-45',
    capability: 'tenants.resources',
    handle: async (context, ports) => {
      const list = requireMember(ports.tenants?.resources, 'tenants.resources', instanceOf(context));
      if (!list.ok) return list.reply;
      const tenantId = pathParameter(context, 'tenantId');
      if (!tenantId.ok) return tenantId.reply;
      const instance = instanceOf(context);
      const query: { type?: string; status?: string } = {};
      const type = context.query['type'];
      if (type !== undefined) {
        if (type.length === 0) return malformed('"type" must not be empty', instance);
        query.type = type;
      }
      const status = context.query['status'];
      if (status !== undefined) {
        if (status.length === 0) return malformed('"status" must not be empty', instance);
        query.status = status;
      }
      const resources = await list.value(tenantId.value);
      if (resources === null) return absent('tenant', tenantId.value, instance);
      return { body: selectTenantResources(resources, query satisfies TenantResourceQuery) };
    },
  },
  {
    id: 'C-46',
    capability: 'tenants.resource',
    handle: async (context, ports) => {
      const describe = requireMember(ports.tenants?.resource, 'tenants.resource', instanceOf(context));
      if (!describe.ok) return describe.reply;
      const tenantId = pathParameter(context, 'tenantId');
      if (!tenantId.ok) return tenantId.reply;
      const resourceId = pathParameter(context, 'resourceId');
      if (!resourceId.ok) return resourceId.reply;
      const resource = await describe.value(tenantId.value, resourceId.value);
      if (resource === null) {
        return refuse(
          'E_NOT_FOUND',
          404,
          `no resource named "${resourceId.value}" is known to tenant "${tenantId.value}"`,
          instanceOf(context),
        );
      }
      return { body: resource };
    },
  },
  {
    id: 'C-47',
    capability: 'extensions.upgrade',
    handle: async (context, ports) => {
      const upgrade = requireMember(ports.extensions?.upgrade, 'extensions.upgrade', instanceOf(context));
      if (!upgrade.ok) return upgrade.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const version = stringField(body.value, 'version', instance);
      if (!version.ok) return version.reply;
      const timeout = limitField(body.value, 'retireTimeoutMs', instance);
      if (!timeout.ok) return timeout.reply;
      const outcome = await upgrade.value(slotId.value, {
        version: version.value,
        ...(timeout.value === undefined ? {} : { retireTimeoutMs: timeout.value }),
      });
      if (outcome === null) return absent('extension slot', slotId.value, instance);
      return { body: outcome };
    },
  },
  {
    id: 'C-48',
    capability: 'extensions.rollback',
    handle: async (context, ports) => {
      const rollback = requireMember(ports.extensions?.rollback, 'extensions.rollback', instanceOf(context));
      if (!rollback.ok) return rollback.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const outcome = await rollback.value(slotId.value);
      if (outcome === null) return absent('extension slot', slotId.value, instanceOf(context));
      return { body: outcome };
    },
  },
  {
    id: 'C-49',
    capability: 'upgrades.start',
    handle: async (context, ports) => {
      const start = requireMember(ports.upgrades?.start, 'upgrades.start', instanceOf(context));
      if (!start.ok) return start.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const id = stringField(body.value, 'id', instance);
      if (!id.ok) return id.reply;
      const name = stringField(body.value, 'name', instance);
      if (!name.ok) return name.reply;
      const targetVersion = stringField(body.value, 'targetVersion', instance);
      if (!targetVersion.ok) return targetVersion.reply;
      const nodes = stringArrayField(body.value, 'nodes', instance);
      if (!nodes.ok) return nodes.reply;
      const batchStrategy = stringField(body.value, 'batchStrategy', instance);
      if (!batchStrategy.ok) return batchStrategy.reply;
      const rollbackTrigger = stringField(body.value, 'rollbackTrigger', instance);
      if (!rollbackTrigger.ok) return rollbackTrigger.reply;
      const healthCheckNames = stringArrayField(body.value, 'healthCheckNames', instance);
      if (!healthCheckNames.ok) return healthCheckNames.reply;
      // Zero is the absent sentinel: `countField` refuses zero in the body, so a
      // successful parse can only carry a positive size or the fallback.
      const batchSize = countField(body.value, 'batchSize', 0, instance);
      if (!batchSize.ok) return batchSize.reply;
      const maxDuration = limitField(body.value, 'maxDurationMs', instance);
      if (!maxDuration.ok) return maxDuration.reply;
      const allowInfeasible = body.value['allowInfeasible'];
      if (allowInfeasible !== undefined && typeof allowInfeasible !== 'boolean') {
        return malformed('"allowInfeasible" must be a boolean', instance);
      }
      const plan: RollingUpgradePlan = {
        ...(body.value as unknown as RollingUpgradePlan),
        id: id.value,
        name: name.value,
        targetVersion: targetVersion.value,
        nodes: [...nodes.value],
        batchStrategy: batchStrategy.value as RollingUpgradePlan['batchStrategy'],
        rollbackTrigger: rollbackTrigger.value as RollingUpgradePlan['rollbackTrigger'],
        healthCheckNames: [...healthCheckNames.value],
        ...(batchSize.value === 0 ? {} : { batchSize: batchSize.value }),
        ...(maxDuration.value === undefined ? {} : { maxDurationMs: maxDuration.value }),
        ...(allowInfeasible === undefined ? {} : { allowInfeasible }),
      };
      return { body: await start.value(plan) };
    },
  },
  {
    id: 'C-50',
    capability: 'upgrades.status',
    handle: async (context, ports) => {
      const status = requireMember(ports.upgrades?.status, 'upgrades.status', instanceOf(context));
      if (!status.ok) return status.reply;
      const planId = pathParameter(context, 'planId');
      if (!planId.ok) return planId.reply;
      const snapshot = await status.value(planId.value);
      if (snapshot === null) return absent('rolling upgrade', planId.value, instanceOf(context));
      return { body: snapshot };
    },
  },
  {
    id: 'C-51',
    capability: 'upgrades.pause',
    handle: async (context, ports) => {
      const pause = requireMember(ports.upgrades?.pause, 'upgrades.pause', instanceOf(context));
      if (!pause.ok) return pause.reply;
      const planId = pathParameter(context, 'planId');
      if (!planId.ok) return planId.reply;
      const snapshot = await pause.value(planId.value);
      if (snapshot === null) return absent('rolling upgrade', planId.value, instanceOf(context));
      return { body: snapshot };
    },
  },
  {
    id: 'C-52',
    capability: 'upgrades.resume',
    handle: async (context, ports) => {
      const resume = requireMember(ports.upgrades?.resume, 'upgrades.resume', instanceOf(context));
      if (!resume.ok) return resume.reply;
      const planId = pathParameter(context, 'planId');
      if (!planId.ok) return planId.reply;
      const snapshot = await resume.value(planId.value);
      if (snapshot === null) return absent('rolling upgrade', planId.value, instanceOf(context));
      return { body: snapshot };
    },
  },
  {
    id: 'C-53',
    capability: 'upgrades.rollback',
    handle: async (context, ports) => {
      const rollback = requireMember(ports.upgrades?.rollback, 'upgrades.rollback', instanceOf(context));
      if (!rollback.ok) return rollback.reply;
      const planId = pathParameter(context, 'planId');
      if (!planId.ok) return planId.reply;
      const snapshot = await rollback.value(planId.value);
      if (snapshot === null) return absent('rolling upgrade', planId.value, instanceOf(context));
      return { body: snapshot };
    },
  },
  {
    id: 'C-54',
    capability: 'extensionLifecycle.list',
    handle: async (context, ports) => {
      const list = requireMember(ports.extensionLifecycle?.list, 'extensionLifecycle.list', instanceOf(context));
      if (!list.ok) return list.reply;
      return { body: await list.value() };
    },
  },
  {
    id: 'C-55',
    capability: 'extensionLifecycle.get',
    handle: async (context, ports) => {
      const get = requireMember(ports.extensionLifecycle?.get, 'extensionLifecycle.get', instanceOf(context));
      if (!get.ok) return get.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const snapshot = await get.value(slotId.value);
      if (snapshot === null) return absent('extension slot', slotId.value, instanceOf(context));
      return { body: snapshot };
    },
  },
  {
    id: 'C-56',
    capability: 'extensionLifecycle.install',
    handle: async (context, ports) => {
      const install = requireMember(
        ports.extensionLifecycle?.install,
        'extensionLifecycle.install',
        instanceOf(context),
      );
      if (!install.ok) return install.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const version = stringField(body.value, 'version', instance);
      if (!version.ok) return version.reply;
      const packageName = optionalStringField(body.value, 'packageName', instance);
      if (!packageName.ok) return packageName.reply;
      const registry = optionalStringField(body.value, 'registry', instance);
      if (!registry.ok) return registry.reply;
      const entry = optionalStringField(body.value, 'entry', instance);
      if (!entry.ok) return entry.reply;
      const snapshot = await install.value(slotId.value, {
        version: version.value,
        ...(packageName.value === undefined ? {} : { packageName: packageName.value }),
        ...(registry.value === undefined ? {} : { registry: registry.value }),
        ...(entry.value === undefined ? {} : { entry: entry.value }),
      });
      if (snapshot === null) return absent('extension slot', slotId.value, instance);
      return { body: snapshot };
    },
  },
  {
    id: 'C-57',
    capability: 'extensionLifecycle.load',
    handle: (context, ports) => actionOnVersion(context, ports.extensionLifecycle?.load, 'extensionLifecycle.load'),
  },
  {
    id: 'C-58',
    capability: 'extensionLifecycle.start',
    handle: (context, ports) => actionOnVersion(context, ports.extensionLifecycle?.start, 'extensionLifecycle.start'),
  },
  {
    id: 'C-59',
    capability: 'extensionLifecycle.stop',
    handle: (context, ports) => actionOnVersion(context, ports.extensionLifecycle?.stop, 'extensionLifecycle.stop'),
  },
  {
    id: 'C-60',
    capability: 'extensionLifecycle.unload',
    handle: (context, ports) => actionOnVersion(context, ports.extensionLifecycle?.unload, 'extensionLifecycle.unload'),
  },
  {
    id: 'C-61',
    capability: 'extensionLifecycle.restart',
    handle: async (context, ports) => {
      const restart = requireMember(
        ports.extensionLifecycle?.restart,
        'extensionLifecycle.restart',
        instanceOf(context),
      );
      if (!restart.ok) return restart.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const body = objectBody(context, false);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const version = optionalStringField(body.value, 'version', instance);
      if (!version.ok) return version.reply;
      const snapshot = await restart.value(slotId.value, version.value);
      if (snapshot === null) return absent('extension slot', slotId.value, instance);
      return { body: snapshot };
    },
  },
  {
    id: 'C-62',
    capability: 'extensionLifecycle.uninstall',
    handle: (context, ports) =>
      actionOnVersion(context, ports.extensionLifecycle?.uninstall, 'extensionLifecycle.uninstall'),
  },
  {
    id: 'C-63',
    capability: 'extensionLifecycle.rollingUpdate',
    handle: async (context, ports) => {
      const rollingUpdate = requireMember(
        ports.extensionLifecycle?.rollingUpdate,
        'extensionLifecycle.rollingUpdate',
        instanceOf(context),
      );
      if (!rollingUpdate.ok) return rollingUpdate.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const version = stringField(body.value, 'version', instance);
      if (!version.ok) return version.reply;
      const nodes = stringArrayField(body.value, 'nodes', instance);
      if (!nodes.ok) return nodes.reply;
      const policyValue = body.value['policy'];
      if (policyValue !== undefined && policyValue !== 'all' && policyValue !== 'quorum') {
        return malformed('"policy" must be "all" or "quorum"', instance);
      }
      const packageName = optionalStringField(body.value, 'packageName', instance);
      if (!packageName.ok) return packageName.reply;
      const registry = optionalStringField(body.value, 'registry', instance);
      if (!registry.ok) return registry.reply;
      const entry = optionalStringField(body.value, 'entry', instance);
      if (!entry.ok) return entry.reply;
      const outcome = await rollingUpdate.value(slotId.value, {
        version: version.value,
        nodes: [...nodes.value],
        ...(policyValue === undefined ? {} : { policy: policyValue }),
        ...(packageName.value === undefined ? {} : { packageName: packageName.value }),
        ...(registry.value === undefined ? {} : { registry: registry.value }),
        ...(entry.value === undefined ? {} : { entry: entry.value }),
      });
      if (outcome === null) return absent('extension slot', slotId.value, instance);
      return { body: outcome };
    },
  },
  {
    id: 'C-64',
    capability: 'extensionLifecycle.rollouts',
    handle: async (context, ports) => {
      const rollouts = requireMember(
        ports.extensionLifecycle?.rollouts,
        'extensionLifecycle.rollouts',
        instanceOf(context),
      );
      if (!rollouts.ok) return rollouts.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const entries = await rollouts.value(slotId.value);
      if (entries === null) return absent('extension slot', slotId.value, instanceOf(context));
      return { body: entries };
    },
  },
  {
    id: 'C-65',
    capability: 'extensionLifecycle.rollout',
    handle: async (context, ports) => {
      const rollout = requireMember(
        ports.extensionLifecycle?.rollout,
        'extensionLifecycle.rollout',
        instanceOf(context),
      );
      if (!rollout.ok) return rollout.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const version = pathParameter(context, 'version');
      if (!version.ok) return version.reply;
      const verdict = await rollout.value(slotId.value, version.value);
      if (verdict === null) return absent('extension rollout', `${slotId.value}@${version.value}`, instanceOf(context));
      return { body: verdict };
    },
  },
  {
    id: 'C-66',
    capability: 'extensionLifecycle.reportRollout',
    handle: async (context, ports) => {
      const report = requireMember(
        ports.extensionLifecycle?.reportRollout,
        'extensionLifecycle.reportRollout',
        instanceOf(context),
      );
      if (!report.ok) return report.reply;
      const slotId = pathParameter(context, 'slotId');
      if (!slotId.ok) return slotId.reply;
      const version = pathParameter(context, 'version');
      if (!version.ok) return version.reply;
      const body = objectBody(context, true);
      if (!body.ok) return body.reply;
      const instance = instanceOf(context);
      const nodeId = stringField(body.value, 'nodeId', instance);
      if (!nodeId.ok) return nodeId.reply;
      const ok = body.value['ok'];
      if (typeof ok !== 'boolean') return malformed('"ok" must be a boolean', instance);
      const reason = optionalStringField(body.value, 'reason', instance);
      if (!reason.ok) return reason.reply;
      const verdict = await report.value(slotId.value, version.value, {
        nodeId: nodeId.value,
        ok,
        ...(reason.value === undefined ? {} : { reason: reason.value }),
      });
      if (verdict === null) return absent('extension rollout', `${slotId.value}@${version.value}`, instance);
      return { body: verdict };
    },
  },
];

/**
 * Every endpoint identifier the surface implements, with the callback it needs.
 *
 * Derived from the table above, so the operator reference and the refusal text
 * cannot disagree about which port an endpoint depends on.
 */
export const CONTROL_CAPABILITIES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(ENDPOINTS.map((endpoint) => [endpoint.id, endpoint.capability])),
);

/**
 * Build the handler map for a host.
 *
 * The result is keyed by route id and is installed by `ControlServer` when the
 * host supplies ports. A host that supplies `{}` gets sixty-three handlers
 * that all refuse by name, which is the honest answer: the endpoints exist, the
 * capabilities do not.
 */
export function buildControlHandlers(ports: ControlHostPorts): Record<string, ControlHandler> {
  const handlers: Record<string, ControlHandler> = {};
  for (const endpoint of ENDPOINTS) {
    handlers[endpoint.id] = (context) => endpoint.handle(context, ports);
  }
  return handlers;
}
