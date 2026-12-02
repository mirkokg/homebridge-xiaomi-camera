#!/bin/sh
# Builds bin/go2rtc-diff: go2rtc's ORIGINAL Xiaomi/TUTK code behind a JSON
# line protocol, used by test/go-diff.spec.ts for differential testing.
# The go2rtc source is copied (never modified in place).
set -e
cd "$(dirname "$0")"
# Use GO2RTC_SRC if set, otherwise a shallow clone of go2rtc from GitHub.
if [ -n "$GO2RTC_SRC" ]; then
  SRC="$GO2RTC_SRC"
else
  SRC="$(pwd)/go2rtc-src"
  if [ ! -d "$SRC" ]; then
    git clone --depth 1 "${GO2RTC_REPO:-https://github.com/AlexxIT/go2rtc.git}" "$SRC"
  fi
fi
rm -rf go2rtc && mkdir go2rtc
cp -R "$SRC"/. go2rtc/
cp shims/cs2_shim.go go2rtc/pkg/xiaomi/miss/cs2/zz_diff_shim.go
cp shims/tutk_shim.go go2rtc/pkg/tutk/zz_diff_shim.go
cp shims/miss_shim.go go2rtc/pkg/xiaomi/miss/zz_diff_shim.go
cp shims/legacy_shim.go go2rtc/pkg/xiaomi/legacy/zz_diff_shim.go
GOFLAGS=-mod=mod go mod tidy >/dev/null 2>&1 || true
go build -o bin/go2rtc-diff .
echo "built $(pwd)/bin/go2rtc-diff from $SRC"
