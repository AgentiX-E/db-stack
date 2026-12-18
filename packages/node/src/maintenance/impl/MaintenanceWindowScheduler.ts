/**
 * D3 Maintenance Window Scheduler — production-grade window lifecycle manager.
 *
 * Features:
 *   - 5 recurrence modes: once, daily, weekly, monthly, cron
 *   - Full approval lifecycle: pending→approved→scheduled→in_progress→completed
 *   - Overlap detection with time-range conflicts
 *   - Priority-based conflict resolution (defer_lower, defer_newer, allow_both)
 *   - Emergency force-override (bypasses approval + scheduling)
 *   - Graceful pause/resume of dependent resources
 *   - Upcoming occurrence projection within time windows
 *
 * The cron grammar it schedules from lives in `cron.ts`: it is a pure function of
 * a string, it has its own tests, and it is mutated as its own module.
 *
 * @module @agentix-e/db-node/maintenance/impl
 */

import type {
  IMaintenanceScheduler,
  MaintenanceWindow,
  WindowState,
  WindowInstance,
  WindowOccurrence,
  WindowConflict,
  MaintenanceSchedulerStats,
  PausePhase,
  PauseInterval,
  PauseRequest,
  ResumeRequest,
  RecurrenceMode,
  DayOfWeek,
} from '../interfaces/IMaintenanceScheduler.js';
import { parseCron } from './cron.js';

// ── Constants ───────────────────────────────────────────────

const DAY_INDEX: Record<DayOfWeek, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * The largest delay Node's timers accept without overflowing to 1 ms.
 *
 * A pause or resume boundary months away is a normal maintenance schedule, not
 * a typo, so `_waitUntil` arms at most this many milliseconds and re-arms until
 * the boundary is reached.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Internal mutable record behind the read-only `PauseInterval` view. */
interface PauseRecord {
  readonly instanceId: string;
  readonly resources: string[];
  readonly pauseAt: number;
  readonly resumeAt: number;
  state: PausePhase;
  pausedAt?: number;
  resumedAt?: number;
}

/**
 * The most instants one projection returns — the bound that used to be a loop
 * counter.
 *
 * A range that spans years would otherwise cost a list nothing can afford, and
 * every projection here is a search rather than a computation: past a hundred
 * thousand instants the answer is "this window's occurrences are beyond what one
 * projection returns", which is what the counter said too. It is also what keeps
 * an arithmetic edit in `instantsBetween` a wrong answer rather than a run that
 * allocates tens of millions of numbers before anyone can report it.
 */
const MAX_PROJECTED_INSTANTS = 100_000;

/**
 * The instants in `[fromMs, toMs)` spaced `stepMs` apart, at most `limit` of them.
 * The default is the projection bound, so an arithmetic edit that inflates the
 * span produces a hundred thousand wrong instants — an assertion with a name —
 * rather than a list that takes longer to build than the runner waits.
 *
 * A list, not a counted loop, because that is the difference between a bound and
 * a promise. `while (cursor < toMs) { …; cursor += step }` is correct only while
 * the body keeps advancing the cursor and the update expression keeps its sign;
 * a mutation of either does not produce a wrong answer, it produces a loop no
 * timer can interrupt — JavaScript cannot preëmpt synchronous code, so the case
 * running it never reports and the mutation run records an abandoned run instead
 * of a failing test (P3-18). Here the length is arithmetic: the worst an edit can
 * do is name the wrong instants, and wrong instants are a failed assertion with a
 * name.
 *
 * `Math.ceil` of a negative or `NaN` span is `≤ 0`, which `Array.from` clamps to
 * the empty list — an inverted range needs no branch of its own.
 */
function instantsBetween(fromMs: number, toMs: number, stepMs: number, limit = MAX_PROJECTED_INSTANTS): number[] {
  const count = Math.min(Math.ceil((toMs - fromMs) / stepMs), limit);
  return Array.from({ length: count }, (_, index) => fromMs + index * stepMs);
}

