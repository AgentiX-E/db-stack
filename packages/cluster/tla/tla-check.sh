#!/usr/bin/env bash
# tla-check.sh — run TLC over every bounded Raft specification.
#
# The specifications are bounded by MaxTerm and MaxLog so their state graphs
# are finite; JointConfig additionally bounds Values to one symbol.
# `-deadlock` is required: a bounded run always ends in a state where no term
# can be incremented further, and that terminal state is the boundary of the
# explored space rather than a failure. A run passes only when TLC reports
# "Model checking completed. No error has been found." for every model.
#
# Usage: bash tla/tla-check.sh [model.tla ...]
#
# tla2tools.jar is downloaded on first use from the pinned release and verified
# against its SHA-256 digest; set TLA_JAR to point at a pre-fetched copy.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TLA_VERSION="1.8.0"
# tlaplus re-uploaded the v1.8.0 release again on 2026-12-24 (current asset id
# 936560269, created_at 2026-12-24T20:16:22Z). The digest below is the one GitHub
# reports in the release asset's `digest` field for that asset, not a value taken
# from the download: the pin still refuses anything GitHub does not vouch for.
TLA_SHA256="9b36e67cd0e1200c7c9cb7cb33ee3b23ace9df55d15e90a9a939f04a5a771ea1"
TLA_URL="https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar"
TLA_JAR="${TLA_JAR:-${SCRIPT_DIR}/tla2tools.jar}"

checksum() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

if [ ! -f "$TLA_JAR" ]; then
  echo "Fetching tla2tools ${TLA_VERSION}..."
  if ! curl -sLf --connect-timeout 15 --max-time 120 -o "$TLA_JAR" "$TLA_URL"; then
    echo "ERROR: could not download tla2tools.jar from ${TLA_URL}"
    exit 1
  fi
fi

actual="$(checksum "$TLA_JAR")"
if [ "$actual" != "$TLA_SHA256" ]; then
  echo "ERROR: tla2tools.jar checksum ${actual} does not match pinned ${TLA_SHA256}"
  exit 1
fi

if ! command -v java >/dev/null 2>&1; then
  echo "ERROR: java is required to run TLC"
  exit 1
fi

# Distinct-state floors: a model that collapses to a handful of states still exits 0
# with "No error found", so the gate also refuses a vacuous exploration. Raise a floor
# only together with the model change that justifies it. Models passed on the command
# line without a floor are checked for errors only.
min_states_for() {
  case "$(basename "$1" .tla)" in
    JointConsensus) echo 700 ;;
    JointConsensusElection) echo 230 ;;
    LogReplication) echo 300000 ;;
    JointConfig) echo 500000 ;;
    CommitLiveness) echo 8 ;;
    *) echo 0 ;;
  esac
}

MODELS=("$@")
if [ "${#MODELS[@]}" -eq 0 ]; then
  MODELS=("$SCRIPT_DIR/JointConsensus.tla" "$SCRIPT_DIR/JointConsensusElection.tla" "$SCRIPT_DIR/LogReplication.tla" "$SCRIPT_DIR/JointConfig.tla" "$SCRIPT_DIR/CommitLiveness.tla")
fi
WORKERS="${TLA_WORKERS:-4}"

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

failed=0
for model in "${MODELS[@]}"; do
  name="$(basename "$model" .tla)"
  cfg="${model%.tla}MC.cfg"
  log="$WORKDIR/${name}.log"
  echo "Model checking ${name} (config $(basename "$cfg"))..."
  if [ -f "$cfg" ]; then
    rc=0
    java -Xmx2g -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -modelcheck -deadlock \
      -workers "$WORKERS" -metadir "$WORKDIR/states-${name}" -config "$cfg" "$model" >"$log" 2>&1 || rc=$?
  else
    rc=0
    java -Xmx2g -XX:+UseParallelGC -cp "$TLA_JAR" tlc2.TLC -modelcheck -deadlock \
      -workers "$WORKERS" -metadir "$WORKDIR/states-${name}" "$model" >"$log" 2>&1 || rc=$?
  fi
  if [ "$rc" -ne 0 ] || ! grep -q "Model checking completed. No error has been found." "$log"; then
    echo "FAIL: ${name} (exit ${rc})"
    tail -40 "$log"
    failed=1
    continue
  fi
  summary="$(grep -E "states generated" "$log" | tail -1 | sed 's/^[[:space:]]*//')"
  distinct="$(printf '%s\n' "$summary" | sed -n 's/.* \([0-9][0-9]*\) distinct states found.*/\1/p')"
  floor="$(min_states_for "$model")"
  if [ -z "$distinct" ] || [ "$distinct" -lt "$floor" ]; then
    echo "FAIL: ${name} explored ${distinct:-no} distinct states, below the floor of ${floor}"
    failed=1
    continue
  fi
  echo "PASS: ${name} — ${summary}"
done

if [ "$failed" -ne 0 ]; then
  exit 1
fi
echo "TLC passed for ${#MODELS[@]} model(s)."
