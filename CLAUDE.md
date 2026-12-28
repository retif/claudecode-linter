# CLAUDE.md

## Project Overview

`claudecode-linter` is a standalone TypeScript CLI that lints and auto-fixes Claude Code plugins and configuration files. It validates 8 artifact types with scope-aware rules, configurable severity, and human/JSON output.

## Build & Test

```bash
npm run build               # tsc → dist/
npm test                    # vitest run (165 tests)
npm run dev                 # tsc --watch
npm run extract-contracts   # pull contracts from latest Claude Code (Zod + schemastore)
npm run fetch-schemastore   # refresh contracts/schemastore/ only
npm run fetch-module-replacements  # refresh contracts/module-replacements/ snapshot
npm run generate-contracts  # regenerate src/contracts.ts from JSON
npm run knip                # find unused exports/dependencies
npm run check-deps          # check deps against the vendored module-replacements snapshot
```

## Usage

```bash
claudecode-linter [paths...]              # lint current dir or specified paths
claudecode-linter --scope user ~/.claude  # filter by scope
claudecode-linter -f .                    # auto-fix fixable issues
claudecode-linter --output json .         # JSON output
claudecode-linter --quiet .               # errors only
```

## Architecture

```
src/
  index.ts          CLI entry (commander)
  types.ts          Core types: LintDiagnostic, Severity, ArtifactType, Linter, Fixer, ConfigScope
  contracts.ts      Auto-generated contract constants (tools, events, fields, colors, models)
  plugin-schema.ts  Lazy loader + Ajv compilation for plugin/lsp/monitors JSON Schemas
  config.ts         Load .claudecode-lint.yaml, merge with CLI flags
  discovery.ts      Find artifacts by convention, detect scope (user/project/subdirectory)
  linters/          One file per artifact type, each exports a Linter
  fixers/           Auto-fix implementations (plugin-json key sorting, frontmatter normalization)
  formatters/       Output formatting (human with picocolors, JSON, GitHub annotations)
  utils/            Shared helpers (YAML frontmatter parser, kebab-case validation)
contracts/
  claude-code-contracts.json  Extracted contracts from Claude Code (source of truth)
  plugin.schema.json          Auto-extracted JSON Schema for plugin.json (Zod → JSON Schema)
  lsp.schema.json             Auto-extracted JSON Schema for .lsp.json
  monitors.schema.json        Auto-extracted JSON Schema for monitors/monitors.json
  module-replacements/        Vendored es-tooling/module-replacements snapshot + provenance
scripts/
  extract-contracts.ts        AST-based extractor: contract sets (tools, events, fields…)
  extract-plugin-schema.ts    Zod → JSON Schema walker for plugin/lsp/monitors validators
  generate-contracts.ts       Codegen: reads JSON → writes src/contracts.ts
  lib/bun-graph.ts            Bun module-graph reader + the "no JS source" proof
  lib/engine.ts               Runs the Claude Code binary as a validator oracle
  lib/engine-sync.ts          Engine mode: carried contracts corrected by the binary
  fetch-module-replacements.ts  Vendors the module-replacements manifests (deliberate refresh)
  check-deps.ts               Offline dependency gate over the vendored snapshot
tests/
  linters/          Test files matching src/linters/ 1:1
  scripts/          Unit tests for the Zod walker (extract-plugin-schema.test.ts)
  fixtures/         valid-plugin/ (complete valid plugin) + invalid/ (per-artifact bad files)
```

## Schema extraction pipeline

`scripts/extract-plugin-schema.ts` walks Claude Code's minified Zod schemas and emits JSON Schema (draft-2020-12) for these validators:

1. **plugin.json** — master schema located via the "kebab-case" error string anchor near `.strict().safeParse(...)`; composed from N spread sub-schemas (`{...sub().shape, ...sub().partial().shape}`).
2. **`.lsp.json`** — `E.record(E.string(), RSH())` where RSH is located via the "extensionToLanguage must have at least one mapping" anchor.
3. **monitors/monitors.json** — `E.array(M09())` where the wrapping array is located via the "Monitor names must be unique" anchor.
4. **settings.json** — `y.object({...}).passthrough()` located via the "JSON Schema reference for Claude Code settings" describe anchor.
5. **skill/agent/command frontmatter** — per-artifact frontmatter objects located via field-specific describe anchors.
6. **`.mcp.json`** — `{mcpServers: record(string, <server-union>)}`. The server union (a `z.union` of stdio / sse / http / streamable-http / … transports) is located directly: its stdio member is the only object with `command:…min(1,"Command cannot be empty")`, and the union is the unique `<lazy>(()=>y.union([<stdio>(),…` binding. 2.1.334 dropped the dedicated `y.object({mcpServers:y.record(y.string(),<union>)})` validator, so the old `mcpServers:y.record(y.string(),` anchor is only a fallback, accepted only when its record value is a union with a `command` branch (its first match is now `pluginConfigs.mcpServers`).
7. **hooks/hooks.json** — `{hooks:HC()}` where `HC` (the hook-event → matcher-array `partialRecord`) is located via the `y.partialRecord(` anchor. The per-hook discriminated union is declared as a block-body arrow factory the walker resolves by destructuring its helper function. The same `HC` shape also fills settings.json's embedded `hooks` key.

