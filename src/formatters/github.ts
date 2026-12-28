import { relative, resolve, sep } from "node:path";
import type { LintResult, Severity } from "../types.js";

/** GitHub has no "info" level; its lowest annotation level is "notice". */
const COMMANDS: Record<Severity, string> = {
	error: "error",
	warning: "warning",
	info: "notice",
};

/** Escaping rules of the workflow-command protocol, message part. */
function escapeData(value: string): string {
	return value
		.replace(/%/g, "%25")
		.replace(/\r/g, "%0D")
		.replace(/\n/g, "%0A");
}

/** Same, for a `key=value` property, where `:` and `,` are separators. */
function escapeProperty(value: string): string {
	return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

export interface GithubFormatOptions {
	/** Directory `LintResult.file` is relative to. */
	cwd?: string;
	/** Repository root on the runner (`GITHUB_WORKSPACE`). */
	workspace?: string;
}

/**
 * Annotation paths must be relative to the repository root. The linter reports
 * them relative to the current directory, which differs when a job step sets
 * `working-directory`. A file outside the workspace keeps its reported path:
 * GitHub then shows the annotation without a file link, which is still
 * correct.
 */
function annotationPath(file: string, opts: GithubFormatOptions): string {
	if (!opts.workspace) return file;
	const rel = relative(opts.workspace, resolve(opts.cwd ?? ".", file));
	if (rel === "" || rel.startsWith("..")) return file;
	return rel.split(sep).join("/");
}

/**
 * Findings as GitHub Actions workflow commands, one annotation per finding,
 * followed by a plain summary line.
 */
export function formatGithub(
	results: LintResult[],
	quiet: boolean,
	opts: GithubFormatOptions = {},
): string {
	const lines: string[] = [];
	const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };

	for (const result of results) {
		const file = annotationPath(result.file, opts);
		for (const d of result.diagnostics) {
			if (quiet && d.severity !== "error") continue;
			counts[d.severity]++;
			const props = [`file=${escapeProperty(file)}`];
			if (d.line) props.push(`line=${d.line}`);
			if (d.line && d.column) props.push(`col=${d.column}`);
			props.push(`title=${escapeProperty(d.rule)}`);
			lines.push(
				`::${COMMANDS[d.severity]} ${props.join(",")}::${escapeData(d.message)}`,
			);
		}
	}

	const total = counts.error + counts.warning + counts.info;
	lines.push(
		total === 0
			? "claudecode-linter: no issues found."
			: `claudecode-linter: ${counts.error} error(s), ${counts.warning} warning(s), ${counts.info} info.`,
	);
	return lines.join("\n");
}
