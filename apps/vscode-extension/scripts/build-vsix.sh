#!/bin/bash
# Build the codecast VS Code / Cursor extension into a .vsix and stage it in
# apps/web/public/binaries. With --publish it also uploads the file to R2
# (https://dl.swarm.littlebird.ai/swarm-blame.vsix); see the end of this script.
#
# Built in an isolated copy so the monorepo's workspace: deps don't break a
# plain `npm install` inside the extension.
set -e
cd "$(dirname "$0")/.."
EXT_DIR="$(pwd)"
if [ "${1:-}" = "--publish" ]; then
  bash ../../scripts/lib/fork-guard.sh
fi
STAGE="$EXT_DIR/../../apps/web/public/binaries"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Copy sources (no node_modules/dist) into the isolated work dir.
rsync -a --exclude node_modules --exclude dist --exclude '*.vsix' "$EXT_DIR/" "$WORK/"
cd "$WORK"

npm install --silent
npx esbuild src/extension.ts --bundle --outfile=dist/extension.js \
  --external:vscode --format=cjs --platform=node --minify
npx --yes @vscode/vsce@3.9.2 package --no-dependencies -o swarm-blame.vsix

mkdir -p "$STAGE"
cp swarm-blame.vsix "$STAGE/swarm-blame.vsix"
cp swarm-blame.vsix "$EXT_DIR/swarm-blame.vsix"

echo ""
echo "Built swarm-blame.vsix → $STAGE/swarm-blame.vsix"

# Publish to R2 (https://dl.swarm.littlebird.ai/swarm-blame.vsix) when --publish is
# passed. Uses the same wrangler OAuth login as scripts/deploy-all.sh.
if [ "${1:-}" = "--publish" ]; then
  echo "Publishing to R2…"
  npx wrangler r2 object put "codecast/swarm-blame.vsix" \
    --file "$STAGE/swarm-blame.vsix" \
    --content-type "application/octet-stream" --remote
  echo "Live at https://dl.swarm.littlebird.ai/swarm-blame.vsix"
fi
