#!/usr/bin/env node
// PostToolUse hook: lint a Claude Code artifact right after Claude wrote it.
//
// Reads the hook payload on stdin. When the edited file is an artifact the
// linter knows (plugin.json, SKILL.md, hooks.json, …) and it has errors, the
// errors go to stderr with exit code 2, which Claude Code hands back to Claude.
//
// The hook is advice, so everything that is not "the linter ran and found
// errors" exits 0 without output: an unrelated file, no Node package runner, a
// timeout, output that is not the expected JSON.
//
// Environment:
//   CLAUDECODE_LINTER_HOOK=off        do nothing
//   CLAUDECODE_LINTER_HOOK=warnings   report warnings too, not only errors
//   CLAUDECODE_LINTER_BIN=<path>      run this linter instead of the npm
//                                     package (a .js file is run with node)
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Paths Claude Code reads an artifact from. Kept in step with the README table. */
const ARTIFACT =
	/(^|[\\/])(\.claude-plugin[\\/](plugin|marketplace)\.json|skills[\\/][^\\/]+[\\/]SKILL\.md|agents[\\/][^\\/]+\.md|commands[\\/].+\.md|hooks[\\/]hooks\.json|\.?mcp\.json|settings(\.local)?\.json|CLAUDE\.md|\.lsp\.json|monitors[\\/]monitors\.json|keybindings\.json)$/;

export function isArtifact(filePath) {
	return typeof filePath === "string" && ARTIFACT.test(filePath);
}

function pluginVersion() {
	const here = dirname(fileURLToPath(import.meta.url));
	const manifest = join(here, "..", ".claude-plugin", "plugin.json");
	return JSON.parse(readFileSync(manifest, "utf8")).version;
}

function runLinter(filePath, cwd, withWarnings) {
	const args = ["--output", "json", ...(withWarnings ? [] : ["--quiet"]), filePath];
	const opts = { cwd, encoding: "utf8", timeout: 25_000 };
	const override = process.env.CLAUDECODE_LINTER_BIN;
	if (override) {
		return override.endsWith(".js")
			? spawnSync(process.execPath, [override, ...args], opts)
			: spawnSync(override, args, opts);
	}
	const installed = spawnSync("claudecode-linter", args, opts);
	if (installed.error?.code !== "ENOENT") return installed;
	// npx is a .cmd shim on Windows, which needs a shell to start.
	return spawnSync(
		"npx",
		["--yes", `claudecode-linter@${pluginVersion()}`, ...args],
		{ ...opts, shell: process.platform === "win32" },
	);
}

function main() {
	const mode = process.env.CLAUDECODE_LINTER_HOOK ?? "";
	if (mode === "off") return 0;

	const payload = JSON.parse(readFileSync(0, "utf8"));
	const filePath = payload?.tool_input?.file_path;
	if (!isArtifact(filePath)) return 0;

	const withWarnings = mode === "warnings";
	const run = runLinter(filePath, payload.cwd || process.cwd(), withWarnings);
	if (run.error || typeof run.stdout !== "string") return 0;

	const results = JSON.parse(run.stdout);
	if (!Array.isArray(results)) return 0;
	const findings = results
		.flatMap((r) => r.diagnostics ?? [])
		.filter((d) => withWarnings ? d.severity !== "info" : d.severity === "error");
	if (findings.length === 0) return 0;

	const lines = findings.map((d) => {
		const at = d.line ? `:${d.line}${d.column ? `:${d.column}` : ""}` : "";
		return `  ${d.severity}  ${d.file}${at}  ${d.message}  [${d.rule}]`;
	});
	process.stderr.write(
		`claudecode-linter found ${findings.length} problem${findings.length === 1 ? "" : "s"} in the file just written:\n${lines.join("\n")}\nFix them, or explain to the user why they should stay.\n`,
	);
	return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	let code = 0;
	try {
		code = main();
	} catch {
		code = 0;
	}
	process.exit(code);
}
