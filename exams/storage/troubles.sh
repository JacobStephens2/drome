#!/usr/bin/env bash
# troubles.sh <seed>: every storage fault in every engine. Each command stays under 9 minutes.
cd "$(dirname "$0")"; s=$1; run() { nice -n 5 node --no-warnings "$@" 2>&1 | grep --line-buffered -E "FAIL|RESULT|Error"; }
for e in chromium firefox webkit; do run trouble.mjs $e reload $s 120; run trouble.mjs $e close $s 60; run trouble.mjs $e quota $s 60; run trouble.mjs $e tabs $s 25; run trouble.mjs $e disk $s 30; run trouble.mjs $e silent $s 8; done
for e in chromium firefox webkit; do run guest.mjs $e $s 60; done
run trouble.mjs chromium realtabs $s 25; STORAGE=1 run kill.mjs webkit $s 100 log
