#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
out=${1:?Pass an output directory for the unsigned installer}
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
# Send only distribution inputs. Local repositories, credentials and Studio data stay outside the context.
git -C "$root" ls-files -z -- package.json package-lock.json apps adapters packages fixtures registries \
  scripts/api-docs.mjs docs/openapi.yaml docs/model-proxy.openapi.yaml |
  COPYFILE_DISABLE=1 tar -C "$root" -cf - --null -T - |
  tar -xf - -C "$stage"
docker buildx build --platform linux/amd64 -f "$stage/apps/desktop-windows/installer/Dockerfile" --output "type=local,dest=$out" "$stage"
