#!/bin/sh
set -eu
cd "$(dirname "$(readlink -f "$0")")"
exec ./runtime/node desktop.mjs "$@"
