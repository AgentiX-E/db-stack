/**
 * IT-379 — residual decisions in the in-memory logger.
 *
 * Covers the default component name, message-first and context-first overload
 * edges, array and primitive guards, and the error/fatal dispatch for one,
 * two, and three arguments including malformed runtime values.
 */

import { describe, it, expect } from 'vitest';
import { InMemoryLogger } from '../impl/InMemoryLogger.js';

describe('IT-379: InMemoryLogger residual decisions', () => {
  const invoke = (logger: InMemoryLogger, method: (...args: never[]) => void, ...args: unknown[]): void => {
    Reflect.apply(method, logger, args);
  };

  it('names the default component when none is supplied', () => {
    const logger = new InMemoryLogger();
    logger.info('hello');

    expect(logger.getEntries()[0]!.component).toBe('default');
  });

  it('keeps only plain-object trailing context on message-first calls', () => {
    const logger = new InMemoryLogger('c');
    logger.info('object', { ok: true });
    invoke(logger, logger.info, 'array', ['a', 'b']);
    invoke(logger, logger.info, 'string', 'not-context');
    invoke(logger, logger.info, 'null', null);
    invoke(logger, logger.info, 'number', 42);

    const entries = logger.getEntries();
    expect(entries[0]!.context).toEqual({ ok: true });
    for (const entry of entries.slice(1)) {
      expect(entry.context).toEqual({});
    }
  });

  it('stringifies a non-string trailing message on context-first calls', () => {
    const logger = new InMemoryLogger('c');
    invoke(logger, logger.info, { op: 'read' }, 42);

    const entry = logger.getEntries()[0]!;
    expect(entry.message).toBe('42');
    expect(entry.context).toEqual({ op: 'read' });
  });

  it('does not treat an array or a null first argument as context', () => {
    const logger = new InMemoryLogger('c');
    invoke(logger, logger.info, ['a'], 'msg');
    invoke(logger, logger.info, null, 42);

    const entries = logger.getEntries();
    expect(entries[0]!.message).toBe('msg');
    expect(entries[0]!.context).toEqual({});
    expect(entries[1]!.message).toBe('');
    expect(entries[1]!.context).toEqual({});
  });

  it('records nothing for error and fatal calls with no arguments', () => {
    const logger = new InMemoryLogger('c');
    invoke(logger, logger.error);
    invoke(logger, logger.fatal);

    expect(logger.getEntries()).toEqual([]);
  });

  it('dispatches an Error first with an optional message override', () => {
    const logger = new InMemoryLogger('c');
    const err = new Error('root');
    logger.error(err);
    logger.fatal(err, 'overridden');

    const entries = logger.getEntries();
    expect(entries[0]!.message).toBe('root');
    expect(entries[1]!.message).toBe('overridden');
    expect(entries[1]!.error).toMatchObject({ message: 'root', name: 'Error' });
  });

  it('treats a message string followed by an Error as message plus error', () => {
    const logger = new InMemoryLogger('c');
    const err = new TypeError('bad-arg');
    invoke(logger, logger.error, 'wrapped failure', err);

    const entry = logger.getEntries()[0]!;
    expect(entry.message).toBe('wrapped failure');
    expect(entry.context).toEqual({});
    expect(entry.error).toMatchObject({ message: 'bad-arg', name: 'TypeError' });
  });

  it('records context and error with a missing third message as the error message', () => {
    const logger = new InMemoryLogger('c');
    const err = new Error('disk-full');
    invoke(logger, logger.error, { disk: 'd0' }, err, undefined);

    const entry = logger.getEntries()[0]!;
    expect(entry.message).toBe('disk-full');
    expect(entry.context).toEqual({ disk: 'd0' });
    expect(entry.error).toMatchObject({ message: 'disk-full' });
  });

  it('records a three-argument call whose middle value is not an Error without an error block', () => {
    const logger = new InMemoryLogger('c');
    invoke(logger, logger.error, { svc: 'api' }, 'not-an-error', 'still logged');

    const entry = logger.getEntries()[0]!;
    expect(entry.message).toBe('still logged');
    expect(entry.context).toEqual({ svc: 'api' });
    expect(entry.error).toBeUndefined();
  });

  it('falls back to an empty message for a three-argument call without a string message', () => {
    const logger = new InMemoryLogger('c');
    invoke(logger, logger.error, { svc: 'api' }, 'not-an-error', undefined);

    const entry = logger.getEntries()[0]!;
    expect(entry.message).toBe('');
    expect(entry.context).toEqual({ svc: 'api' });
    expect(entry.error).toBeUndefined();
  });

  it('keeps a plain-object second argument as context for a message-first call', () => {
    const logger = new InMemoryLogger('c');
    logger.error('load failed', { table: 'users' });
    invoke(logger, logger.error, 'load failed', 'not-context');

    const entries = logger.getEntries();
    expect(entries[0]!.message).toBe('load failed');
    expect(entries[0]!.context).toEqual({ table: 'users' });
    expect(entries[1]!.message).toBe('load failed');
    expect(entries[1]!.context).toEqual({});
  });

  it('keeps context-first non-string messages and primitive messages intact', () => {
    const logger = new InMemoryLogger('c');
    invoke(logger, logger.error, 42, 'message');
    invoke(logger, logger.error, null, new Error('null-context'));

    const entries = logger.getEntries();
    expect(entries[0]!.message).toBe('message');
    expect(entries[0]!.context).toEqual({});
    expect(entries[1]!.message).toBe('null-context');
    expect(entries[1]!.context).toEqual({});
    expect(entries[1]!.error).toMatchObject({ message: 'null-context' });
  });
});
