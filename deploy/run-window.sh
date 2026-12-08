#!/usr/bin/env bash
# Runs the trader until an IST clock time (or for a number of test minutes), then stops it cleanly.
# Usage: run-window.sh HH:MM [test_minutes] [max_minutes]
set -u
end_ist="$1"
test_minutes="${2:-0}"
max_minutes="${3:-0}"
now=$(date +%s)
if [ "$test_minutes" != "0" ]; then
  secs=$((test_minutes * 60))
else
  end=$(TZ=Asia/Kolkata date -d "today $end_ist" +%s)
  secs=$((end - now))
fi
if [ "$max_minutes" != "0" ] && [ "$secs" -gt $((max_minutes * 60)) ]; then
  secs=$((max_minutes * 60))
fi
if [ "$secs" -le 0 ]; then
  echo "Past $end_ist IST already; nothing to run."
  exit 0
fi
mkdir -p "$TRADER_DATA_DIR"
echo "Running the paper trader for $((secs / 60)) minutes."
timeout --signal=INT "${secs}s" node dist/trader/main.js run
code=$?
# 124: stopped by the timeout as planned.
if [ "$code" -eq 0 ] || [ "$code" -eq 124 ] || [ "$code" -eq 130 ]; then exit 0; fi
exit "$code"
