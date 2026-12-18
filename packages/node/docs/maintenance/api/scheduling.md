# Scheduling maintenance windows

`MaintenanceWindowScheduler` owns the window lifecycle: when a window may run,
who approved it, what it conflicts with, and what to do when two of them want the
same minutes.

```ts
import { MaintenanceWindowScheduler } from '@agentix-e/db-node/maintenance';

const scheduler = new MaintenanceWindowScheduler();
scheduler.registerWindow({
  id: 'vacuum-nightly',
  name: 'Nightly VACUUM',
  operationType: 'vacuum',
  targets: ['orders', 'order_items'],
  recurrence: 'cron',
  cronExpression: '0 3 * * *',
  priority: 10,
  owner: 'platform',
  maxDurationMin: 45,
  requiresApproval: true,
});
```

`recurrence` is one string, not an object: `once`, `daily`, `weekly`, `monthly`
or `cron`. What the mode needs is a sibling field — `cronExpression` for `cron`,
`at` for `once`, `startTime`/`endTime` for the calendar modes, plus `daysOfWeek`
or `daysOfMonth` where the mode has days. `maxDurationMin` is minutes, and `0`
means unbounded; `requiresApproval` decides whether an occurrence may start
without a call to `approveWindow`.

## Lifecycle

```
pending ──approve──▶ approved ──(a window opens)──▶ scheduled ──▶ in_progress ──▶ completed
   │                                                                  └─────────▶ failed
   └──cancel──▶ cancelled
```

| Member                                                                                      | Contract                                                                                                       |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `registerWindow(window)`                                                                    | Adds a window. Ids are unique; a duplicate is refused rather than replacing the earlier definition             |
| `approveWindow(instanceId, approvedBy)`                                                     | Records who approved an occurrence. A window without approvals does not start                                  |
| `cancelWindow(instanceId, reason)`                                                          | Terminates an occurrence that has not started                                                                  |
| `startWindow(instanceId)` / `completeWindow(instanceId)` / `failWindow(instanceId, reason)` | The transitions a runner drives. An illegal transition throws rather than being recorded as success            |
| `forceStart(windowId)`                                                                      | The emergency path: bypasses approval and scheduling, and is recorded as forced                                |
| `getUpcomingOccurrences(fromMs, toMs)`                                                      | Projects occurrences in a range, in order                                                                      |
| `checkConflict(a, b)` / `detectConflicts(fromMs, toMs)`                                     | Overlap detection over projected occurrences                                                                   |
| `resolveConflict(conflict, strategy)`                                                       | `'defer_lower'`, `'defer_newer'` or `'allow_both'`. Resolution is an explicit call, never an implicit policy   |
| `getInstanceState(instanceId)` / `getWindowInstances(windowId)`                             | Read views                                                                                                     |
| `requestPause(request)` / `requestResume(request)`                                          | Record and enforce a pause interval: pause at `pauseAt`, resume at `resumeAt`, awaiting each callback in order |
| `getPauseInterval(instanceId)` / `getPauseIntervals()`                                      | Read the tracked interval state (`scheduled`, `paused`, `resumed`) and timestamps                              |
| `getStats()`                                                                                | Counts by state, and the conflicts that were resolved                                                          |

The five recurrence modes are `once`, `daily`, `weekly`, `monthly` and `cron`.
Overlap is decided on the _projected_ interval, so a weekly window and a monthly
one that share a date are a conflict in the week they share, not every week.

> **The scheduler owns the interval.** `requestPause` validates `pauseAt` and
> `resumeAt` as non-negative safe integers with `resumeAt > pauseAt`, refuses a
> second active interval for the same `instanceId`, records the interval and waits
> until `pauseAt` before awaiting `onPaused` for each resource in order. A failing
> `onPaused` discards the interval and propagates. `requestResume` waits until
> `resumeAt` before awaiting `onResume`; a failing resume keeps the interval in
> `paused`. Both halves are explicit — a `PauseRequest` carries no resume
> callback. Read the tracked view with `getPauseInterval(instanceId)` or
> `getPauseIntervals()`; the returned `PauseInterval` is a copy whose `resources`
> array cannot mutate the scheduler's record.

## The cron grammar

`parseCron(expression)` reads five fields — `minute hour day-of-month month
day-of-week` — and returns the values each names:

```ts
import { parseCron } from '@agentix-e/db-node/maintenance';

parseCron('0 3 * * *').hours; // Set { 3 }
parseCron('*/15 0-6 * * 1-5').minutes; // Set { 0, 15, 30, 45 }
parseCron('0 3 * *'); // throws: expected 5 fields
```

`CronSchedule` carries `minutes`, `hours`, `daysOfMonth`, `months` and
`daysOfWeek` (Sunday is `0`).

### `nextCronOccurrence(schedule, afterMs, limitMs?)`

The first minute strictly after `afterMs` at which every field matches, as epoch
milliseconds — or `null` when no minute matches within the bound. Fields combine
with AND, the same rule occurrence projection uses. The default bound is four
years, long enough to reach a leap day; pass `limitMs` to tighten or widen it.

```ts
import { parseCron, nextCronOccurrence } from '@agentix-e/db-node/maintenance';

const monthly = parseCron('0 0 1 * *');
nextCronOccurrence(monthly, Date.parse('2026-11-16T00:00:00Z')); // 2026-12-01T00:00:00Z
nextCronOccurrence(parseCron('0 0 30 2 *'), Date.now()); // null: 30 Feb never matches
```

An instant that itself matches is skipped: asking from `01:00` for `0 * * * *`
returns `02:00`. This is what a scheduler needs when it has just acted on a slot
and must not act on the same one twice. The search walks by day and enumerates
only the named hour/minute pairs, so an unreachable expression costs one pass
over the days in the bound rather than one pass over every minute.

### `parseCronField(field, min, max)`

One field, resolved against its own bounds. This is exported because a field is
where an operator's typo lives, and the outcome of a typo is assertable here —
_which minutes matched_ — while the same typo observed through occurrence
projection is indistinguishable from "this window never fires".

| Form                  | Meaning                                             |
| --------------------- | --------------------------------------------------- |
| `*`                   | Every value in `min..max`                           |
| `5`                   | That value                                          |
| `1-5`                 | Inclusive range, clamped to `min..max` at both ends |
| `*/n`, `a/n`, `a-b/n` | A walked range, clamped per value                   |
| `1,15,30`             | Union of the parts above                            |

Three behaviours are decisions rather than accidents:

- **Clamping, not wrapping.** `0-70` in minutes names `0..59`, not seventy minutes
  that do not exist and not a roll into the next hour.
- **A malformed part names nothing.** `0-70/5` yields `0,5,…,55`; `abc` yields the
  empty set. Nothing throws, so a schedule that names nothing is inert and
  visible, not a crash at midnight.
- **A step of `0` names nothing.** `*/0` is a typo, and iterating it would never
  terminate.

A sixth field is ignored: dialects that have a year field are dialects, and a
scheduler that reads only the five it implements is honest about which it honours.
