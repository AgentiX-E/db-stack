/**
 * Named stream failures.
 *
 * A stream has three ways to be wrong that look identical from the outside if
 * they are not named: reading past what the group has committed, reading when
 * no source can vouch for a position at all, and reading across groups when one
 * of them cannot vouch for itself. Every one of these must be a distinct,
 * machine-readable refusal with the numbers that produced it — never a short
 * read, never an empty array, never a silent clamp.
 */

/** Stable, machine-readable codes for stream refusals. */
export type WalStreamErrorCode =
  /** A caller demanded a watermark the group has not reached yet. */
  | 'E_WATERMARK_NOT_REACHED'
  /** A caller asked for a stream-level position but none was configured. */
  | 'E_WATERMARK_SOURCE_MISSING'
  /** A cross-group read was requested while one or more groups could not vouch. */
  | 'NON_GLOBAL_SNAPSHOT';

/** Detail carried by `E_WATERMARK_NOT_REACHED`. */
export interface WatermarkNotReachedDetail {
  /** The watermark the caller required. */
  readonly requested: number;
  /** The watermark the stream could actually vouch for. */
  readonly published: number;
  /** Whether retrying later can succeed. */
  readonly retryable: true;
}

/** Detail carried by `NON_GLOBAL_SNAPSHOT`. */
export interface NonGlobalSnapshotDetail {
  /** Groups that could not vouch for a position, in report order. */
  readonly groups: string[];
  /** Whether retrying later can succeed. */
  readonly retryable: true;
}

/**
 * A refusal from the WAL stream, carrying its code and the numbers behind it.
 *
 * Extends `Error` so existing `catch` sites keep working; the `code` is the
 * stable discriminant, never the message text.
 */
export class WalStreamError extends Error {
  readonly code: WalStreamErrorCode;
  readonly detail: WatermarkNotReachedDetail | NonGlobalSnapshotDetail | undefined;

  constructor(code: WalStreamErrorCode, message: string, detail?: WatermarkNotReachedDetail | NonGlobalSnapshotDetail) {
    super(message);
    this.name = 'WalStreamError';
    this.code = code;
    this.detail = detail;
  }

  /** `E_WATERMARK_NOT_REACHED` with both numbers attached. */
  static notReached(requested: number, published: number): WalStreamError {
    return new WalStreamError(
      'E_WATERMARK_NOT_REACHED',
      `requested watermark ${String(requested)} has not been reached; the group has published ${String(published)}`,
      { requested, published, retryable: true },
    );
  }

  /** `E_WATERMARK_SOURCE_MISSING` for a stream that was never bound to a group. */
  static sourceMissing(): WalStreamError {
    return new WalStreamError(
      'E_WATERMARK_SOURCE_MISSING',
      'no watermark source is configured: the stream cannot certify what has been committed',
    );
  }

  /** `NON_GLOBAL_SNAPSHOT` naming every group that could not vouch. */
  static nonGlobal(groups: string[]): WalStreamError {
    return new WalStreamError(
      'NON_GLOBAL_SNAPSHOT',
      `a cross-group read requires every group to vouch for its position; ${String(groups.length)} could not: ${groups.join(', ')}`,
      { groups, retryable: true },
    );
  }
}
