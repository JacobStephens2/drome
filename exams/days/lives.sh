#!/usr/bin/env bash
# lives.sh <seed> <engine>...: 75 offline days per engine, 19 days to a command (a few minutes each), then the sync part.
cd "$(dirname "$0")"; s=$1; shift; for e in "$@"; do for d in "0 18" "19 37" "38 56" "57 74"; do node --no-warnings life.mjs $e $s $d 2>&1 | grep --line-buffered -E "FAIL|RESULT|rror" || true; grep "\"$e\"" results.jsonl | tail -1 | grep -q '"failures":0' || break; done; rm -rf lives/$e-$s.keep; cp -r lives/$e-$s lives/$e-$s.keep; node --no-warnings sync.mjs $e $s 2>&1 | grep --line-buffered -E "FAIL|RESULT|equal|step"; done