/**
 * Parse a `HH:MM` start time, or `null` when the value cannot name a time of day.
 *
 * `Number('25')` is 25 rather than `NaN`, and `setUTCHours(25, 0)` rolls over to
 * 01:00 the next day, so a range check is the only thing separating a real time
 * from a typo. Without it a window described as `25:00` is silently scheduled an
 * hour nobody asked for — the failure a schedule must never have.
 *
 * Out-of-range values are malformed in exactly the way `'aa:bb'` is: the
 * projection yields no occurrences and throws nothing.
 */
function parseStartTime(value: string): { hour: number; minute: number } | null {
  const parts = value.split(':');
  const hour = Number(parts[0]);
  const minute = Number(parts[1]);
  const hourInvalid = !Number.isInteger(hour) || hour < 0 || hour > 23;
  const minuteInvalid = !Number.isInteger(minute) || minute < 0 || minute > 59;
  if (hourInvalid || minuteInvalid) return null;
  return { hour, minute };
}

/**
 * Days of the month that name a real calendar day, in `1..31`.
 *
 * `Date.UTC(year, month, 0)` is the last day of the *previous* month, so a `0`
 * entry fires a window one month early on a date the operator never named;
 * `>31` has no meaning at all. Both are dropped rather than clamped.
 */
function validDaysOfMonth(days: readonly number[]): Set<number> {
  const result = new Set<number>();
  for (const day of days) {
    const isDayOfMonth = Number.isInteger(day) && day >= 1 && day <= 31;
    if (isDayOfMonth) result.add(day);
  }
  return result;
}

// ── Scheduler ───────────────────────────────────────────────

export class MaintenanceWindowScheduler implements IMaintenanceScheduler {
  private windows = new Map<string, MaintenanceWindow>();
  private instances = new Map<string, WindowInstance>();
  private nextInstanceId = 1;
  private nextWindowIdCounter = 1;
  private conflictsDetected = 0;
  private conflictsResolved = 0;
  private pauses = new Map<string, PauseRecord>();

  // ── Window Registration ─────────────────────────────────

  registerWindow(window: MaintenanceWindow): void {
    this._validateWindow(window);
    // Ids are unique: a duplicate is refused rather than silently replacing
    // the earlier definition (docs/maintenance/api/scheduling.md). Replacing
    // an already-scheduled window would change its time, priority or approval
    // requirement without telling the operator who approved the original.
    if (this.windows.has(window.id)) {
      throw new Error(`A maintenance window with id "${window.id}" is already registered`);
    }
    this.windows.set(window.id, { ...window });
  }

  // ── Approval & Lifecycle ────────────────────────────────

  approveWindow(instanceId: string, approvedBy: string): void {
    const inst = this._getInstance(instanceId);
    if (inst.state !== 'pending') {
      throw new Error(`Cannot approve instance in state "${inst.state}"`);
    }
    inst.state = 'approved';
    inst.approvedBy = approvedBy;
    inst.approvedAt = Date.now();
  }

  cancelWindow(instanceId: string, reason: string): void {
    const inst = this._getInstance(instanceId);
    // cancelWindow terminates an occurrence that has not started. Once a run
    // is in_progress (startWindow) or force_override (forceStart), it has
    // started and an illegal transition must throw rather than record success.
    if (
      inst.state === 'completed' ||
      inst.state === 'cancelled' ||
      inst.state === 'in_progress' ||
      inst.state === 'force_override'
    ) {
      throw new Error(`Cannot cancel instance in state "${inst.state}"`);
    }
    inst.state = 'cancelled';
    inst.error = reason;
    inst.actualEnd = Date.now();
  }

  /**
   * Move an approved or scheduled instance into `in_progress`.
   *
   * `WindowState` has declared `in_progress` since the scheduler was written and
   * `getStats().activeWindows` counts it, but no code path could produce it: a
   * running maintenance window and one still waiting to start were both reported
   * as `scheduled`. The executor calls this when it begins a run, so the
   * difference between "queued" and "running" is visible to `getStats()` and to
   * anything reading `getInstanceState()`.
   *
   * A `pending` instance is refused. `requiresApproval` exists so that a human
   * decides before the database is taken offline; starting the run without that
   * decision would make the flag advisory.
   */
  startWindow(instanceId: string): WindowInstance {
    const inst = this._getInstance(instanceId);
    const isStartable = inst.state === 'scheduled' || inst.state === 'approved';
    if (!isStartable) {
      throw new Error(`Cannot start instance in state "${inst.state}"`);
    }
    inst.state = 'in_progress';
    inst.actualStart = Date.now();
    return { ...inst };
  }

