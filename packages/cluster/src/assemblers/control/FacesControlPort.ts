/**
 * C-06 … C-10, bound to whatever the host actually owns.
 *
 * A face is a process, and a process cannot restart itself. That is the fact this
 * module is built around: the middleware can describe, drain and reload the faces
 * it holds, but a restart needs a supervisor that can end a process and start
 * another, so `restart` is a callback the host supplies or an endpoint that is
 * absent. Reporting `E_CAPABILITY_GAP` for a restart this process cannot perform is
 * a better answer than a restart that returns a pid it never changed.
 *
 * The absent case follows the same rule as the cluster port: a member the host did
 * not supply is missing from the port, so the control plane refuses it by name
 * instead of calling a callback that would have to invent an answer.
 */

import type {
  FaceDetail,
  FaceDrain,
  FaceReload,
  FaceRestart,
  FaceSummary,
  FacesPort,
} from '@agentix-e/db-node/control';

import type { FaceStats, FrameFace } from '../../edge/face.js';

/** What a host must be able to answer for the read half, and may for the rest. */
export interface FaceControlOptions {
  /** Every face this node owns. An empty list is a valid answer. */
  readonly faces: () => readonly FaceSummary[] | Promise<readonly FaceSummary[]>;
  /** One face, or `null` when this node owns no face by that name. */
  readonly describe: (faceId: string) => FaceDetail | null | Promise<FaceDetail | null>;
  /** Stop admitting and finish what is in flight. `null` for an unknown face. */
  readonly drain?: (
    faceId: string,
    options: { readonly timeoutMs?: number },
  ) => FaceDrain | null | Promise<FaceDrain | null>;
  /** End the face's process and start another. Only a supervisor can answer. */
  readonly restart?: (faceId: string) => FaceRestart | null | Promise<FaceRestart | null>;
  /** Reload one face in place. `null` for an unknown face. */
  readonly reload?: (faceId: string) => FaceReload | null | Promise<FaceReload | null>;
}

/**
 * Assemble the five endpoints from the callbacks a host can really answer.
 *
 * Nothing is defaulted. A host that cannot drain omits `drain` and the endpoint
 * reports a capability gap; a host that drains by closing the listener and calling
 * that a drain would be reported as having drained, which is the failure mode this
 * signature cannot prevent — but the field it returns (`inFlight`, `queueDepth`) is
 * what an operator checks, and a face that closed with work in flight reports
 * `drained: false`.
 */
export function facesControlPort(options: FaceControlOptions): FacesPort {
  const port: FacesPort = {
    list: () => options.faces(),
    describe: (faceId) => options.describe(faceId),
  };
  return {
    ...port,
    ...(options.drain === undefined
      ? {}
      : { drain: (faceId: string, drain: { timeoutMs?: number }) => options.drain!(faceId, drain) }),
    ...(options.restart === undefined ? {} : { restart: (faceId: string) => options.restart!(faceId) }),
    ...(options.reload === undefined ? {} : { reload: (faceId: string) => options.reload!(faceId) }),
  };
}

/** What one in-process face needs to be reported through the control surface. */
export interface FrameFaceRegistration {
  /** The name operators use. It is the host's vocabulary, not the face's. */
  readonly faceId: string;
  readonly face: FrameFace;
  /**
   * How a reload should change the face, decided by the host.
   *
   * C-10 carries no body: the surface does not read one, so a reload names nothing
   * but the face. What "reloaded" means is deployment state — which upstream a
   * replaced state owner now answers on, which admission window the new sizing
   * asks for — and only the host holds it. The callback is asked at reload time and
   * not at construction, so it can read a configuration file that changed.
   */
  readonly next?: () => { readonly upstream?: { readonly host?: string; readonly port: number } } | null;
}

/**
 * One face, summarised the way C-06 lists it.
 *
 * The stats are passed in rather than read here, so a caller that needs more than
 * the summary — C-02 also reports the queue — describes one instant with one read of
 * the face. Two calls to `stats()` around a request that lands between them produce a
 * list and a queue that disagree, and the disagreement is a report about the observer
 * rather than about the face.
 */
export function frameFaceSummary(faceId: string, stats: FaceStats): FaceSummary {
  return {
    faceId,
    codec: 'frame',
    port: stats.port === 0 ? null : stats.port,
    pid: stats.pid,
    stateKeys: [],
    // The upstream this face forwards to. A client is never redirected to a port
    // the face does not know, so this is the whole answer to "where does my
    // request go".
    currentPort: stats.upstreamPort,
    redirects: stats.redirects,
  };
}

/**
 * Report one in-process {@link FrameFace} as C-06/C-07/C-08/C-10.
 *
 * The counters come from the face itself: `maxObservedInFlight`, `queueDepth` and
 * `upstreamErrors` are observed by the object that owns the queue, not restated by
 * a supervisor that would have to guess. `restart` is deliberately not supplied —
 * a face running in this process cannot be replaced by this process.
 *
 * `stateKeys` is empty and stays empty. A face owns a queue and no application
 * state; `cachedStateEntries` on the stats is the same fact stated as a number, and
 * reporting both means a test can assert the property rather than read the source.
 */
export function frameFacePort(registration: FrameFaceRegistration): FacesPort {
  const { faceId, face, next } = registration;
  const summary = (): FaceSummary => frameFaceSummary(faceId, face.stats());

  return facesControlPort({
    faces: () => [summary()],
    describe: (requested) => {
      if (requested !== faceId) return null;
      const stats = face.stats();
      return {
        faceId,
        maxObservedInFlight: stats.maxObservedInFlight,
        queueDepth: stats.queueDepth,
        upstreamErrors: stats.upstreamErrors,
      };
    },
    drain: async (requested, options) =>
      requested === faceId ? face.drain(options.timeoutMs === undefined ? undefined : options.timeoutMs) : null,
    ...(next === undefined
      ? {}
      : {
          reload: (requested: string): FaceReload | null => {
            if (requested !== faceId) return null;
            const change = next();
            // A host with nothing to change still gets an answer: the face was
            // asked, it accepted, and nothing moved. `applied: false` is reserved
            // for a face that refused — draining or closed.
            return face.reload(change ?? {});
          },
        }),
  });
}
