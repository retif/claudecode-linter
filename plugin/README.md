# claudecode-linter plugin for Claude Code

Runs [claudecode-linter](https://github.com/retif/claudecode-linter) inside Claude Code.

```
/plugin marketplace add retif/claudecode-linter
/plugin install claudecode-linter@claudecode-linter
```

What it adds:

- **A check after every edit.** When Claude writes a `plugin.json`, `SKILL.md`, agent, command, `hooks.json`, `.mcp.json`, `settings.json` or `CLAUDE.md`, the file is linted and any error goes straight back to Claude to fix. Other files are not touched.
- **`/claudecode-linter:lint [path] [--fix]`** lints a plugin or project on request and fixes what it finds.
- **A skill** that tells Claude when to reach for the linter, such as when a plugin component does not load.

It needs Node 18 or later. It uses `claudecode-linter` from your `PATH` when installed, and otherwise `npx claudecode-linter` at the plugin's version.

| Environment variable | Effect |
|---|---|
| `CLAUDECODE_LINTER_HOOK=off` | no check after edits |
| `CLAUDECODE_LINTER_HOOK=warnings` | report warnings too, not only errors |
| `CLAUDECODE_LINTER_BIN=<path>` | run this linter build instead |

The check is advice. If the linter cannot run (no network for `npx`, a timeout), the edit goes through with no message.