  /**
   * Record a successful outcome for an instance.
   *
   * `WindowInstanceState` documents `completed` and `actualEnd`, and
   * `getStats()` reports `completedInstances`, but nothing could ever set that
   * state — the counters were unreachable. The executor calls this when a
   * maintenance window finishes.
   */
  completeWindow(instanceId: string): WindowInstance {
    return this._finishInstance(instanceId, 'completed');
  }

  /**
   * Record a failed outcome for an instance.
   *
   * The failure reason is kept on the instance so `getInstanceState()` can
   * surface why a window did not finish, and `getStats().failedInstances`
   * reflects reality.
   */
  failWindow(instanceId: string, reason: string): WindowInstance {
    return this._finishInstance(instanceId, 'failed', reason);
  }

  /** Shared terminal transition for `completeWindow` / `failWindow`. */
  private _finishInstance(instanceId: string, state: 'completed' | 'failed', reason?: string): WindowInstance {
    const inst = this._getInstance(instanceId);
    if (inst.state === 'completed' || inst.state === 'failed') {
      throw new Error(`Cannot finish instance in state "${inst.state}"`);
    }
    if (inst.state === 'cancelled') {
      throw new Error(`Cannot finish instance in state "${inst.state}"`);
    }
    inst.state = state;
    inst.actualEnd = Date.now();
    if (reason !== undefined) inst.error = reason;
    return { ...inst };
  }

  forceStart(windowId: string): WindowInstance {
    const win = this._getWindow(windowId);
    const now = Date.now();
    const instance: WindowInstance = {
      id: this._nextInstanceId(),
      windowId: win.id,
      state: 'force_override',
      scheduledStart: now,
      scheduledEnd: win.maxDurationMin > 0 ? now + win.maxDurationMin * MINUTE_MS : now + HOUR_MS,
      actualStart: now,
    };
    this.instances.set(instance.id, instance);
    return { ...instance };
  }

  // ── Occurrence Projection ────────────────────────────────

  getUpcomingOccurrences(fromMs: number, toMs: number): WindowOccurrence[] {
    const results: WindowOccurrence[] = [];

    for (const win of this.windows.values()) {
      const occs = this._projectOccurrences(win, fromMs, toMs);
      for (const occ of occs) {
        results.push(occ);
      }
    }

    // Sort by start time
    results.sort((a, b) => a.start - b.start);
    return results;
  }

  // ── Conflict Detection ───────────────────────────────────

  checkConflict(a: WindowOccurrence, b: WindowOccurrence): WindowConflict {
    // An occurrence cannot overlap itself. Identity is the instance, not the
    // window: two different instances of one window are two runs of the same
    // maintenance on the same targets, and a window whose duration exceeds its
    // period produces exactly that. Reporting "coexist" for them — which is
    // what comparing window ids did before iteration 27 — hid the one overlap
    // the scheduler can still prevent.
    if (a.instanceId === b.instanceId) {
      return {
        hasConflict: false,
        conflictingWindowIds: [],
        conflictingSides: [],
        description: 'Same instance',
        recommendation: 'coexist',
      };
    }

    const aBeforeBEnd = a.start < b.end;
    const bBeforeAEnd = b.start < a.end;
    const overlap = aBeforeBEnd && bBeforeAEnd;
    if (!overlap) {
      return {
        hasConflict: false,
        conflictingWindowIds: [],
        conflictingSides: [],
        description: 'No overlap',
        recommendation: 'coexist',
      };
    }

    const bothHighPriority = a.priority > 5 && b.priority > 5;
    const equalPriority = a.priority === b.priority;
    let recommendation: WindowConflict['recommendation'];
    if (bothHighPriority) {
      recommendation = 'coexist';
    } else if (equalPriority) {
      recommendation = 'split';
    } else {
      recommendation = 'defer';
    }

    // Earliest start first, so `defer_newer` reads as "the second side".
    const sides =
      a.start <= b.start
        ? [
            { windowId: a.windowId, instanceId: a.instanceId, start: a.start, end: a.end },
            { windowId: b.windowId, instanceId: b.instanceId, start: b.start, end: b.end },
          ]
        : [
            { windowId: b.windowId, instanceId: b.instanceId, start: b.start, end: b.end },
            { windowId: a.windowId, instanceId: a.instanceId, start: a.start, end: a.end },
          ];

    return {
      hasConflict: true,
      conflictingWindowIds: [a.windowId, b.windowId],
      conflictingSides: sides,
      description:
        `Overlap: ${a.windowId} ${new Date(a.start).toISOString()}..${new Date(a.end).toISOString()} ` +
        `overlaps ${b.windowId} ${new Date(b.start).toISOString()}..${new Date(b.end).toISOString()}`,
      recommendation,
    };
  }

