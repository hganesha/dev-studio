#!/usr/bin/env bash
set -eu
exec node --import tsx "$(dirname "$0")/demo-node-service.ts"
