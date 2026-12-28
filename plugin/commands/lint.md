---
description: Lint Claude Code plugins and config with claudecode-linter and fix what it finds
argument-hint: "[path] [--fix]"
allowed-tools: Bash(npx claudecode-linter:*), Bash(claudecode-linter:*), Read, Edit
---

# Lint Claude Code artifacts

Run `claudecode-linter` and fix what it reports.

Target and options: `$ARGUMENTS`. With no target, lint the current directory.

1. Run `npx --yes claudecode-linter <target>`. Add `--fix` only when the user asked for it; `--fix-dry-run` shows the changes without writing them.
2. Report the findings grouped by file, errors first. Each line of output ends with the rule ID and the position.
3. For every error, open the file and fix it. An error is something Claude Code would reject or ignore at load time, so the artifact is broken until it is fixed.
4. Warnings are advice. Fix the ones that are clearly right, and say which you left and why.
5. Run the linter again and show that the errors are gone.

`npx claudecode-linter --list-rules` prints every rule. A rule that does not fit this project is switched off in `.claudecode-lint.yaml`, not by rewording the file to dodge it.
