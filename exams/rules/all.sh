#!/usr/bin/env bash
cd "$(dirname "$0")"; W=${1:-2}
./campaign.sh $W swift 1 2000000 50000 20
./campaign.sh $W bulk 1 100000 5000 5
./campaign.sh $W step 1 60000 1500 5
./campaign.sh $W fuzz 1 60000 5000 5
./campaign.sh $W poison 1 60000 20000 0
