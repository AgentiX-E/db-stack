/**
 * IT-147 — next occurrence of a parsed cron schedule.
 *
 * parseCron resolves the grammar to sets of allowed values. A scheduler that
 * must act on the next matching minute needs one more thing: the first instant
 * strictly after a given time at which every field matches. That search is a
 * bounded, general utility so both the maintenance window scheduler and the key
 * rotation manager can use it without each growing its own minute loop.
 *
 * Nothing here uses a wall clock: every instant is an explicit UTC epoch.
 */

import { describe, it, expect } from 'vitest';
import { parseCron, nextCronOccurrence } from '../impl/cron.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Midnight on 2026-11-16, a Monday. */
const NOW = Date.UTC(2026, 10, 16, 0, 0, 0, 0);

describe('IT-147: nextCronOccurrence', () => {
  it('finds the next top-of-hour strictly after the instant', () => {
    const schedule = parseCron('0 * * * *');
    // 00:30 → next 01:00, not the 00:00 that already passed.
    const at = NOW + 30 * MINUTE_MS;
    expect(nextCronOccurrence(schedule, at)).toBe(NOW + 60 * MINUTE_MS);
  });

  it('does not return the instant itself when it already matches', () => {
    const schedule = parseCron('0 * * * *');
    // NOW is exactly 00:00 and matches; the next one is an hour later.
    expect(nextCronOccurrence(schedule, NOW)).toBe(NOW + 60 * MINUTE_MS);
  });

  it('finds the next monthly occurrence across a month boundary', () => {
    const schedule = parseCron('0 0 1 * *');
    // 16 Nov → 1 Dec, not one hour later. This is the case the old 1-hour
    // approximation in KeyRotationManager got wrong.
    const next = nextCronOccurrence(schedule, NOW)!;
    expect(new Date(next).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(next - NOW).toBe(15 * DAY_MS);
  });

  it('honours day-of-week', () => {
    const schedule = parseCron('0 0 * * 1'); // Mondays
    // NOW is Monday 00:00 but already past → next Monday.
    const next = nextCronOccurrence(schedule, NOW)!;
    expect(new Date(next).toISOString()).toBe('2026-11-23T00:00:00.000Z');
  });

  it('combines fields with AND, as occurrence projection does', () => {
    const schedule = parseCron('30 9 1 * *'); // 09:30 on the 1st
    const next = nextCronOccurrence(schedule, NOW)!;
    expect(new Date(next).toISOString()).toBe('2026-12-01T09:30:00.000Z');
  });

  it('returns null when no minute matches within the bound', () => {
    // 30 February never exists. A bounded search must report "no slot" rather
    // than loop forever or silently invent a date.
    const schedule = parseCron('0 0 30 2 *');
    expect(nextCronOccurrence(schedule, NOW, 2 * 366 * DAY_MS)).toBeNull();
  });

  it('finds a leap-day occurrence when the bound reaches it', () => {
    const schedule = parseCron('0 0 29 2 *');
    const from = Date.UTC(2027, 0, 1, 0, 0, 0, 0); // 2027-01-01
    const next = nextCronOccurrence(schedule, from, 3 * 366 * DAY_MS)!;
    expect(new Date(next).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});
