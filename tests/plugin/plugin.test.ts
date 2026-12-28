import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain .mjs hook script, no type declarations
import { isArtifact } from "../../plugin/scripts/lint-edited.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const hook = join(root, "plugin/scripts/lint-edited.mjs");
const cli = join(root, "dist/index.js");
const readJson = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));

function runHook(payload: unknown, env: Record<string, string> = {}) {
	return spawnSync(process.execPath, [hook], {
		input: typeof payload === "string" ? payload : JSON.stringify(payload),
		encoding: "utf8",
		env: { ...process.env, CLAUDECODE_LINTER_BIN: cli, CLAUDECODE_LINTER_HOOK: "", ...env },
	});
}

function pluginDir(manifest: string): { dir: string; file: string } {
	const dir = mkdtempSync(join(tmpdir(), "ccl-hook-"));
	mkdirSync(join(dir, ".claude-plugin"));
	const file = join(dir, ".claude-plugin", "plugin.json");
	writeFileSync(file, manifest);
	return { dir, file };
}

describe("plugin manifests", () => {
	it("carry the package version, which the hook runs from npm", () => {
		expect(readJson("plugin/.claude-plugin/plugin.json").version).toBe(
			readJson("package.json").version,
		);
	});

	it("marketplace entry points at the plugin directory", () => {
		const market = readJson(".claude-plugin/marketplace.json");
		const plugin = readJson("plugin/.claude-plugin/plugin.json");
		expect(market.plugins).toHaveLength(1);
		expect(market.plugins[0].name).toBe(plugin.name);
		expect(market.plugins[0].source).toBe("./plugin");
	});

	it("set-version writes both manifests", () => {
		const dir = mkdtempSync(join(tmpdir(), "ccl-ver-"));
		try {
			mkdirSync(join(dir, "plugin/.claude-plugin"), { recursive: true });
			writeFileSync(join(dir, "package.json"), '{"name":"x","version":"1.0.0"}');
			writeFileSync(join(dir, "plugin/.claude-plugin/plugin.json"), '{"name":"x","version":"1.0.0"}');
			const run = (v: string) =>
				spawnSync(process.execPath, [join(root, "ci/set-version.mjs"), v], { cwd: dir, encoding: "utf8" });
			expect(run("2.1.400-patch.1").status).toBe(0);
			for (const f of ["package.json", "plugin/.claude-plugin/plugin.json"]) {
				expect(JSON.parse(readFileSync(join(dir, f), "utf8")).version).toBe("2.1.400-patch.1");
			}
			expect(run("latest").status).toBe(1);
			expect(run("").status).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("isArtifact", () => {
	it.each([
		".claude-plugin/plugin.json",
		"/repo/.claude-plugin/marketplace.json",
		"skills/deploy/SKILL.md",
		"/repo/.claude/agents/reviewer.md",
		"commands/git/commit.md",
		"hooks/hooks.json",
		".mcp.json",
		"/home/u/.claude/settings.local.json",
		"CLAUDE.md",
		"C:\\repo\\skills\\deploy\\SKILL.md",
	])("accepts %s", (p) => expect(isArtifact(p)).toBe(true));

	it.each([
		"src/index.ts",
		"README.md",
		"package.json",
		"docs/agents.md",
		"skills/deploy/notes.md",
		"my-settings.json",
		undefined,
		42,
	])("rejects %s", (p) => expect(isArtifact(p)).toBe(false));
});

describe("lint-edited hook", () => {
	it("hands errors back with exit code 2", () => {
		const { dir, file } = pluginDir('{"name": "Bad Name", "version": "1.0.0", "description": "x"}');
		try {
			const r = runHook({ tool_name: "Write", cwd: dir, tool_input: { file_path: file } });
			expect(r.status).toBe(2);
			expect(r.stderr).toContain("plugin-json/name-kebab-case");
			expect(r.stdout).toBe("");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("is silent on a clean artifact", () => {
		const { dir, file } = pluginDir('{"name": "good-name", "version": "1.0.0", "description": "A plugin."}');
		try {
			const r = runHook({ tool_name: "Write", cwd: dir, tool_input: { file_path: file } });
			expect(r.status).toBe(0);
			expect(r.stderr).toBe("");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reports warnings only when asked", () => {
		const { dir, file } = pluginDir('{"name": "good-name", "version": "1.0", "description": "A plugin."}');
		try {
			const payload = { tool_name: "Edit", cwd: dir, tool_input: { file_path: file } };
			expect(runHook(payload).status).toBe(0);
			const r = runHook(payload, { CLAUDECODE_LINTER_HOOK: "warnings" });
			expect(r.status).toBe(2);
			expect(r.stderr).toContain("plugin-json/version-semver");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not run the linter for a file that is not an artifact", () => {
		const r = runHook(
			{ tool_name: "Write", cwd: root, tool_input: { file_path: join(root, "src/index.ts") } },
			{ CLAUDECODE_LINTER_BIN: "/nonexistent/would-fail-if-run" },
		);
		expect(r.status).toBe(0);
		expect(r.stderr).toBe("");
	});

	it("can be switched off", () => {
		const { dir, file } = pluginDir('{"name": "Bad Name"}');
		try {
			const r = runHook(
				{ tool_name: "Write", cwd: dir, tool_input: { file_path: file } },
				{ CLAUDECODE_LINTER_HOOK: "off" },
			);
			expect(r.status).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each([
		["a payload that is not JSON", "not json", {}],
		["a payload with no file path", { tool_name: "Bash", tool_input: { command: "ls" } }, {}],
		["a linter that cannot be started", { tool_input: { file_path: ".claude-plugin/plugin.json" } }, { CLAUDECODE_LINTER_BIN: "/nonexistent/linter" }],
		["a linter that prints no JSON", { tool_input: { file_path: ".claude-plugin/plugin.json" } }, { CLAUDECODE_LINTER_BIN: "/bin/echo" }],
	])("lets the edit through on %s", (_name, payload, env) => {
		const r = runHook(payload, env as Record<string, string>);
		expect(r.status).toBe(0);
		expect(r.stderr).toBe("");
	});
});
