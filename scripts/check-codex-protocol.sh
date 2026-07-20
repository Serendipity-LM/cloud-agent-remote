#!/bin/sh
set -eu

tmp_dir="${TMPDIR:-/tmp}/cloud-agent-remote-codex-protocol"
rm -rf "$tmp_dir"
mkdir -p "$tmp_dir"

codex app-server generate-ts --out "$tmp_dir" --experimental

for file in \
  InitializeParams.ts \
  v2/ThreadListParams.ts \
  v2/ThreadStartParams.ts \
  v2/ThreadResumeParams.ts \
  v2/ThreadArchiveParams.ts \
  v2/TurnStartParams.ts \
  v2/TurnSteerParams.ts \
  v2/TurnInterruptParams.ts \
  v2/UserInput.ts
do
  test -s "$tmp_dir/$file"
done

grep -q '"type": "localImage"' "$tmp_dir/v2/UserInput.ts"

echo "Codex app-server protocol contains the required MVP types."
