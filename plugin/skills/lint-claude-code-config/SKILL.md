---
name: lint-claude-code-config
description: Use when writing or changing a Claude Code plugin or its configuration (plugin.json, SKILL.md, an agent or command file, hooks.json, .mcp.json, settings.json, CLAUDE.md, marketplace.json), or when a plugin, skill, hook or MCP server does not load. Validates the files with claudecode-linter against the schemas Claude Code enforces and finds references Claude Code drops silently.
---

# Lint Claude Code config

Claude Code reports a broken `plugin.json`, hook or MCP server only when a session starts, and drops much of the rest without a message: a skill in the wrong folder, a hook script that does not exist, an unknown frontmatter field. `claudecode-linter` reports these with the file, the position and a rule ID.

## Run it

```bash
npx --yes claudecode-linter path/to/plugin-or-project
```

- No path lints the current directory. A single file is a valid target.
- `--quiet` shows errors only. `--output json` is for parsing.
- `--fix` repairs what can be repaired mechanically (key order, frontmatter quoting, kebab-case names). `--fix-dry-run` prints the diff and writes nothing.
- Exit code 0 means no errors, 1 means errors, 2 means the linter itself failed.

## Read the result

An **error** is something Claude Code rejects or ignores at load time. Fix every one before calling the work done. A **warning** is advice about quality: naming, description length, a missing recommended field.

When a plugin component "does not load", look first for `misplaced-file/canonical-location`, `*/schema-valid`, `hooks-json/script-exists` and `plugin-json/component-paths-exist`. These are the cases where Claude Code says nothing.

## Do not

- Do not silence a rule by rewording the file. If a rule does not fit the project, turn it off in `.claudecode-lint.yaml` and say so.
- Do not treat a clean run as proof that the plugin works. The linter is static: it never runs hooks or starts MCP servers.

This plugin also lints each of these files right after it is written and reports errors back. Set `CLAUDECODE_LINTER_HOOK=off` to stop that, or `CLAUDECODE_LINTER_HOOK=warnings` to see warnings as well.
