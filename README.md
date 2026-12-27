# claudecode-linter

[![CI](https://github.com/retif/claudecode-linter/actions/workflows/ci.yml/badge.svg)](https://github.com/retif/claudecode-linter/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/claudecode-linter)](https://www.npmjs.com/package/claudecode-linter)
[![license](https://img.shields.io/npm/l/claudecode-linter)](https://github.com/retif/claudecode-linter/blob/main/LICENSE)
[![Socket Badge](https://socket.dev/api/badge/npm/package/claudecode-linter)](https://socket.dev/npm/package/claudecode-linter)

**Catch broken [Claude Code](https://docs.anthropic.com/en/docs/claude-code) plugins and config before Claude Code does.**

Claude Code reports a bad `plugin.json`, hook or MCP server only when a session starts. Much of the rest it drops without a word: a skill in the wrong folder, a hook script that doesn't exist, an `@import` five levels deep. `claudecode-linter` finds these in your editor or CI, with the file and field that is wrong.

- **The same checks Claude Code runs.** The schemas are extracted from Claude Code's own validators, and each release is checked against the Claude Code binary itself, so an error here is one Claude Code would raise.
- **Every artifact type.** Plugin manifests, skills, agents, commands, hooks, MCP servers, settings, `CLAUDE.md`, LSP servers, monitors, marketplaces and keybindings.
- **Broken references.** Hook scripts, `@imports`, skills an agent names and component paths in `plugin.json` must exist, and files in the wrong place are flagged.
- **Rules aware of scope.** User, project and plugin files are judged by the rules that apply where they live.
- **Auto-fix.** `--fix` and `--format` repair what can be repaired mechanically.
- **Built for CI.** JSON output, per-rule severity in `.claudecode-lint.yaml` and a non-zero exit on errors.

![demo](assets/demo.gif)

## Quick start

```bash
npx claudecode-linter path/to/your-plugin/
```

Here it is on a small plugin with six common mistakes:

```
$ claudecode-linter acme-tools/

acme-tools/.claude-plugin/plugin.json
  error  "name" must be kebab-case (got "Acme Tools")  plugin-json/name-kebab-case:1:3
  warn   "version" should be valid semver (got "1.0")  plugin-json/version-semver:1:25

acme-tools/agents/reviewer.md
  warn   Skill "rollback" was not found in this plugin, the project's .claude/skills or ~/.claude/skills.  agent-md/skills-exist:5

acme-tools/hooks/hooks.json
  warn   Hook command in PreToolUse references "${CLAUDE_PLUGIN_ROOT}/scripts/guard.sh", which does not exist (/work/acme-tools/scripts/guard.sh)  hooks-json/script-exists:1:14

acme-tools/.mcp.json
  error  /mcpServers/acme-api/type: must be one of ["stdio", "sse", "sse-ide", "ws-ide", "http", "streamable-http", "ws", "sdk", "claudeai-proxy"]  mcp-json/schema-valid:1:3
  warn   Server "acme-api" has URL but type is "websocket" (expected one of http, streamable-http)  mcp-json/type-matches-transport:1:19

acme-tools/skill/rollback/SKILL.md
  warn   SKILL.md is at a non-canonical path; Claude Code reads skill manifest only from `skills/*/SKILL.md` (relative to plugin root) and silently ignores copies elsewhere. Move the file there or rename it.  misplaced-file/canonical-location

2 errors, 5 warnings
```

Claude Code would start this plugin without the `rollback` skill and without the MCP server, and with a guard hook that points at a script that isn't there. It never mentions the skill at all.

## Install

```bash
npm install -g claudecode-linter     # then: claudecode-linter path/
npx claudecode-linter path/          # or run without installing
```

Container images and a build from source are described under [Running on untrusted plugins](#running-on-untrusted-plugins) and [Development](#development).

## What it checks

Point it at a plugin, a project or `~/.claude`. It finds every artifact by its conventional path and applies the rules for that type.

| Type | Files | Rules |
|------|-------|-------|
| `plugin-json` | `.claude-plugin/plugin.json` | 15 |
| `skill-md` | `skills/*/SKILL.md` | 17 |
| `agent-md` | `agents/*.md` | 20 |
| `command-md` | `commands/*.md` | 10 |
| `hooks-json` | `hooks/hooks.json` | 11 |
| `settings-json` | `settings.json`, `settings.local.json` | 26 |
| `mcp-json` | `.mcp.json`, `mcp.json` | 18 |
| `claude-md` | `CLAUDE.md` | 13 |
| `lsp-json` | `.lsp.json` | 3 |
| `monitors-json` | `monitors/monitors.json` | 3 |
| `marketplace-json` | `.claude-plugin/marketplace.json` | 2 |
| `keybindings-json` | `keybindings.json`, `.claude/keybindings.json` | 2 |
| `misplaced-file` | any of the above at a path Claude Code never reads | 1 |

Skills, agents and commands are also found under a project's `.claude/`. `claudecode-linter --list-rules` prints every rule with its default severity.

The rules fall into four groups.

### Schema validation: what Claude Code would reject

Eleven `*/schema-valid` rules validate each file against a JSON Schema. Nine of those schemas (`plugin-json`, `settings-json`, `skill-md`, `agent-md`, `command-md`, `hooks-json`, `mcp-json`, `lsp-json`, `monitors-json`) are **extracted from the Claude Code bundle itself**, from the validators the runtime calls `.safeParse()` on. Up to Claude Code 2.1.337 they were re-extracted on every release. Later releases ship no JavaScript to extract from, so those schemas are carried forward, and on each release the set of names the linter accepts (plugin.json keys, hook events and types, settings keys, tools) is corrected by asking the release's own `claude plugin validate` and `claude doctor`. A field's *type* that changed after 2.1.337 is not picked up this way. `marketplace-json` and `keybindings-json` have no validator in the bundle, so they use the [schemastore.org](https://www.schemastore.org) schemas.

This catches:

- **missing required fields**, e.g. an LSP server without `extensionToLanguage`;
- **wrong types**, e.g. `name: 42`;
- **invalid enum values**, e.g. `transport: "websocket"` where only `stdio` and `socket` exist;
- **the wrong branch of a union**, e.g. an MCP server `type` no transport accepts;
- **unknown fields in strict objects**, e.g. editor-LSP keys like `filetypes` inside an LSP server config.

The schemas never reject more than Claude Code does. Where Claude Code accepts unknown keys, they are reported separately by the advisory `no-unknown-*` rules.

### Broken references: what Claude Code would drop silently

| Rule | Checks |
|------|--------|
| `hooks-json/script-exists`, `settings-json/hook-script-exists` | `${CLAUDE_PLUGIN_ROOT}/…` and `${CLAUDE_PROJECT_DIR}/…` paths in command hooks exist |
| `plugin-json/component-paths-exist` | the `commands`, `agents`, `skills`, `hooks`, `mcpServers`, `lspServers`, `outputStyles` and `monitors` paths exist |
| `agent-md/skills-exist` | every `skills:` entry exists in the plugin, the project or `~/.claude/skills` |
| `agent-md/mcp-tools-resolve` | MCP tools a plugin agent names use the plugin-namespaced form, and a plugin it depends on is declared |
| `claude-md/import-resolves` | `@path` imports, followed recursively, resolve to files |
| `claude-md/import-circular`, `claude-md/import-depth` | no import cycles, and no import more than 4 hops deep (Claude Code drops the 5th) |
| `skill-md/referenced-files-exist` | relative links and images in a SKILL.md body exist |
| `misplaced-file/canonical-location` | an artifact sits where Claude Code actually reads it |

Import resolution follows Claude Code's loader. Code fences, code spans and HTML comments are skipped, and `#fragments` are stripped. A bare `@name` with no extension is not treated as a file. Only Markdown inside the project root is followed for nested imports, and anything outside it is only checked for existence. Paths that use `$VAR`, `~` or globs can't be resolved statically and are skipped.

### Scope: right field, wrong file

Where a file lives decides what it may contain. `claudecode-linter` classifies each file as **user** (`~/.claude/`), **project** (`.claude/` and `.mcp.json` in a repository) or **plugin**, and applies the matching rules. `settings-json/scope-field`, for example, flags a user-only setting written into a project's settings file, where Claude Code ignores it. To lint only one scope, pass `--scope user|project|subdirectory`.

### Quality and conventions

The remaining rules are advice rather than load failures:

- **Naming:** kebab-case names, valid semver, an SPDX licence.
- **Descriptions:** a skill or agent description that tells Claude when to use it, kept within the length Claude Code's skill listing shows before it truncates.
- **Tools and permissions:** known tool names in `allowed-tools`, and permission rules with valid syntax.
- **Secrets and file size:** no secrets in `CLAUDE.md`, and a sensible file length.

These are mostly warnings and are easy to tune (see [Configuration](#configuration)).

## Usage

```bash
claudecode-linter [paths...]                 # lint (the default mode); no path = current directory
claudecode-linter --fix path/                # fix what can be fixed, then lint the result
claudecode-linter --fix-dry-run path/        # show the fixes as a diff, write nothing
claudecode-linter --format path/             # only format; no lint output
claudecode-linter --detect path/             # print the artifact types found; exit 0 if any
```

| Option | |
|--------|-|
| `--output human\|json` | output format (default `human`) |
| `--quiet` | errors only |
| `--scope user\|project\|subdirectory` | lint only files of one scope |
| `--ignore <globs>` | comma-separated glob patterns to skip |
| `--rule <id>` | run a single rule |
| `--enable <ids>`, `--disable <ids>` | comma-separated rule IDs to switch on or off for this run |
| `--config <file>` | use this config file |
| `--list-rules` | print every rule with its default severity |
| `--init [dir]` | write a config file listing every rule |

### Fixing and formatting

`--format` and `--fix` run the same fixers. `--format` reports what changed, and `--fix` also lints the result and shows only what is left:

```
$ claudecode-linter --fix-dry-run my-plugin/

--- my-plugin/skills/deploy/SKILL.md
+++ my-plugin/skills/deploy/SKILL.md (fixed)
 ---
-name: My Deploy Skill
+name: my-deploy-skill
-description: Use when the user asks to "deploy": handles staging and production.
+description: 'Use when the user asks to "deploy": handles staging and production.'
 ---
```

JSON and Markdown layout comes from [prettier](https://prettier.io/). The rest is specific to each artifact:

| Artifact | Fixes |
|----------|-------|
| `plugin-json` | canonical key order, tab indentation |
| `hooks-json` | sorted keys |
| `mcp-json` | sorted server names, canonical field order |
| `settings-json` | canonical key order, sorted permission arrays |
| `skill-md`, `agent-md`, `command-md` | normalised frontmatter YAML, kebab-case names, quoting of values YAML would misread |
| `claude-md` | a blank line before each heading |

## In CI and git hooks

**GitHub Actions:**

```yaml
- uses: actions/setup-node@v6
  with:
    node-version: 22
- run: npx claudecode-linter .
```

The job fails on any error-severity finding. Add `--quiet` to keep the log to errors only, or `--output json` to feed another tool.

**A git hook that only runs in repositories containing Claude Code artifacts:**

```bash
claudecode-linter --detect . >/dev/null 2>&1 && claudecode-linter .
```

**Exit codes:**

| Code | Meaning |
|------|---------|
| 0 | no errors (warnings allowed) |
| 1 | errors found |
| 2 | fatal error |

## Configuration

```bash
claudecode-linter --init          # write .claudecode-lint.yaml here, listing every rule
claudecode-linter --init ~        # or in your home directory, to apply everywhere
```

The config is looked up in this order: `.claudecode-lint.yaml` (or `.yml`) in the current directory, then in `$HOME`, then the built-in defaults.

```yaml
rules:
  claude-md/no-todo-markers: false        # turn a rule off
  skill-md/body-word-count: info          # change its severity
  skill-md/description-max-length:
    max: 2048                             # rule options
```

`skill-md/description-max-length` defaults to 1536 characters. That is where Claude Code's skill listing truncates a description, set by Claude Code's `skillListingMaxDescChars` setting. If you raise that setting, raise `max` to match.

## Running on untrusted plugins

`claudecode-linter` is a **static analyzer**. It parses the files it inspects and never runs them: no hooks are executed, no MCP servers are started, and there is no `eval` or `child_process`. Linting trusted code needs no isolation.

For **untrusted** plugins, especially with `--fix` (which writes to disk), run it confined. It is verified to work fully confined:

- no network;
- a read-only root filesystem;
- all capabilities dropped and `no-new-privileges`;
- a non-root user;
- only the target directory mounted.

**Docker.** Two multi-arch (`linux/amd64`, `linux/arm64`) images are published to GHCR:

| Image | Built from |
|-------|-----------|
| `ghcr.io/retif/node-claudecode-linter` | `Dockerfile` on `node:24-alpine` (default) |
| `ghcr.io/retif/bun-claudecode-linter` | `Dockerfile.compile`, a `bun build --compile` single binary (~44 MB compressed) |

```bash
# lint (read-only mount)
docker run --rm --network none --read-only --tmpfs /tmp \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
  -v "$PWD":/work:ro -w /work  ghcr.io/retif/node-claudecode-linter  /work

# fix (read-write mount)
docker run --rm --network none --read-only --tmpfs /tmp \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
  -v "$PWD":/work -w /work  ghcr.io/retif/node-claudecode-linter  --fix /work
```

**bubblewrap.** On Linux without Docker, `--unshare-all` cuts the network, and nothing is writable except the target directory under `--fix`:

```bash
# lint
bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp \
  --unshare-all --die-with-parent --chdir "$PWD" \
  claudecode-linter "$PWD"

# fix: the later --bind makes just the target writable
bwrap --ro-bind / / --bind "$PWD" "$PWD" --dev /dev --proc /proc --tmpfs /tmp \
  --unshare-all --die-with-parent --chdir "$PWD" \
  claudecode-linter --fix "$PWD"
```

You can replace `--ro-bind / /` with narrower `--ro-bind` entries (e.g. `/usr`, `/nix` and the target) to limit what can be read. [`SECURITY.md`](SECURITY.md) has the full security model and how to report a vulnerability.

## Versioning

The version tracks the Claude Code release whose validators it was built from. `2.1.69` is synced with Claude Code v2.1.69. A fix to the linter alone ships as `2.1.69-patch.1`, `-patch.2` and so on, and the next Claude Code release supersedes them. A scheduled job checks for a new Claude Code version every six hours, syncs the contracts with it, tests and publishes.

## Development

```bash
git clone https://github.com/retif/claudecode-linter
cd claudecode-linter
npm ci && npm run build && npm test
node dist/index.js path/to/plugin/
```

Node 22.12 or later is needed for the test suite.

**Refreshing the contracts** from a Claude Code release:

```bash
npm run extract-contracts                       # latest Claude Code (or: -- --version 2.1.58)
npm run generate-contracts                      # regenerate src/contracts.ts
npm run build && npm test
```

`-- --changelog` also writes `CHANGELOG_ENTRY.md`, the drift report the release job publishes. How the extractor works and how a release reaches npm are covered in [`CLAUDE.md`](CLAUDE.md) and [`docs/RELEASING.md`](docs/RELEASING.md). Merging a fix does not release it.

## License

MIT