  detectConflicts(fromMs: number, toMs: number): WindowConflict[] {
    const occs = this.getUpcomingOccurrences(fromMs, toMs);
    const conflicts: WindowConflict[] = [];

    // Each pair is examined once: an occurrence only needs the ones after it,
    // because `checkConflict` is symmetric in its overlap test.
    occs.forEach((left, index) => {
      for (const right of occs.slice(index + 1)) {
        const conflict = this.checkConflict(left, right);
        if (conflict.hasConflict) conflicts.push(conflict);
      }
    });

    this.conflictsDetected += conflicts.length;
    return conflicts;
  }

  resolveConflict(conflict: WindowConflict, strategy: 'defer_lower' | 'defer_newer' | 'allow_both'): void {
    if (!conflict.hasConflict) return;
    if (strategy === 'allow_both') return;

    // A conflict that names no instance names nothing to defer. Returning here
    // is deliberate: the previous code fell back to "cancel everything this
    // window has scheduled", which is the over-broad behaviour being retired.
    const sides = conflict.conflictingSides;
    if (sides.length === 0) return;

    let deferred = 0;
    if (strategy === 'defer_lower') {
      const priorities = sides.map((side) => this.windows.get(side.windowId)?.priority);
      // A side whose window is no longer registered has no priority to compare;
      // it cannot be shown to be the lower one, so it is left alone.
      const known = priorities.filter((p): p is number => p !== undefined);
      // `every` on an empty list is true, so "no side has a comparable priority"
      // needs no separate test: either way there is no lowest, and the conflict
      // stands for a human.
      const everyKnownIsEqual = known.every((p) => p === known[0]);
      if (everyKnownIsEqual) return;

      const lowest = Math.min(...known);
      sides.forEach((side, index) => {
        if (priorities[index] !== lowest) return;
        if (this._deferInstance(side.instanceId, 'Deferred due to conflict with higher-priority window')) {
          deferred++;
        }
      });
    } else {
      // defer_newer — the later start gives way, and only it. On identical
      // starts the second side is the later one, which is the same rule
      // `checkConflict` used to order the pair.
      const newest = sides.reduce((later, side) => (side.start >= later.start ? side : later));
      if (this._deferInstance(newest.instanceId, 'Deferred due to newer window conflict')) deferred++;
    }

    if (deferred > 0) this.conflictsResolved++;
  }

  // ── Instance Queries ─────────────────────────────────────

  getInstanceState(instanceId: string): WindowInstance | null {
    const inst = this.instances.get(instanceId);
    return inst ? { ...inst } : null;
  }

  getWindowInstances(windowId: string): WindowInstance[] {
    return Array.from(this.instances.values())
      .filter((i) => i.windowId === windowId)
      .map((i) => ({ ...i }));
  }

  // ── Pause/Resume ─────────────────────────────────────────

