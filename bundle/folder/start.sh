#!/bin/sh
cd "$(dirname "$0")" || exit 1
# macOS marks downloaded files as blocked; clear that for this folder only.
if [ "$(uname)" = Darwin ]; then xattr -dr com.apple.quarantine . 2>/dev/null; fi
exec ./files/node files/launch.mjs "$@"
