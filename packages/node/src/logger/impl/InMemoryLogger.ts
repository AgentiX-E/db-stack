/**
 * InMemoryLogger — ILogger implementation that retains entries in memory.
 *
 * Stores log entries in an array for test assertions.
 * Supports child loggers with inherited bindings and max capacity eviction.
 *
 * @module @agentix-e/db-node/logger/impl
 */

import type { ILogger, LogEntry, LogLevel } from '../interfaces/ILogger.js';

/**
 * InMemoryLogger — retains log entries for inspection.
 */
export class InMemoryLogger implements ILogger {
  private readonly _entries: LogEntry[] = [];
  private readonly _maxEntries: number;
  private readonly _context: Record<string, unknown>;
  private readonly _component: string;

  constructor(component = 'default', maxEntries = 100) {
    this._component = component;
    this._maxEntries = maxEntries;
    this._context = {};
  }

  // ── ILogger implementation ──

  child(bindings: Record<string, unknown>): InMemoryLogger {
    const child = new InMemoryLogger(this._component, this._maxEntries);
    // Copy parent entries to child (child starts fresh but inherits context)
    Object.assign(child._context, this._context, bindings);
    return child;
  }

  trace(msg: string): void;
  trace(context: Record<string, unknown>, msg: string): void;
  trace(msg: string, context: Record<string, unknown>): void;
  trace(contextOrMsg: unknown, extra?: unknown): void {
    this._log('trace', contextOrMsg, extra);
  }

  debug(msg: string): void;
  debug(context: Record<string, unknown>, msg: string): void;
  debug(msg: string, context: Record<string, unknown>): void;
  debug(contextOrMsg: unknown, extra?: unknown): void {
    this._log('debug', contextOrMsg, extra);
  }

  info(msg: string): void;
  info(context: Record<string, unknown>, msg: string): void;
  info(msg: string, context: Record<string, unknown>): void;
  info(contextOrMsg: unknown, extra?: unknown): void {
    this._log('info', contextOrMsg, extra);
  }

  warn(msg: string): void;
  warn(context: Record<string, unknown>, msg: string): void;
  warn(msg: string, context: Record<string, unknown>): void;
  warn(contextOrMsg: unknown, extra?: unknown): void {
    this._log('warn', contextOrMsg, extra);
  }

  error(msg: string): void;
  error(context: Record<string, unknown>, msg: string): void;
  error(msg: string, context: Record<string, unknown>): void;
  error(err: Error, msg?: string): void;
  error(context: Record<string, unknown>, err: Error, msg?: string): void;
  error(...args: unknown[]): void {
    this._logError('error', ...args);
  }

  fatal(msg: string): void;
  fatal(context: Record<string, unknown>, msg: string): void;
  fatal(msg: string, context: Record<string, unknown>): void;
  fatal(err: Error, msg?: string): void;
  fatal(context: Record<string, unknown>, err: Error, msg?: string): void;
  fatal(...args: unknown[]): void {
    this._logError('fatal', ...args);
  }

  // ── Custom methods — not part of ILogger ──

  /**
   * Get all log entries.
   */
  getEntries(): LogEntry[] {
    return [...this._entries];
  }

  /**
   * Get entries filtered by log level.
   */
  getByLevel(level: LogLevel): LogEntry[] {
    return this._entries.filter((e) => e.level === level);
  }

  /**
   * Clear all entries.
   */
  clear(): void {
    this._entries.length = 0;
  }

  // ── Private helpers ──

  private _makeEntry(level: LogLevel, message: string, extraContext?: Record<string, unknown>): LogEntry {
    return {
      level,
      message,
      timestamp: new Date().toISOString(),
      component: this._component,
      context: { ...this._context, ...extraContext },
    };
  }

  private _pushEntry(entry: LogEntry): void {
    if (this._entries.length >= this._maxEntries) {
      this._entries.shift();
    }
    this._entries.push(entry);
  }

  /**
   * Resolve overloaded log arguments.
   *
   * Handles three TypeScript overload patterns correctly:
   *   1. log("message")           → contextOrMsg = "message", msg = undefined
   *   2. log(context, "message")  → contextOrMsg = object, msg = "message"
   *   3. log("message", {extra})  → contextOrMsg = "message", msg = {extra}
   *      (TS resolves to 1-arg overload, but second arg still passed at runtime)
   *
   * Case 3 is the bug: without type-aware dispatch, runtime sees msg !== undefined
   * and incorrectly treats the string "message" as context and the object as message.
   *
   * Fix: inspect the FIRST argument — if it is a string, it is always the message.
   * Only treat it as context if it is a non-string truthy object.
   */
  private _log(level: LogLevel, contextOrMsg: unknown, extra?: unknown): void {
    if (typeof contextOrMsg === 'string') {
      // Message first: the second argument is structured context when it is an
      // object (arrays and primitives are not context).
      const extraCtx =
        typeof extra === 'object' && !Array.isArray(extra) ? (extra as Record<string, unknown>) : undefined;
      this._pushEntry(this._makeEntry(level, contextOrMsg, extraCtx));
      return;
    }

    if (contextOrMsg !== null && typeof contextOrMsg === 'object' && !Array.isArray(contextOrMsg)) {
      // Context first: the second argument is the message string, if present.
      const msg = String(extra ?? '');
      this._pushEntry(this._makeEntry(level, msg, contextOrMsg as Record<string, unknown>));
      return;
    }

    // Non-string, non-object first argument: coerce it to a message, or take a
    // trailing string when the first argument is absent or already consumed.
    const msg = typeof extra === 'string' ? extra : String(contextOrMsg ?? '');
    this._pushEntry(this._makeEntry(level, msg));
  }

  private _logError(level: LogLevel, ...args: unknown[]): void {
    if (args.length === 0) return;
    const [first, second, third] = args;

    if (first instanceof Error) {
      const message = typeof second === 'string' ? second : first.message;
      this._pushErrorEntry(level, message, undefined, first);
      return;
    }

    if (args.length >= 3) {
      const message = typeof third === 'string' ? third : second instanceof Error ? second.message : '';
      if (second instanceof Error) {
        this._pushErrorEntry(level, message, first as Record<string, unknown>, second);
      } else {
        this._pushEntry(this._makeEntry(level, message, first as Record<string, unknown>));
      }
      return;
    }

    if (second instanceof Error) {
      const message = typeof first === 'string' ? first : second.message;
      const context = typeof first === 'object' ? (first as Record<string, unknown>) : undefined;
      this._pushErrorEntry(level, message, context, second);
      return;
    }

    if (typeof first === 'string') {
      const context = typeof second === 'object' ? (second as Record<string, unknown>) : undefined;
      this._pushEntry(this._makeEntry(level, first, context));
      return;
    }

    this._pushEntry(this._makeEntry(level, second as string, first as Record<string, unknown>));
  }

  private _pushErrorEntry(
    level: LogLevel,
    message: string,
    context: Record<string, unknown> | undefined,
    error: Error,
  ): void {
    const entry = this._makeEntry(level, message, context);
    entry.error = {
      message: error.message,
      stack: error.stack,
      name: error.name,
    };
    this._pushEntry(entry);
  }
}