  async requestPause(request: PauseRequest): Promise<void> {
    const { instanceId, resources, pauseAt, resumeAt, onPaused } = request;
    this._validateEpochMs('pauseAt', pauseAt);
    this._validateEpochMs('resumeAt', resumeAt);
    const intervalInverted = resumeAt <= pauseAt;
    if (intervalInverted) {
      throw new Error('resumeAt must be after pauseAt');
    }
    const existing = this.pauses.get(instanceId);
    const existingIsActive = existing !== undefined && existing.state !== 'resumed';
    if (existingIsActive) {
      throw new Error(`A pause interval for instance "${instanceId}" is already active`);
    }

    // Capture the resource list now: the caller may mutate its array while the
    // scheduler waits for a future `pauseAt`.
    const record: PauseRecord = {
      instanceId,
      resources: [...resources],
      pauseAt,
      resumeAt,
      state: 'scheduled',
    };
    this.pauses.set(instanceId, record);

    await this._waitUntil(pauseAt);
    try {
      for (const resource of record.resources) {
        await onPaused(resource);
      }
    } catch (err) {
      // A pause that did not complete is not a pause: keeping the interval
      // would block a retry and tell readers the resources stopped.
      this.pauses.delete(instanceId);
      throw err;
    }
    record.state = 'paused';
    record.pausedAt = Date.now();
  }

  async requestResume(request: ResumeRequest): Promise<void> {
    // Drives the caller's callback for every resource and awaits it, exactly as
    // requestPause does for onPaused. The body used to be empty, so `await
    // requestResume(resources)` resolved with nothing resumed: the caller was
    // told the database was back in service while it stayed paused.
    const { instanceId, resources, resumeAt, onResume } = request;
    this._validateEpochMs('resumeAt', resumeAt);
    await this._waitUntil(resumeAt);
    for (const resource of resources) {
      await onResume(resource);
    }
    const record = this.pauses.get(instanceId);
    if (record !== undefined) {
      record.state = 'resumed';
      record.resumedAt = Date.now();
    }
  }

  getPauseInterval(instanceId: string): PauseInterval | null {
    const record = this.pauses.get(instanceId);
    if (record === undefined) return null;
    return { ...record, resources: [...record.resources] };
  }

  getPauseIntervals(): PauseInterval[] {
    return Array.from(this.pauses.values(), (record) => ({ ...record, resources: [...record.resources] }));
  }