The walker auto-detects the Zod alias (`E`/`I`/`y`/…) and the lazy-wrapper helper (`CH(()=>…)`/`xH(()=>…)`/…) per release — minifier rotations don't break extraction. A drift gate (>30% top-level field loss vs the previous extraction) fails CI; override with `FORCE_SCHEMA=1`.

Verified against 2.1.131 (older symbol set) and 2.1.138 (current). When extraction does break on a new release, the walker falls back to `{}` (permissive) per missing primitive — never emits a stricter schema than Claude Code actually enforces. Object spreads are where a wrong referent makes a schema *stricter* (foreign required keys), so `...name()` first resolves a module-local `function name(){return{…}}` field bag, and a spread whose name is bound only in other modules (several of them) is skipped rather than guessed (2.1.333 merged a `task_assignment` object into every sse/http server that way).

### Engine mode — releases with no JS source (gitea#61)

**From Claude Code 2.1.339 the binary contains no JavaScript.** The app is
compiled ahead of time to machine code; the Bun module graph still lists the JS
modules, with zero-length contents and bytecode. There is nothing for the AST
extractors to parse, and no slicing strategy will find a bundle. Do not add one.

Both extraction scripts handle this the same way. When no strategy recovers the
bundle, `proveSourceless` (`scripts/lib/bun-graph.ts`) reads the module graph.
Only a positive proof (graph parses in the known layout, the binary names the
requested release, every JS module is empty) raises `SourcelessBundleError` and
switches to engine mode. Anything short of that stays the old "layout has
changed" failure, so a moved marker in a binary that still has source is still
a red run.

Engine mode starts from the committed contracts (last extracted from source at
2.1.337, recorded as `source.astVersion`) and corrects them with the release:

| Evidence | What it settles |
|---|---|
| `claude plugin validate --json` on a throwaway plugin | plugin.json top-level keys, hook events, hook types: exact. MCP server fields: additions |
| `claude doctor` on a throwaway `.claude/settings.json` | hook events and `permissions.defaultMode` values (the engine lists them): exact. Settings, `permissions.*`, `sandbox.*` keys: additions |
| `tools-external.d.ts` embedded in the binary, `sdk-tools.d.ts` in the package | tool names, Agent model enum: additions |
| previous contracts | everything else (frontmatter fields, agent colours) |

`contracts/claude-code-contracts.json` records which applied per set under
`source.fields`. Rules that follow from how the probes work:

- **A set shrinks only where the engine enumerates it.** Elsewhere the engine
  answers "this candidate has a schema" by complaining about a wrong-typed
  value; silence means untyped, unknown, or hidden by a sibling key, so it is
  never read as rejection.
- **The engine confirms candidates, it does not list them.** Candidate names
  come from the embedded `.d.ts` and docs, schemastore, and the committed
  schemas. A new settings key mentioned in none of those stays unknown to the
  linter until one of them mentions it. That is the known gap.
- **Every probe has canaries** and throws `EngineProbeError` when they
  misbehave: a name that cannot be valid must be reported, one that always was
  valid must not be. A reworded engine message fails the run instead of turning
  every candidate into a contract member. `tests/scripts/engine-probe.test.ts`
  drives each of those paths with `tests/fixtures/fake-engine/`.
- **Schemas are not rebuilt.** Eight of the nine keep their 2.1.337 content and
  stamp. `plugin.schema.json` has its top-level keys reconciled (new keys as
  `{}`) and gains an `engineChecked` block naming the release that checked it.
- Engine mode **executes** the downloaded linux-x64 binary, with a throwaway
  HOME and an environment of PATH plus opt-outs. It needs linux-x64; on anything
  else the sync stops and says so.

Calibrated on 2.1.337, where the source-derived schemas are ground truth:
plugin.json keys 32/32, hook events 35/35, hook types 4/4, and no key reported
that the release does not have. Six settings keys the probe found there
(`autoMode`, `voiceEnabled`, …) are real keys the AST walker had missed.

### Schemastore.org as a secondary source (gitea#6)

The contract-sync pipeline also fetches the four schemastore.org-curated Claude Code schemas into `contracts/schemastore/`:

