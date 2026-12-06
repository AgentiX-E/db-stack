/**
 * Numeric limits that more than one layer has to agree on.
 *
 * `SUBMIT_PIPELINE_MAX` is the number of proposals the Raft adapter keeps in
 * flight. It is stated here, once, because a second statement of it is a bug
 * waiting to drift: an access face that queues 64 while the core accepts 16 has
 * moved the queue one hop away from the resource it protects, and the symptom is
 * a face that reports a healthy queue while the core reports rejections.
 *
 * The module deliberately has **no imports**. The access layer is required to
 * reach the number without reaching the consensus implementation — and a
 * dependency-free constant is the only way to state that requirement so a static
 * check can enforce it.
 */

/** Maximum concurrent in-flight proposals in the commit pipeline. */
export const SUBMIT_PIPELINE_MAX = 16;
