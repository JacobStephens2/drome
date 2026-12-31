#!/usr/bin/env bash
# kills.sh <first seed> <rounds>: per round, per engine: 100 kills under logging and 40 under start and reset. Each command under 9 minutes.
cd "$(dirname "$0")"; for ((i=0;i<$2;i++)); do s=$(($1+i)); for e in chromium firefox webkit; do nice -n 5 node --no-warnings kill.mjs $e $s 100 log; nice -n 5 node --no-warnings kill.mjs $e $s 40 start; done; done 2>&1 | grep --line-buffered -E "FAIL|RESULT|rror"
