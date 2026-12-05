#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
input=${1:?Pass the installer .exe to test}
installer=$(cd "$(dirname "$input")" && pwd)/$(basename "$input")
docker run --rm --platform linux/amd64 --mount "type=bind,src=$installer,dst=/package/setup.exe,readonly" \
  --mount "type=bind,src=$root/tests/windows-launcher.test.ts,dst=/qa/windows-launcher.test.ts,readonly" \
  node:22.23.5-bookworm-slim sh -ec '
    apt-get update -qq && apt-get install --no-install-recommends -y -qq p7zip-full git >/dev/null
    mkdir /unpacked /studio && 7z x -y -o/unpacked /package/setup.exe >/dev/null
    archive=$(find /unpacked -name backend.tar.gz -print -quit)
    cd "$(dirname "$archive")"; echo "$(cat backend.sha256)  backend.tar.gz" | sha256sum -c -
    tar -xzf backend.tar.gz -C /studio
    mkdir /studio/tests && cp /qa/windows-launcher.test.ts /studio/tests
    cd /studio && runuser -u node -- env DEVSTUDIO_WINDOWS_TEST_ARCHIVE="$archive" ./bin/node --import tsx --test tests/windows-launcher.test.ts
  '
