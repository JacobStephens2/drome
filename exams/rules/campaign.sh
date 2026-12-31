#!/usr/bin/env bash
# campaign.sh <workers> <mode> <first> <total> <chunk> <model every>: seeds in chunks of a few minutes, resumable, one line each in results.jsonl
cd "$(dirname "$0")"; W=$1 M=$2 F=$3 T=$4 C=$5 K=$6
C0=$(cat core/COMMIT)
for ((s=F; s<F+T; s+=C)); do grep -q "\"mode\":\"$M\",\"first\":$s,\"count\":$C,.*\"commit\":\"$C0\"" results.jsonl 2>/dev/null || echo $s; done |
 xargs -P "$W" -I{} sh -c 'nice -n 19 node web.mjs '"$M"' {} '"$C"' --model '"$K"' > out/'"$M"'-{}.txt 2>&1; grep "^RESULT" out/'"$M"'-{}.txt | sed "s/^RESULT {/{/; s/}$/,\"commit\":\"'"$C0"'\"}/" >> results.jsonl; [ -s out/'"$M"'-{}.txt ] || echo "chunk {} died" >> died.txt'