| Schemastore file | Used by |
|---|---|
| `settings.schema.json` | reference / future cross-check (Zod extraction is primary — schemastore lags; the runtime itself also flips, e.g. `disableAutoMode` was boolean around 2.1.150 and is the `"disable"` literal again by 2.1.322) |
| `plugin-manifest.schema.json` | reference (Zod extraction is primary) |
| `marketplace.schema.json` | sole source for the `marketplace-json` linter — no Zod source in the bundle |
| `keybindings.schema.json` | sole source for the `keybindings-json` linter — no Zod source in the bundle |

The schemastore fetch happens in `npm run extract-contracts` and on each CI release, before extraction (engine mode uses the property names as candidates). The committed JSONs ship in the published package via the `files` array.

## Dependency gate — vendored, offline, fail-closed (gitea#25)

`npm run check-deps` compares this package's dependencies against the
`es-tooling/module-replacements` manifests **committed under
`contracts/module-replacements/`**, not fetched at gate time.

It used to fetch `raw.githubusercontent.com` on every CI run, which broke two
ways at once:

- An upstream addition reddened `main` and every open PR with no change here.
  It happened: upstream added `semver` to `preferred.json` and unrelated
  dependabot runs went red.
- A non-OK response was logged and `continue`d, so a network blip made the gate
  **pass having compared nothing** — fail-open on unreachability while
  fail-closed on content.

Vendoring fixes the first. The second is fixed independently and is the more
important half: every way of failing to load a manifest — missing file,
unreadable, malformed JSON, no `mappings`, **empty `mappings`** — is fatal, and
`fetch-module-replacements.ts` throws on any non-OK response or network error
rather than writing a partial snapshot. `tests/scripts/check-deps.test.ts`
asserts each of those paths exits non-zero.

Refresh deliberately with `npm run fetch-module-replacements` (`--ref <sha>` to
pin an upstream commit). The `refresh-module-replacements` workflow does this
weekly and opens a PR, so an upstream edit arrives as a diff someone reviews.

## Distribution surfaces (gitea#62)

Besides the npm package, the repo is consumed three ways. Each depends on
something outside its own file:

| Surface | File | Depends on |
|---|---|---|
| GitHub Action | `action.yml` (composite) | runs `npx claudecode-linter@<version of package.json at the action ref>`, so a ref whose version is not on npm fails. The `v2` tag is moved by both release workflows **after** publish. In this repo's CI, `uses: ./` runs the local `dist/` instead |
| pre-commit | `.pre-commit-hooks.yaml` (`language: node`) | pre-commit installs the repo itself, so `dist/` must be built on install: the `prepare` script does it. `prepare` is guarded (needs `src/` and an installed `typescript`) because the Dockerfile runs `npm ci` with only `package.json` present |
| Claude Code plugin | `plugin/` + `.claude-plugin/marketplace.json` | the PostToolUse hook runs `npx claudecode-linter@<plugin version>`. `ci/set-version.mjs` writes `package.json` and `plugin/.claude-plugin/plugin.json` together; never bump one by hand. `tests/plugin/plugin.test.ts` fails when they differ |

The plugin's hook is advice and fails open: anything other than "the linter ran
and found errors" exits 0 silently. `--output github` (`src/formatters/github.ts`)
is what the Action uses for annotations.

## Linter Pattern

Every linter implements the `Linter` interface from `types.ts`:

```typescript
interface Linter {
  artifactType: ArtifactType;
  lint(filePath: string, content: string, config: LinterConfig, scope?: ConfigScope): LintDiagnostic[];
}
```

Rules are named `<artifact>/<rule>` (e.g., `plugin-json/name-kebab-case`). Use `isRuleEnabled()` and `getRuleSeverity()` from `types.ts` to respect config.

## Artifact Types & Scopes

| Artifact | Files | Scopes |
|----------|-------|--------|
| `plugin-json` | `.claude-plugin/plugin.json` | — |
| `skill-md` | `skills/*/SKILL.md`, `.claude/skills/*/SKILL.md` | project |
| `agent-md` | `agents/*.md`, `.claude/agents/*.md` | project |
| `command-md` | `commands/*.md`, `.claude/commands/*.md` | project |
| `hooks-json` | `hooks/hooks.json` | — |
| `settings-json` | `settings.json`, `settings.local.json` | user, project |
| `mcp-json` | `.mcp.json`, `mcp.json` | user, project |
| `claude-md` | `CLAUDE.md` | user, project |
| `lsp-json` | `.lsp.json` | — |
| `monitors-json` | `monitors/monitors.json` | — |
| `marketplace-json` | `.claude-plugin/marketplace.json` | — |
| `keybindings-json` | `keybindings.json`, `.claude/keybindings.json` | user, project |

