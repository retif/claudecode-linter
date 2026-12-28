#!/usr/bin/env node

import {
	readFileSync,
	writeFileSync,
	copyFileSync,
	existsSync,
	statSync,
} from "node:fs";
import { resolve, relative, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sade from "sade";
import pc from "picocolors";
import { loadConfig, mergeCliRules } from "./config.js";
import { assetCandidates } from "./utils/asset-path.js";
import { writeBlockedReason } from "./utils/safe-write.js";
import { sanitizeForTerminal } from "./utils/terminal.js";
import { discoverArtifacts, detectArtifactTypes } from "./discovery.js";
import { formatHuman } from "./formatters/human.js";
import { formatJson } from "./formatters/json.js";
import { formatGithub } from "./formatters/github.js";
import { pluginJsonLinter } from "./linters/plugin-json.js";
import { skillMdLinter } from "./linters/skill-md.js";
import { agentMdLinter } from "./linters/agent-md.js";
import { commandMdLinter } from "./linters/command-md.js";
import { hooksJsonLinter } from "./linters/hooks-json.js";
import { settingsJsonLinter } from "./linters/settings-json.js";
import { mcpJsonLinter } from "./linters/mcp-json.js";
import { claudeMdLinter } from "./linters/claude-md.js";
import { lspJsonLinter } from "./linters/lsp-json.js";
import { monitorsJsonLinter } from "./linters/monitors-json.js";
import { marketplaceJsonLinter } from "./linters/marketplace-json.js";
import { keybindingsJsonLinter } from "./linters/keybindings-json.js";
import {
	misplacedFileLinter,
	MISPLACED_FILE_RULES,
} from "./linters/misplaced-file.js";
import { pluginJsonFixer } from "./fixers/plugin-json.js";
import { frontmatterFixer } from "./fixers/frontmatter.js";
import { hooksJsonFixer } from "./fixers/hooks-json.js";
import { mcpJsonFixer } from "./fixers/mcp-json.js";
import { settingsJsonFixer } from "./fixers/settings-json.js";
import { claudeMdFixer } from "./fixers/claude-md.js";
import { PLUGIN_JSON_RULES } from "./linters/plugin-json.js";
import { SKILL_MD_RULES } from "./linters/skill-md.js";
import { AGENT_MD_RULES } from "./linters/agent-md.js";
import { COMMAND_MD_RULES } from "./linters/command-md.js";
import { HOOKS_JSON_RULES } from "./linters/hooks-json.js";
import { SETTINGS_JSON_RULES } from "./linters/settings-json.js";
import { MCP_JSON_RULES } from "./linters/mcp-json.js";
import { CLAUDE_MD_RULES } from "./linters/claude-md.js";
import { LSP_JSON_RULES } from "./linters/lsp-json.js";
import { MONITORS_JSON_RULES } from "./linters/monitors-json.js";
import { MARKETPLACE_JSON_RULES } from "./linters/marketplace-json.js";
import { KEYBINDINGS_JSON_RULES } from "./linters/keybindings-json.js";
import type {
	ArtifactType,
	ConfigScope,
	Linter,
	Fixer,
	LintResult,
} from "./types.js";

const LINTERS: Record<ArtifactType, Linter> = {
	"plugin-json": pluginJsonLinter,
	"skill-md": skillMdLinter,
	"agent-md": agentMdLinter,
	"command-md": commandMdLinter,
	"hooks-json": hooksJsonLinter,
	"settings-json": settingsJsonLinter,
	"mcp-json": mcpJsonLinter,
	"claude-md": claudeMdLinter,
	"lsp-json": lspJsonLinter,
	"monitors-json": monitorsJsonLinter,
	"marketplace-json": marketplaceJsonLinter,
	"keybindings-json": keybindingsJsonLinter,
	"misplaced-file": misplacedFileLinter,
};

const FIXERS: Partial<Record<ArtifactType, Fixer>> = {
	"plugin-json": pluginJsonFixer,
	"skill-md": frontmatterFixer,
	"agent-md": { ...frontmatterFixer, artifactType: "agent-md" },
	"command-md": { ...frontmatterFixer, artifactType: "command-md" },
	"hooks-json": hooksJsonFixer,
	"mcp-json": mcpJsonFixer,
	"settings-json": settingsJsonFixer,
	"claude-md": claudeMdFixer,
};

const ALL_RULES = [
	...PLUGIN_JSON_RULES,
	...SKILL_MD_RULES,
	...AGENT_MD_RULES,
	...COMMAND_MD_RULES,
	...HOOKS_JSON_RULES,
	...SETTINGS_JSON_RULES,
	...MCP_JSON_RULES,
	...CLAUDE_MD_RULES,
	...LSP_JSON_RULES,
	...MONITORS_JSON_RULES,
	...MARKETPLACE_JSON_RULES,
	...KEYBINDINGS_JSON_RULES,
	...MISPLACED_FILE_RULES,
];

/**
 * Hard cap on artifact file size. Real Claude Code artifacts are KB-scale;
 * this only exists to reject pathological / malicious inputs (e.g. a
 * multi-gigabyte file crafted to exhaust memory).
 */
const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

function simpleDiff(
	oldContent: string,
	newContent: string,
	filePath: string,
): string {
	if (oldContent === newContent) return "";
	const oldLines = oldContent.split("\n");
	const newLines = newContent.split("\n");
	const lines: string[] = [];
	lines.push(pc.bold(`--- ${filePath}`));
	lines.push(pc.bold(`+++ ${filePath} (fixed)`));
	let i = 0;
	let j = 0;
	while (i < oldLines.length || j < newLines.length) {
		const oldLine = i < oldLines.length ? oldLines[i] : undefined;
		const newLine = j < newLines.length ? newLines[j] : undefined;
		if (oldLine === newLine) {
			lines.push(` ${oldLine}`);
			i++;
			j++;
		} else if (oldLine !== undefined && newLine !== undefined) {
			lines.push(pc.red(`-${oldLine}`));
			lines.push(pc.green(`+${newLine}`));
			i++;
			j++;
		} else if (oldLine !== undefined) {
			lines.push(pc.red(`-${oldLine}`));
			i++;
		} else {
			lines.push(pc.green(`+${newLine}`));
			j++;
		}
	}
	return lines.join("\n");
}

function readPkgVersion(): string {
	// package.json ships beside dist/ (Node) or beside the executable
	// (bun-compiled single-executable). Try every candidate; fall back to
	// "0.0.0" if none resolve (e.g. an unexpected layout) rather than crashing.
	for (const p of assetCandidates(import.meta.url, ["..", "package.json"])) {
		try {
			return JSON.parse(readFileSync(p, "utf8")).version;
		} catch {
			// try next candidate
		}
	}
	return "0.0.0";
}

const pkgVersion = readPkgVersion();

sade("claudecode-linter", true)
	.version(pkgVersion)
	.describe("Linter for Claude Code plugin artifacts")
	.option("--lint", "Lint artifacts and report issues (default)", false)
	.option("--fix", "Auto-fix lint violations, then report remaining issues", false)
	.option(
		"--format",
		"Format all artifacts for consistent style (no lint output)",
		false,
	)
	.option("--output", "Output format: human | json | github", "human")
	.option("--config", "Config file path")
	.option("--scope", "Filter by scope: user | project | subdirectory")
	.option("--ignore", "Comma-separated glob patterns to ignore")
	.option("--quiet", "Only show errors", false)
	.option("--enable", "Comma-separated rule IDs to enable")
	.option("--disable", "Comma-separated rule IDs to disable")
	.option("--rule", "Run only this single rule ID")
	.option(
		"--list-rules",
		"Print all rules with their default severity and exit",
		false,
	)
	.option(
		"--detect",
		"Print detected Claude Code artifact type(s), one per line; exit 0 if any, 1 if none",
		false,
	)
	.option("--fix-dry-run", "Run fixers but print diff instead of writing", false)
	.option("--init", "Copy default config to path (default: current directory)")
	.action(async (opts) => {
		// sade accepts variadic positional via opts._; default to ["."] when empty.
		// Multi-word flags like --list-rules arrive in kebab-case form on opts.
		const paths: string[] =
			Array.isArray(opts._) && opts._.length > 0 ? opts._ : ["."];
		const listRules: boolean = !!opts["list-rules"];
		const fixDryRun: boolean = !!opts["fix-dry-run"];
		try {
			if (opts.init !== undefined) {
				const defaultsFile =
					assetCandidates(import.meta.url, [
						"..",
						".claudecode-lint.defaults.yaml",
					]).find((p) => existsSync(p)) ??
					join(
						dirname(dirname(fileURLToPath(import.meta.url))),
						".claudecode-lint.defaults.yaml",
					);
				const targetDir =
					typeof opts.init === "string" ? resolve(opts.init) : process.cwd();
				const targetFile = join(targetDir, ".claudecode-lint.yaml");
				if (existsSync(targetFile)) {
					process.stderr.write(pc.red(`${targetFile} already exists\n`));
					process.exit(1);
				}
				copyFileSync(defaultsFile, targetFile);
				process.stdout.write(pc.green(`Created ${targetFile}\n`));
				process.exit(0);
			}

			if (listRules) {
				const sevColor = { error: pc.red, warning: pc.yellow, info: pc.blue };
				for (const rule of ALL_RULES) {
					const color = sevColor[rule.defaultSeverity];
					process.stdout.write(`${rule.id}\t${color(rule.defaultSeverity)}\n`);
				}
				process.exit(0);
			}

			if (opts.detect) {
				const ignoreD: string[] =
					(opts.ignore as string | undefined)
						?.split(",")
						.map((p: string) => p.trim())
						.filter(Boolean) ?? [];
				const types = detectArtifactTypes(paths, ignoreD);
				if (opts.output === "json") {
					process.stdout.write(`${JSON.stringify(types)}\n`);
				} else {
					for (const t of types) process.stdout.write(`${t}\n`);
				}
				process.exit(types.length > 0 ? 0 : 1);
			}

			const enableList = opts.enable
				? (opts.enable as string)
						.split(",")
						.map((s: string) => s.trim())
						.filter(Boolean)
				: [];
			const disableList = opts.disable
				? (opts.disable as string)
						.split(",")
						.map((s: string) => s.trim())
						.filter(Boolean)
				: [];

			const config = mergeCliRules(
				loadConfig(opts.config),
				enableList,
				disableList,
			);
			const results: LintResult[] = [];
			const formatted: string[] = [];
			const scopeFilter = opts.scope as ConfigScope | undefined;
			const ignorePatterns: string[] = opts.ignore
				? opts.ignore
						.split(",")
						.map((p: string) => p.trim())
						.filter(Boolean)
				: [];

			for (const targetPath of paths) {
				const artifacts = discoverArtifacts(targetPath, {
					scope: scopeFilter,
					ignore: ignorePatterns,
				});

				if (artifacts.length === 0) {
					process.stderr.write(
						pc.yellow(
							`No plugin artifacts found in ${sanitizeForTerminal(targetPath)}\n`,
						),
					);
					continue;
				}

				// All --fix / --format writes for this target must stay inside
				// rootDir. If targetPath is a file, rootDir is its parent dir.
				const resolvedTarget = resolve(targetPath);
				let rootDir = resolvedTarget;
				try {
					if (!statSync(resolvedTarget).isDirectory()) {
						rootDir = dirname(resolvedTarget);
					}
				} catch {
					rootDir = dirname(resolvedTarget);
				}

				for (const artifact of artifacts) {
					let sizeBytes: number;
					try {
						sizeBytes = statSync(artifact.filePath).size;
					} catch {
						sizeBytes = 0;
					}
					if (sizeBytes > MAX_ARTIFACT_BYTES) {
						process.stderr.write(
							pc.yellow(
								`Skipping ${sanitizeForTerminal(artifact.filePath)}: file exceeds ${MAX_ARTIFACT_BYTES}-byte limit (${sizeBytes} bytes)\n`,
							),
						);
						continue;
					}

					let content = readFileSync(artifact.filePath, "utf-8");
					const relPath = relative(process.cwd(), artifact.filePath);

					if (opts.format) {
						const fixer = FIXERS[artifact.artifactType];
						if (fixer) {
							const fixedContent = await fixer.fix(
								artifact.filePath,
								content,
								config,
							);
							if (fixedContent !== content) {
								const blocked = writeBlockedReason(
									artifact.filePath,
									rootDir,
								);
								if (blocked) {
									process.stderr.write(
										pc.red(
											`Refusing to write ${sanitizeForTerminal(artifact.filePath)}: ${blocked}\n`,
										),
									);
								} else {
									writeFileSync(artifact.filePath, fixedContent);
									formatted.push(relPath);
								}
							}
						}
						continue;
					}

					const linter = LINTERS[artifact.artifactType];

					let fixed = 0;
					if (opts.fix) {
						const fixer = FIXERS[artifact.artifactType];
						if (fixer) {
							const fixedContent = await fixer.fix(
								artifact.filePath,
								content,
								config,
							);
							if (fixedContent !== content) {
								const blocked = writeBlockedReason(
									artifact.filePath,
									rootDir,
								);
								if (blocked) {
									process.stderr.write(
										pc.red(
											`Refusing to write ${sanitizeForTerminal(artifact.filePath)}: ${blocked}\n`,
										),
									);
								} else {
									writeFileSync(artifact.filePath, fixedContent);
									content = fixedContent;
									fixed = 1;
								}
							}
						}
					} else if (fixDryRun) {
						const fixer = FIXERS[artifact.artifactType];
						if (fixer) {
							const fixedContent = await fixer.fix(
								artifact.filePath,
								content,
								config,
							);
							if (fixedContent !== content) {
								const diff = simpleDiff(
									content,
									fixedContent,
									artifact.filePath,
								);
								process.stdout.write(sanitizeForTerminal(diff) + "\n");
							}
						}
					}

					let diagnostics = linter.lint(
						artifact.filePath,
						content,
						config,
						artifact.scope,
					);

					if (opts.rule) {
						diagnostics = diagnostics.filter(
							(d) => d.rule === (opts.rule as string),
						);
					}

					results.push({
						file: relPath,
						artifact: artifact.artifactType,
						diagnostics,
						fixed: opts.fix ? fixed : undefined,
					});
				}
			}

			if (opts.format) {
				if (formatted.length === 0) {
					process.stdout.write(pc.green("All files already formatted.\n"));
				} else {
					for (const f of formatted) {
						process.stdout.write(`${pc.green("formatted")} ${f}\n`);
					}
					process.stdout.write(
						`\n${pc.green(`${formatted.length} file${formatted.length === 1 ? "" : "s"} formatted.`)}\n`,
					);
				}
				process.exit(0);
			}

			if (!fixDryRun) {
				const output =
					opts.output === "json"
						? formatJson(results, !!opts.quiet)
						: opts.output === "github"
							? formatGithub(results, !!opts.quiet, {
									cwd: process.cwd(),
									workspace: process.env.GITHUB_WORKSPACE,
								})
							: formatHuman(results, !!opts.quiet);

				process.stdout.write(output + "\n");
			}

			const hasErrors = results.some((r) =>
				r.diagnostics.some((d) => d.severity === "error"),
			);
			process.exit(hasErrors ? 1 : 0);
		} catch (err) {
			process.stderr.write(pc.red(`Fatal error: ${(err as Error).message}\n`));
			process.exit(2);
		}
	})
	.parse(process.argv);
