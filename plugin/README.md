# claudecode-linter plugin for Claude Code

Runs [claudecode-linter](https://github.com/retif/claudecode-linter) inside Claude Code.

## Install

Inside Claude Code. Run these one at a time, each as its own message:

```
/plugin marketplace add retif/claudecode-linter
```

```
/plugin install claudecode-linter@claudecode-linter
```

```
/reload-plugins
```

Or from a terminal:

```bash
claude plugin marketplace add retif/claudecode-linter
claude plugin install claudecode-linter@claudecode-linter
```

After a terminal install, a session that was already open needs `/reload-plugins` or a restart. After that there is nothing to start: the check runs by itself.

## What it adds

- **A check after every edit.** When Claude writes a `plugin.json`, `SKILL.md`, agent, command, `hooks.json`, `.mcp.json`, `settings.json` or `CLAUDE.md`, the file is linted and any error goes straight back to Claude to fix. Other files are not touched.
- **`/claudecode-linter:lint [path] [--fix]`** lints a plugin or project on request and fixes what it finds.
- **A skill** that tells Claude when to reach for the linter, such as when a plugin component does not load.

## Requirements

- **Node 18 or later, with `npx` on your `PATH`.**
- **Network access the first time**, so that `npx` can download the linter from npm. Later runs use npm's cache.
- **A `claudecode-linter` already on your `PATH` is used instead** of the npm package. An old global install therefore means old rules: update it with `npm install -g claudecode-linter@latest`, or remove it.

The check is advice. If the linter cannot run (no Node, no network for `npx`, a timeout), the edit goes through and nothing is printed. To see whether it works, ask Claude to write a `plugin.json` with `"name": "Bad Name"`: the `plugin-json/name-kebab-case` error should come straight back.

## Update

```bash
claude plugin marketplace update claudecode-linter
claude plugin update claudecode-linter@claudecode-linter
```

The first line fetches the new catalogue, the second installs the new version.

The plugin's version is the linter's version, and it runs exactly that version from npm. A new release of the linter is a new version of the plugin.

## Switches

| Environment variable | Effect |
|---|---|
| `CLAUDECODE_LINTER_HOOK=off` | no check after edits |
| `CLAUDECODE_LINTER_HOOK=warnings` | report warnings too, not only errors |
| `CLAUDECODE_LINTER_BIN=<path>` | run this linter build instead |
