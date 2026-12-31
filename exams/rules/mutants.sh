#!/usr/bin/env bash
# Plants one fault at a time in a copy of the core and builds the native half from it. The byte comparison must
# notice (mutant vs the real browser core), and so must the third opinion alone (mutant built for both would agree).
cd "$(dirname "$0")"; H=$PWD; rm -rf mut; mkdir mut; cp -r snap/core mut/core; rm -rf mut/core/target; mkdir -p mut/web; cp -r snap/web/bridge mut/web/bridge; cp -r par mut/par
sed -i "s|../snap/web|../web|" mut/par/Cargo.toml; sed -i "s|^target-dir.*|target-dir = \"$H/mut/target\"|" mut/par/.cargo/config.toml
try() { # name file sed-expression
  cp snap/core/src/$2 mut/core/src/$2; sed -i "$3" mut/core/src/$2; cmp -s snap/core/src/$2 mut/core/src/$2 && { echo "$1: NOT PLANTED"; return; }
  (cd mut/par && CARGO_BUILD_JOBS=1 nice cargo build --release 2>&1 | grep -E "^error" ); cp snap/core/src/$2 mut/core/src/$2
  for m in swift bulk step; do n=$([ $m = swift ] && echo 3000 || { [ $m = bulk ] && echo 800 || echo 120; })
    nice node web.mjs $m 900001 $n --model 1 --show 0 --par mut/target/release/par | sed -E "s/^RESULT .*\"mismatches\":([0-9]+).*\"opinions\":([0-9]+).*/$1 | $m $n histories | bytes \1 | third opinion \2/"; done; }
try "close at the same second counts" time.rs 's/closed_epoch < logged_at.epoch_secs/closed_epoch <= logged_at.epoch_secs/'
try "cutoff change off by one second" projections.rs 's/c.effective_from <= instant/c.effective_from < instant/'
try "ten pages becomes eleven" rules.rs 's/READING_PAGES_TARGET: u32 = 10/READING_PAGES_TARGET: u32 = 11/'
try "tolerance 15 becomes 14" water.rs 's/FILL_TOLERANCE_ML: i64 = 15/FILL_TOLERANCE_ML: i64 = 14/'
try "chug window includes minute 60" water.rs 's/\*epoch > window_start/*epoch >= window_start/'
try "week starts a day late" time.rs 's/(day_index - 1).div_euclid(7) + 1/(day_index - 2).div_euclid(7) + 1/'
try "offset seconds dropped" time.rs 's/checked_add(i64::from(self.tz_offset_secs))/checked_add(i64::from(self.tz_offset_secs \/ 3600 * 3600))/'
try "water floor removed" projections.rs 's/day.water_ml.saturating_add(p.ml).max(0)/day.water_ml.saturating_add(p.ml)/'
