/**
 * Why something failed, in one line.
 *
 * `err instanceof Error` is the shape every `catch` in this package asks, and it
 * was asked four times — three identical copies (`AntiEntropyProtocol`,
 * `HeartbeatProtocol`, `SnapshotBootstrap`) and a fourth inline in `AntiEntropy`.
 * The fourth is the one that mattered: it ran on a timer, so the branch it could
 * not reach was the branch no suite could exercise either, and a mutation run
 * reports an unreachable branch as an uncovered one.
 *
 * A thrown value does not have to be an `Error`. A string, a number, an object
 * from a peer's decoder — all of them reach a `catch`, and all of them have to
 * become a sentence an operator can read.
 */
export function reasonOf(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
