#!/usr/bin/env bash
# Record per-second /proc CPU and network counters during CI jobs.
#
#   scripts/ci/sample.sh FILE
set -eu
file=$1
cpu=$(sed -n 's/^model name[[:space:]]*: //p' /proc/cpuinfo | head -1)
[ -n "$cpu" ] || cpu=$(sed -n 's/^CPU \(implementer\|part\)[[:space:]]*: /\1 /p' /proc/cpuinfo | head -2 | paste -sd ' ')
echo "CPU: $cpu; image: ${ImageOS:-} ${ImageVersion:-}"
mkdir -p "$(dirname "$file")"
sample() {
  while :; do
    echo "$(date +%s%3N) $(head -1 /proc/stat) $(awk 'NR > 2 && $1 != "lo:" { r += $2; t += $10 } END { print r, t }' /proc/net/dev)"
    sleep 1
  done
}
sample > "$file" 2>/dev/null &