Scope detection (`discovery.ts`): files in `~/.claude/` or `~/` → user, files in project `.claude/` → project.
"In project `.claude/`" is an allow-list of the shapes Claude Code actually reads —
`.claude/<file>`, `.claude/agents/*.md`, `.claude/commands/*.md`,
`.claude/skills/*/SKILL.md` — not an upward walk for any ancestor named `.claude/`,
which would mis-scope a plugin checked out under someone's `.claude/worktrees/`.
The plugin's own `skills/`, `agents/` and `commands/` stay unscoped: they ship to
every install, whereas a `.claude/` copy is for this repo's contributors only.

## Configuration

`.claudecode-lint.yaml` at project root:

```yaml
rules:
  plugin-json/name-kebab-case: false          # disable rule
  claude-md/file-length: { severity: error }  # override severity
```

## Versioning

Version tracks Claude Code: `2.1.69` = synced with Claude Code v2.1.69.
Linter-only bugfixes use pre-release: `2.1.69-patch.1`, `2.1.69-patch.2`, etc.
Next Claude Code release (e.g., `2.1.70`) supersedes all patches.

CI pipelines automate releases:

- **Full release** (`.github/workflows/release.yml`): Cron every 6h + manual. Checks npm for new Claude Code version → extract → generate → build → test → bump → changelog → tag → publish to npmjs → GitHub Release.
- **Patch release**: the same workflow, `gh workflow run release.yml -f patch_reason="<what it fixes>"`. Auto-increments the `-patch.N` suffix from existing tags → build → test → bump → tag → publish to npmjs → GitHub Release. It is a mode of `release.yml` and not a workflow of its own because npm trusted publishing accepts one workflow file per package; the old `patch-release.yml` failed with `ENEEDAUTH` (gitea#62).
- **Gitea release** (`.woodpecker/release.yml`): Manual trigger. Same full-release flow but publishes to Gitea npm registry and creates Gitea release.

**These pipelines are not a chain.** Both npmjs-publishing workflows check out
`origin` (github.com/retif); most PRs merge on `gitea`, and nothing pushes
`gitea/main` → `origin/main`. A fix merged on Gitea is invisible to them, silently
and indefinitely. The Woodpecker pipeline builds from Gitea but publishes to the
Gitea npm registry, which consumers do not install from. Before claiming a fix is
live, run `git rev-list --left-right --count origin/main...gitea/main` (want `0 0`)
and check `npm view claudecode-linter version`. Full procedure — including the
`patch_reason` escape hatch for fix-only changes and the emmett nix pin bump —
in [`docs/RELEASING.md`](docs/RELEASING.md).

**`origin` also moves on its own, so `0 0` is time-sensitive** (gitea#38). Two
things commit to `origin/main` server-side with nobody pushing: dependabot merges
its bumps on github.com overnight, and `release.yml` commits its own version bump
(`release: sync with Claude Code vX.Y.Z`) after every contracts change it
publishes. So a left-hand count (`N 0`) hours after a clean landing is expected,
is not the last lander's fault, and is not a fork as long as
`git merge-base --is-ancestor gitea/main origin/main` holds. `bash
ci/check-mirror-drift.sh` says which case you are in (`FAST-FORWARDABLE` vs
`DIVERGED`). Reconcile from a clean primary checkout on `main`:
`git fetch --all && git merge --ff-only origin/main && git push gitea main`, then
re-run the gates — the lockfile usually changed, so a stale `node_modules` can gate
green against the wrong dependency tree. Only a two-sided count means `main` has
forked; that takes a merge pushed to both remotes, never a plain push. The
`mirror-sync` Woodpecker cron (`ci/mirror-sync.sh`, gitea#47) does the
fast-forward on its own once its schedule exists. It refuses every other shape.

**A commit touching `.github/workflows/**` cannot be pushed to `origin` over
HTTPS.** GitHub rejects it (`GH013 … without workflow scope`) because github.com
credentials come from `gh auth git-credential` and that token has no `workflow`
scope. Push over SSH instead — `git push git@github.com:retif/claudecode-linter.git HEAD:main`,
or `git remote set-url origin git@github.com:retif/claudecode-linter.git` once per
clone. The remote URL lives in `.git/config` and is in no commit, so **a fresh
HTTPS clone hits this again**. Details and rejected alternatives in
[`docs/RELEASING.md`](docs/RELEASING.md#pushing-a-commit-that-touches-githubworkflows).

## Conventions

- ESM (`"type": "module"`) — all imports use `.js` extensions
- Strict TypeScript, target ES2022, module Node16
- Tests use vitest with fixture files (not inline snapshots)
- Exit code: 0 = clean, 1 = errors found
- Linter constants live in `src/contracts.ts` (auto-generated, do not edit manually)
