#!/usr/bin/env bash
# Woodpecker step: build (release.yml).
# Requires: .claude-code-version (written by ci/check-version.sh).
set -e

VERSION=$(cat .claude-code-version)
echo "Extracting contracts for Claude Code v$VERSION..."
# gitea#6: fetch schemastore.org schemas alongside Zod extraction so
# the linter ships with both runtime-truth and curated copies (the
# latter is used as the sole source for marketplace + keybindings).
# First, because a release with no JS source is synced by asking its binary
# about candidate names and these schemas supply some of them
# (oleks/claudecode-linter#61). That mode runs the linux-x64 binary, so on any
# other agent architecture the next line stops with a message saying so.
npx tsx scripts/fetch-schemastore.ts
npx tsx scripts/extract-contracts.ts --changelog
npx tsx scripts/extract-plugin-schema.ts
npx tsx scripts/generate-contracts.ts
npm run build
npm test
