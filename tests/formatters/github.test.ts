import { describe, it, expect } from "vitest";
import { formatGithub } from "../../src/formatters/github.js";
import type { LintResult } from "../../src/types.js";

const results: LintResult[] = [
	{
		file: "plugin/.claude-plugin/plugin.json",
		artifact: "plugin-json",
		diagnostics: [
			{
				rule: "plugin-json/name-kebab-case",
				severity: "error",
				message: '"name" must be kebab-case',
				file: "plugin/.claude-plugin/plugin.json",
				line: 2,
				column: 3,
			},
			{
				rule: "plugin-json/version-semver",
				severity: "warning",
				message: "bad version",
				file: "plugin/.claude-plugin/plugin.json",
				line: 3,
			},
			{
				rule: "plugin-json/author-object",
				severity: "info",
				message: "no position",
				file: "plugin/.claude-plugin/plugin.json",
			},
		],
	},
];

describe("formatGithub", () => {
	it("writes one workflow command per finding, then a summary", () => {
		expect(formatGithub(results, false).split("\n")).toEqual([
			'::error file=plugin/.claude-plugin/plugin.json,line=2,col=3,title=plugin-json/name-kebab-case::"name" must be kebab-case',
			"::warning file=plugin/.claude-plugin/plugin.json,line=3,title=plugin-json/version-semver::bad version",
			"::notice file=plugin/.claude-plugin/plugin.json,title=plugin-json/author-object::no position",
			"claudecode-linter: 1 error(s), 1 warning(s), 1 info.",
		]);
	});

	it("keeps only errors when quiet", () => {
		const lines = formatGithub(results, true).split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0].startsWith("::error ")).toBe(true);
		expect(lines[1]).toBe("claudecode-linter: 1 error(s), 0 warning(s), 0 info.");
	});

	it("says so when there is nothing to report", () => {
		expect(formatGithub([], false)).toBe("claudecode-linter: no issues found.");
	});

	it("escapes what would end or split a workflow command", () => {
		const out = formatGithub(
			[
				{
					file: "a,b:c.json",
					artifact: "plugin-json",
					diagnostics: [
						{
							rule: "plugin-json/valid-json",
							severity: "error",
							message: "50% done\nnext line\r::error::injected",
							file: "a,b:c.json",
						},
					],
				},
			],
			false,
		);
		expect(out.split("\n")[0]).toBe(
			"::error file=a%2Cb%3Ac.json,title=plugin-json/valid-json::50%25 done%0Anext line%0D::error::injected",
		);
		// One finding, one command: the newline in the message started no second line.
		expect(out.split("\n")).toHaveLength(2);
	});

	it("reports paths relative to the workspace, not the working directory", () => {
		const out = formatGithub(results, true, {
			cwd: "/repo/packages/app",
			workspace: "/repo",
		});
		expect(out.split("\n")[0]).toContain(
			"file=packages/app/plugin/.claude-plugin/plugin.json,",
		);
	});

	it("leaves a path outside the workspace as reported", () => {
		const out = formatGithub(results, true, {
			cwd: "/elsewhere",
			workspace: "/repo",
		});
		expect(out.split("\n")[0]).toContain("file=plugin/.claude-plugin/plugin.json,");
	});
});
