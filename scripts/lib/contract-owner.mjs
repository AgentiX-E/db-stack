/**
 * The scanner behind rule 13: who is allowed to compare contract identity.
 *
 * It lives in its own module for one reason: `scripts/check-gates.mjs` is itself
 * scanned by the rule it implements, and a rule that has to exempt its own file
 * because it contains a regular expression is a rule whose exemption list grows
 * every time it gets more precise. The patterns live here, the exemption is the file
 * they live in, and everything else in the repository is treated as code.
 *
 * What this can and cannot see is worth stating, because a gate that overstates its
 * reach teaches its reader to trust it too far. It sees an operator applied to one of
 * the two names on one line, in either order, plus `switch (...)` selection,
 * `localeCompare`, and `.includes(...)`. It does not see a comparison split across
 * lines, one reached through an alias (`const v = impl.contractVersion; v === w`), or
 * one hidden behind a generic helper. Rule 13's answer to the last of those is the
 * same as rule 10's: the repository exposes a single comparison function, and a
 * second one has to be imported from somewhere a reader can find.
 */

/** The two names whose comparison decides which implementation serves a name. */
export const CONTRACT_NAMES = Object.freeze([
  "contractVersion",
  "contractEpoch",
]);

/**
 * The shapes that count as a comparison.
 *
 * Both operand orders are here because `if (host.contractVersion === impl.contractVersion)`
 * and `if (0 > version.compare(other))` are the same defect written by two people.
 */
const PATTERNS = [
  /(?:contractVersion|contractEpoch)\s*(?:===|!==|==|!=|<=|>=|<|>)/,
  // `'1.1.0' < impl.contractVersion` is the same comparison as the other order: the
  // operand on the right may be reached through any number of member accesses.
  /(?:===|!==|==|!=|<=|>=|<|>)\s*[A-Za-z_$][\w$.]*\b(?:contractVersion|contractEpoch)\b/,
  /switch\s*\([^)]*(?:contractVersion|contractEpoch)/,
  /(?:contractVersion|contractEpoch)[^\n;]{0,40}localeCompare/,
  /(?:contractVersion|contractEpoch)[^\n;]{0,40}\.includes\(/,
];

/**
 * Every comparison of a contract name in the given files, with the line that holds it.
 *
 * Exemptions are a function so the caller decides them by path — the adjudicator and
 * this module — rather than by adding a marker comment to the code under test, which
 * is the sort of marker a future author copies into the file they are adding.
 */
export function findContractComparisons({
  files,
  readText,
  isExempt = () => false,
}) {
  const findings = [];
  for (const file of files) {
    if (isExempt(file)) continue;
    const text = readText(file);
    if (!text.includes("contractVersion") && !text.includes("contractEpoch"))
      continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (patternsMatch(line))
        findings.push({ file, line: index + 1, text: line.trim() });
    }
  }
  return findings;
}

function patternsMatch(line) {
  return PATTERNS.some((pattern) => pattern.test(line));
}
