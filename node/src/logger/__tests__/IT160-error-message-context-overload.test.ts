/**
 * IT-160 — error/fatal must dispatch the (message, context) overload.
 *
 * Contract (ILogger.ts:31-34): all methods accept "a (message, context) pair —
 * the last form keeps the message first while attaching structured context, and
 * is part of the runtime contract every implementation dispatches on". While
 * info/warn route this form correctly through _log(), error/fatal route it
 * through _logError(), which reversed the two arguments.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryLogger } from '../impl/InMemoryLogger.js';

describe('IT-160: error/fatal (message, context) overload', () => {
  it('error(msg, context) keeps the message first', () => {
    const logger = new InMemoryLogger('c');
    logger.error('Failed', { requestId: 'x' });
    const entries = logger.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.message).toBe('Failed');
    expect(entries[0]!.context).toMatchObject({ requestId: 'x' });
    expect(entries[0]!.level).toBe('error');
  });

  it('fatal(msg, context) keeps the message first', () => {
    const logger = new InMemoryLogger('c');
    logger.fatal('Failed', { requestId: 'x' });
    const entries = logger.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.message).toBe('Failed');
    expect(entries[0]!.context).toMatchObject({ requestId: 'x' });
    expect(entries[0]!.level).toBe('fatal');
  });

  it('error(context, msg) still works (sibling overload is unchanged)', () => {
    const logger = new InMemoryLogger('c');
    logger.error({ requestId: 'x' }, 'Failed');
    const entry = logger.getEntries()[0]!;
    expect(entry.message).toBe('Failed');
    expect(entry.context).toMatchObject({ requestId: 'x' });
  });

  it('error(err, msg) still records the Error', () => {
    const logger = new InMemoryLogger('c');
    logger.error(new Error('boom'), 'failed to connect');
    const entry = logger.getEntries()[0]!;
    expect(entry.message).toBe('failed to connect');
    expect(entry.error).toMatchObject({ message: 'boom' });
  });
});
