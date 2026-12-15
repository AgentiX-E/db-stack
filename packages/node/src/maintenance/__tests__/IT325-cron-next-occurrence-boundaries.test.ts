/**
 * IT-325 — the cron search's ordering and its three inclusive boundaries.
 *
 * `nextCronOccurrence` walks days and enumerates the hours and minutes a
 * schedule names. The node mutation run on `9c0b4c0` left ten mutants in the
 * file: the two sorts that make the enumeration chronological, the inclusive
 * first minute, the inclusive deadline minute and the outer day whose start is
 * exactly the deadline. A set built by `parseCron` is already ascending, which
 * is why no existing case ever asked the sorts a question; the cases below pass
 * a schedule whose sets are deliberately out of order, and place a match exactly
 * on each boundary.
 *
 * @module @agentix-e/db-node/maintenance/__tests__
 */

import { describe, expect, it } from 'vitest';

import { nextCronOccurrence, parseCron } from '../impl/cron.js';
import type { CronSchedule } from '../impl/cron.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function reversed(schedule: CronSchedule): CronSchedule {
  return {
    minutes: new Set([...schedule.minutes].reverse()),
    hours: new Set([...schedule.hours].reverse()),
    daysOfMonth: schedule.daysOfMonth,
    months: schedule.months,
    daysOfWeek: schedule.daysOfWeek,
  };
}

describe('IT-325: nextCronOccurrence enumerates hours and minutes in chronological order', () => {
  it('returns the earliest hour even when the schedule set lists a later hour first', () => {
    const schedule = reversed(parseCron('0 2,5 * * *'));
    const after = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

    expect(nextCronOccurrence(schedule, after)).toBe(after + 2 * HOUR_MS);
  });

  it('returns the earliest minute even when the schedule set lists a later minute first', () => {
    const schedule = reversed(parseCron('2,5 0 * * *'));
    const after = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

    expect(nextCronOccurrence(schedule, after)).toBe(after + 2 * MINUTE_MS);
  });
});

describe('IT-325: nextCronOccurrence treats both ends of its search window as inclusive', () => {
  it('accepts a match on the first minute strictly after the instant', () => {
    const schedule = parseCron('1 0 * * *');
    const after = Date.UTC(2026, 0, 1, 0, 0, 30, 0);

    expect(nextCronOccurrence(schedule, after)).toBe(Date.UTC(2026, 0, 1, 0, 1, 0, 0));
  });

  it('accepts a match exactly on the deadline minute', () => {
    const schedule = parseCron('0 1 * * *');
    const after = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

    expect(nextCronOccurrence(schedule, after, 59 * MINUTE_MS)).toBe(Date.UTC(2026, 0, 1, 1, 0, 0, 0));
  });

  it('searches the day whose start is exactly the deadline minute', () => {
    const schedule = parseCron('0 0 * * *');
    const after = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

    // firstMinute is 1; deadlineMinute = 1 + 1439 = 1440, which is the next
    // midnight, and the day walk must enter that day to see it.
    expect(nextCronOccurrence(schedule, after, 1439 * MINUTE_MS)).toBe(after + DAY_MS);
  });

  it('reports null when the only match on a visited day falls after the deadline', () => {
    const schedule = parseCron('30 0 * * *');
    const after = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

    expect(nextCronOccurrence(schedule, after, 10 * MINUTE_MS)).toBeNull();
  });
});