  /**
   * Resolve once the clock has reached `atMs`, across timer-range boundaries.
   *
   * A delay of zero or less resolves without arming a timer, so a request whose
   * boundary already passed (or is exactly now) acts on the next microtask.
   * Timers are `unref`ed: waiting for a maintenance boundary months away must
   * not keep a finished process alive.
   */
  private async _waitUntil(atMs: number): Promise<void> {
    for (;;) {
      const delay = atMs - Date.now();
      if (delay <= 0) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(delay, MAX_TIMER_DELAY_MS));
        timer.unref();
      });
    }
  }

  private _validateEpochMs(name: string, value: number): void {
    const valid = Number.isSafeInteger(value) && value >= 0;
    if (!valid) {
      throw new Error(`${name} must be a non-negative safe integer`);
    }
  }

  // ── Statistics ───────────────────────────────────────────

  getStats(): MaintenanceSchedulerStats {
    const allInstances = Array.from(this.instances.values());
    const counts = {
      active: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      pendingApprovals: 0,
    };
    for (const i of allInstances) {
      // `force_override` is an emergency run that is executing right now. It was
      // left out of the active count, so a cluster in the middle of a forced
      // maintenance window reported itself idle (AC 61.12).
      const isRunning = i.state === 'in_progress' || i.state === 'force_override';
      const isAhead = i.state === 'scheduled';
      if (isRunning || isAhead) counts.active++;
      if (i.state === 'completed') counts.completed++;
      if (i.state === 'failed') counts.failed++;
      if (i.state === 'cancelled') counts.cancelled++;
      if (i.state === 'pending') counts.pendingApprovals++;
    }
    return {
      totalWindows: this.windows.size,
      activeWindows: counts.active,
      completedInstances: counts.completed,
      failedInstances: counts.failed,
      cancelledInstances: counts.cancelled,
      pendingApprovals: counts.pendingApprovals,
      conflictsDetected: this.conflictsDetected,
      conflictsResolved: this.conflictsResolved,
    };
  }

  // ── Internal: Projection ─────────────────────────────────

  private _projectOccurrences(win: MaintenanceWindow, fromMs: number, toMs: number): WindowOccurrence[] {
    const results: WindowOccurrence[] = [];

    switch (win.recurrence) {
      case 'once':
        this._projectOnce(win, results, fromMs, toMs);
        break;
      case 'daily':
        this._projectDaily(win, results, fromMs, toMs);
        break;
      case 'weekly':
        this._projectWeekly(win, results, fromMs, toMs);
        break;
      case 'monthly':
        this._projectMonthly(win, results, fromMs, toMs);
        break;
      case 'cron':
        this._projectCron(win, results, fromMs, toMs);
        break;
    }

    return results;
  }

  private _projectOnce(win: MaintenanceWindow, out: WindowOccurrence[], fromMs: number, toMs: number): void {
    const start = new Date(win.at!).getTime();
    // An `at` that cannot be read is not a date, and NaN fails every comparison
    // below — so it projects no occurrence without needing a guard of its own.
    // The guard that used to be here (`isNaN(start)`) was masked by exactly that
    // interval test, which is why no test could tell whether it was there.
    // Extract interval condition: start is inside [fromMs, toMs)
    const afterFrom = start >= fromMs;
    const beforeTo = start < toMs;
    if (afterFrom && beforeTo) {
      out.push(this._makeOccurrence(win, start));
    }
  }

  private _projectDaily(win: MaintenanceWindow, out: WindowOccurrence[], fromMs: number, toMs: number): void {
    const start = parseStartTime(win.startTime!);
    if (start === null) return;

    // Set cursor to today at startTime HH:MM
    let cursor = new Date(fromMs);
    cursor.setUTCHours(start.hour, start.minute, 0, 0);

    // If cursor is before the range start, advance to tomorrow
    const cursorTime = cursor.getTime();
    if (cursorTime < fromMs) {
      const nextDayMs = cursorTime + DAY_MS;
      cursor = new Date(nextDayMs);
    }

    // Every instant in the range, one day apart. A list rather than a `while`
    // whose body advances the cursor: a mutation that empties the body or flips
    // the day it adds leaves a loop no timer can interrupt, and a synchronous
    // loop cannot be reported by the case running it (P3-18, `AC 103`).
    for (const currentMs of instantsBetween(cursor.getTime(), toMs, DAY_MS)) {
      out.push(this._makeOccurrence(win, currentMs));
    }
  }

  private _projectWeekly(win: MaintenanceWindow, out: WindowOccurrence[], fromMs: number, toMs: number): void {
    const daysArr = win.daysOfWeek!;
    const start = parseStartTime(win.startTime!);
    if (start === null) return;

    const targetDays = new Set(daysArr.map((d) => DAY_INDEX[d]));
    // Align the cursor to HH:MM on the range-start day, then respect the lower
    // bound: that instant is already in the past whenever the caller asks later
    // in the day, and an occurrence that began before the range is not upcoming.
    // Without the step, a 23:00 weekly window asked about at 23:58 is reported
    // as still ahead — a start time the caller can never use. `_projectDaily`,
    // `_projectMonthly`, `_projectOnce` and `_projectCron` all guard this bound;
    // weekly was the only projection that did not.
    const startDate = new Date(fromMs);
    startDate.setUTCHours(start.hour, start.minute, 0, 0);
    let cursorMs = startDate.getTime();
    const cursorBeforeRange = cursorMs < fromMs;
    if (cursorBeforeRange) {
      cursorMs = cursorMs + DAY_MS;
    }

    for (const at of instantsBetween(cursorMs, toMs, DAY_MS)) {
      const cursorDate = new Date(at);
      const dayOfWeek = cursorDate.getUTCDay();
      const matchesDay = targetDays.has(dayOfWeek);
      if (matchesDay) {
        out.push(this._makeOccurrence(win, at));
      }
    }
  }

  private _projectMonthly(win: MaintenanceWindow, out: WindowOccurrence[], fromMs: number, toMs: number): void {
    const start = parseStartTime(win.startTime!);
    if (start === null) return;

    // Entries that name no calendar day are dropped, not clamped. An empty set
    // then makes every month below contribute nothing, which is the answer a
    // window with no valid day should give.
    const targetDays = validDaysOfMonth(win.daysOfMonth!);

    // The month the range starts in, and the month it ends in. Only the year and
    // the month are read, so the anchor's hour is not set here: it is applied once
    // per month below, where it decides the instant the occurrence starts at.
    const first = new Date(fromMs);
    const firstYear = first.getUTCFullYear();
    const firstMonth = first.getUTCMonth();
    const last = new Date(toMs);
    const monthsFollowed = (last.getUTCFullYear() - firstYear) * 12 + (last.getUTCMonth() - firstMonth);

    // The first instant of every month the range touches, built as a list:
    // `Date.UTC` normalises a month index past 11 into the next year, so the
    // rollover arithmetic that used to advance a cursor is gone with the counter
    // it advanced — and with it the loop a mutation could make endless. A month
    // that begins after the range contributes nothing: its candidates fail the
    // same interval test as any other instant outside `[fromMs, toMs)`.
    const monthStarts = Array.from({ length: Math.min(monthsFollowed + 1, MAX_PROJECTED_INSTANTS) }, (_, offset) =>
      Date.UTC(firstYear, firstMonth + offset, 1, start.hour, start.minute, 0, 0),
    );

    for (const cursorMs of monthStarts) {
      const seen = new Set<number>();
      const year = new Date(cursorMs).getUTCFullYear();
      const month = new Date(cursorMs).getUTCMonth();
      // Last day of current month: day 0 of next month.
      // Must use Date.UTC (not local `new Date`) so the day is correct in any
      // host timezone — a local-time construction read via getUTCDate() is off
      // by one east of UTC (e.g. UTC+8 reports July as 30 days instead of 31).
      const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

      for (const day of targetDays) {
        const clampedDay = day > lastDay ? lastDay : day;
        const candidate = new Date(Date.UTC(year, month, clampedDay, start.hour, start.minute, 0, 0));
        const candidateMs = candidate.getTime();

        const afterStart = candidateMs >= fromMs;
        const beforeEnd = candidateMs < toMs;
        if (afterStart && beforeEnd) {
          const notSeen = !seen.has(candidateMs);
          if (notSeen) {
            seen.add(candidateMs);
            out.push(this._makeOccurrence(win, candidateMs));
          }
        }
      }
    }
  }

  private _projectCron(win: MaintenanceWindow, out: WindowOccurrence[], fromMs: number, toMs: number): void {
    const cron = parseCron(win.cronExpression!);

    const cursor = new Date(fromMs);
    cursor.setUTCSeconds(0, 0);

    // Minute by minute within the range, bounded so that a range which spans
    // years costs a bounded list rather than a bounded number of iterations of a
    // loop whose exit a mutation could remove.
    for (const at of instantsBetween(cursor.getTime(), toMs, MINUTE_MS)) {
      const moment = new Date(at);
      const min = moment.getUTCMinutes();
      const hour = moment.getUTCHours();
      const dom = moment.getUTCDate();
      const mon = moment.getUTCMonth() + 1;
      const dow = moment.getUTCDay();

      if (
        cron.minutes.has(min) &&
        cron.hours.has(hour) &&
        cron.daysOfMonth.has(dom) &&
        cron.months.has(mon) &&
        cron.daysOfWeek.has(dow)
      ) {
        if (at >= fromMs) {
          out.push(this._makeOccurrence(win, at));
        }
      }
    }
  }

  // ── Internal: Helpers ────────────────────────────────────

  private _makeOccurrence(win: MaintenanceWindow, start: number): WindowOccurrence {
    // Determine duration: use maxDurationMin if positive, otherwise default to HOUR_MS
    const maxDurVal = win.maxDurationMin;
    const hasValidDuration = maxDurVal > 0;
    const durationMs = hasValidDuration ? maxDurVal * MINUTE_MS : HOUR_MS;
    const end = start + durationMs;

    // Idempotency guard: projection may run multiple times (e.g. once by
    // getUpcomingOccurrences and again by detectConflicts → getUpcomingOccurrences).
    // Re-projecting the same (windowId, scheduledStart) must reuse the existing
    // instance instead of appending a duplicate; otherwise every repeated
    // projection leaks a fresh instance and inflates getStats / resolveConflict.
    const existing = this._findExistingInstance(win.id, start);
    if (existing) {
      return {
        windowId: win.id,
        instanceId: existing.id,
        start,
        end,
        recurrence: win.recurrence,
        priority: win.priority,
      };
    }

    const instanceId = this._nextInstanceId();
    const occ: WindowOccurrence = {
      windowId: win.id,
      instanceId,
      start,
      end,
      recurrence: win.recurrence,
      priority: win.priority,
    };

    // Persist as a WindowInstance for lifecycle tracking
    const state: WindowState = win.requiresApproval ? 'pending' : 'scheduled';
    this.instances.set(instanceId, {
      id: instanceId,
      windowId: win.id,
      state,
      scheduledStart: start,
      scheduledEnd: end,
    });

    return occ;
  }

  private _validateWindow(win: MaintenanceWindow): void {
    const missingId = !win.id;
    const missingName = !win.name;
    if (missingId || missingName) {
      throw new Error('Window id and name are required');
    }
    const negativeMaxDuration = win.maxDurationMin < 0;
    if (negativeMaxDuration) {
      throw new Error('maxDurationMin must be >= 0');
    }
    const negativePriority = win.priority < 0;
    if (negativePriority) {
      throw new Error('Priority must be >= 0');
    }
    const isOnce = win.recurrence === 'once';
    const missingAt = !win.at;
    if (isOnce && missingAt) {
      throw new Error("One-shot windows require 'at' to be set");
    }
    const needsStartTimeRecurrences =
      win.recurrence === 'daily' || win.recurrence === 'weekly' || win.recurrence === 'monthly';
    const missingStartTime = !win.startTime;
    if (needsStartTimeRecurrences && missingStartTime) {
      throw new Error(`${win.recurrence} windows require 'startTime'`);
    }
    const isWeekly = win.recurrence === 'weekly';
    const missingDaysOfWeek = !win.daysOfWeek || win.daysOfWeek.length === 0;
    if (isWeekly && missingDaysOfWeek) {
      throw new Error("Weekly windows require 'daysOfWeek'");
    }
    const isMonthly = win.recurrence === 'monthly';
    const missingDaysOfMonth = !win.daysOfMonth || win.daysOfMonth.length === 0;
    if (isMonthly && missingDaysOfMonth) {
      throw new Error("Monthly windows require 'daysOfMonth'");
    }
    const isCron = win.recurrence === 'cron';
    const missingCronExpression = !win.cronExpression;
    if (isCron && missingCronExpression) {
      throw new Error("Cron windows require 'cronExpression'");
    }
  }

  private _getWindow(id: string): MaintenanceWindow {
    const win = this.windows.get(id);
    if (!win) throw new Error(`Window "${id}" not found`);
    return win;
  }

  private _getInstance(id: string): WindowInstance {
    const inst = this.instances.get(id);
    if (!inst) throw new Error(`Instance "${id}" not found`);
    return inst;
  }

  private _nextInstanceId(): string {
    return `inst-${this.nextInstanceId++}`;
  }

  private _findExistingInstance(windowId: string, scheduledStart: number): WindowInstance | null {
    for (const inst of this.instances.values()) {
      if (inst.windowId === windowId && inst.scheduledStart === scheduledStart) {
        return inst;
      }
    }
    return null;
  }

  /**
   * Cancel one occurrence as deferred, and report whether it changed anything.
   *
   * `pending` is left alone: the instance is waiting for an approver, and a
   * conflict resolution is not that approver. Terminal states are already out
   * of the schedule, so they are skipped rather than re-cancelled.
   */
  private _deferInstance(instanceId: string, reason: string): boolean {
    const inst = this.instances.get(instanceId);
    if (inst === undefined) return false;
    const isScheduled = inst.state === 'scheduled';
    const isApproved = inst.state === 'approved';
    if (!isScheduled && !isApproved) return false;
    inst.state = 'cancelled';
    inst.error = reason;
    inst.actualEnd = Date.now();
    return true;
  }
}
