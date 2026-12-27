/**
 * The Claude Code binary as an oracle (oleks/claudecode-linter#61).
 *
 * Releases from 2.1.339 ship no JavaScript source, so the Zod schemas cannot be
 * read. They can still be *asked*: the binary validates files with those same
 * schemas and reports what it found.
 *
 *   - `claude plugin validate --json <dir>` validates plugin.json, hooks.json
 *     and .mcp.json. An unknown manifest key is a warning naming the key; an
 *     unknown hook event or hook type is reported by name; a known key holding
 *     the wrong type is a Zod error carrying the key's path.
 *   - `claude doctor` validates `.claude/settings.json` in the working
 *     directory and prints one line per invalid path. Its unknown-hook-event
 *     line lists every valid event, and an enum mismatch lists the enum.
 *
 * Neither command needs credentials or network. The binary runs with a
 * throwaway HOME so it reads none of the caller's configuration.
 *
 * Every probe carries a canary on each side: a name that cannot be valid must
 * be reported, and a name that has been valid since the first release must not
 * be. A probe whose canaries do not behave throws. The engine changing how it
 * words a report must fail the run, never read as "everything is valid" — that
 * would turn every candidate into a contract member.
 */

import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A probe could not be trusted. Always fatal. */
export class EngineProbeError extends Error {}

const CANARY_KEY = "zzClaudecodeLinterCanary";
const CANARY_EVENT = "ZzClaudecodeLinterCanary";
const CANARY_TYPE = "zz-claudecode-linter-canary";

/** A value no string/boolean/array/object/enum schema accepts. */
const SENTINEL_NUMBER = 1234567;
/** A value no scalar or array schema accepts. */
const SENTINEL_OBJECT = { zzClaudecodeLinterProbe: true };

export interface EngineRun {
	status: number | null;
	stdout: string;
	stderr: string;
}

export interface Engine {
	binaryPath: string;
	version: string;
	/** Run the binary with `args` in `cwd`. */
	run(args: string[], cwd: string): EngineRun;
	/** A new empty directory under the engine's scratch root. */
	scratch(label: string): string;
	close(): void;
}

/**
 * The binary downloaded for extraction is linux-x64 and engine mode executes
 * it. Anywhere else the honest answer is that the sync cannot run here.
 */
export function assertEngineRunnable(): void {
	if (process.platform !== "linux" || process.arch !== "x64") {
		throw new EngineProbeError(
			`Engine mode runs the linux-x64 Claude Code binary and this is ${process.platform}-${process.arch}. ` +
				"Run the sync on linux-x64 (CI does).",
		);
	}
}

/**
 * Start a hermetic session with the binary at `binaryPath` and check that it is
 * the release it is supposed to be.
 */
export function openEngine(binaryPath: string, expectedVersion: string): Engine {
	const root = mkdtempSync(join(tmpdir(), "claude-engine-"));
	const home = join(root, "home");
	mkdirSync(home, { recursive: true });
	let n = 0;

	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		CLAUDE_CONFIG_DIR: join(home, ".claude"),
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_CACHE_HOME: join(home, ".cache"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		XDG_STATE_HOME: join(home, ".local", "state"),
		DISABLE_AUTOUPDATER: "1",
		DISABLE_TELEMETRY: "1",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		NO_COLOR: "1",
		TERM: "dumb",
	};

	const engine: Engine = {
		binaryPath,
		version: expectedVersion,
		run(args, cwd) {
			const r = spawnSync(binaryPath, args, {
				cwd,
				env,
				encoding: "utf8",
				input: "",
				timeout: 180_000,
				maxBuffer: 1 << 28,
			});
			if (r.error) {
				throw new EngineProbeError(
					`could not run ${binaryPath} ${args.join(" ")}: ${r.error.message}`,
				);
			}
			return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
		},
		scratch(label) {
			const dir = join(root, `${label}-${n++}`);
			mkdirSync(dir, { recursive: true });
			return dir;
		},
		close() {
			rmSync(root, { recursive: true, force: true });
		},
	};

	try {
		const r = engine.run(["--version"], root);
		const reported = /^(\d+\.\d+\.\d+\S*)/.exec(r.stdout.trim())?.[1];
		if (reported !== expectedVersion) {
			throw new EngineProbeError(
				`engine reports version ${JSON.stringify(r.stdout.trim().slice(0, 80))}, expected ${expectedVersion}. ` +
					`Refusing to probe a binary that is not the release being synced.`,
			);
		}
	} catch (err) {
		engine.close();
		throw err;
	}
	return engine;
}

// ---------------------------------------------------------------------------
// plugin validate
// ---------------------------------------------------------------------------

interface ValidateFinding {
	path: string;
	message: string;
}

interface ValidateFileReport {
	file: string;
	type: string;
	errors: ValidateFinding[];
	warnings: ValidateFinding[];
}

interface ValidateReport {
	manifest: ValidateFileReport | null;
	contents: ValidateFileReport[];
}

function writeFiles(dir: string, files: Record<string, string>): void {
	for (const [rel, text] of Object.entries(files)) {
		const p = join(dir, rel);
		mkdirSync(dirname(p), { recursive: true });
		writeFileSync(p, text);
	}
}

function findings(raw: unknown): ValidateFinding[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((f): f is Record<string, unknown> => !!f && typeof f === "object")
		.map((f) => ({
			path: typeof f.path === "string" ? f.path : "",
			message: typeof f.message === "string" ? f.message : "",
		}));
}

function fileReport(raw: unknown): ValidateFileReport | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	return {
		file: typeof r.file === "string" ? r.file : "",
		type: typeof r.type === "string" ? r.type : "",
		errors: findings(r.errors),
		warnings: findings(r.warnings),
	};
}

/** Run `plugin validate --json` on a throwaway plugin made of `files`. */
function validatePlugin(
	engine: Engine,
	label: string,
	files: Record<string, string>,
): ValidateReport {
	const dir = engine.scratch(label);
	writeFiles(dir, {
		".claude-plugin/plugin.json": JSON.stringify({ name: "probe-plugin" }),
		...files,
	});
	const r = engine.run(["plugin", "validate", "--json", "."], dir);
	let parsed: unknown;
	try {
		parsed = JSON.parse(r.stdout);
	} catch {
		throw new EngineProbeError(
			`\`claude plugin validate --json\` did not print JSON (exit ${r.status}): ` +
				`${(r.stdout || r.stderr).trim().slice(0, 200)}`,
		);
	}
	const p = parsed as Record<string, unknown>;
	return {
		manifest: fileReport(p.manifest),
		contents: Array.isArray(p.contents)
			? p.contents.map(fileReport).filter((c): c is ValidateFileReport => !!c)
			: [],
	};
}

function reportFor(
	report: ValidateReport,
	type: string,
	what: string,
): ValidateFileReport {
	const hit = report.contents.find((c) => c.type === type);
	if (!hit) {
		throw new EngineProbeError(
			`\`claude plugin validate\` returned no "${type}" report for ${what}`,
		);
	}
	return hit;
}

function expectCanaries(
	what: string,
	rejected: Set<string>,
	mustReject: string,
	mustAccept: string,
): void {
	if (!rejected.has(mustReject)) {
		throw new EngineProbeError(
			`${what}: the engine did not reject the canary "${mustReject}". ` +
				`Its report format has changed, so nothing in this probe can be read.`,
		);
	}
	if (rejected.has(mustAccept)) {
		throw new EngineProbeError(
			`${what}: the engine rejected "${mustAccept}", which every release accepts. ` +
				`The probe is not measuring what it assumes.`,
		);
	}
}

/**
 * Which of `candidates` are top-level plugin.json keys this engine knows.
 * Exact for the candidates given: the validator names every key the manifest
 * schema does not have, including those it knows from marketplace.json.
 */
export function probePluginManifestKeys(
	engine: Engine,
	candidates: Iterable<string>,
): Set<string> {
	const keys = new Set([...candidates, CANARY_KEY, "description"]);
	keys.delete("name");
	const manifest: Record<string, unknown> = { name: "probe-plugin" };
	for (const k of keys) manifest[k] = null;
	const report = validatePlugin(engine, "manifest", {
		".claude-plugin/plugin.json": JSON.stringify(manifest),
	});
	if (!report.manifest) {
		throw new EngineProbeError("`claude plugin validate` returned no manifest report");
	}
	const unknown = new Set<string>();
	for (const w of report.manifest.warnings) {
		// "Unknown field 'x'", and "Field 'x' belongs in the marketplace entry
		// (marketplace.json), not plugin.json": both end "Claude Code ignores it
		// at load time", and neither key is part of the manifest.
		if (/^Unknown field\b|\bnot plugin\.json\b|ignores it at load time/.test(w.message)) {
			unknown.add(w.path);
		}
	}
	expectCanaries("plugin manifest keys", unknown, CANARY_KEY, "description");
	const known = new Set<string>(["name"]);
	for (const k of keys) if (!unknown.has(k)) known.add(k);
	return known;
}

/** Which of `candidates` are hook events a plugin's hooks.json may use. */
export function probePluginHookEvents(
	engine: Engine,
	candidates: Iterable<string>,
): Set<string> {
	const events = new Set([...candidates, CANARY_EVENT, "PreToolUse"]);
	const hooks: Record<string, unknown> = {};
	for (const e of events) {
		hooks[e] = [{ hooks: [{ type: "command", command: "true" }] }];
	}
	const report = reportFor(
		validatePlugin(engine, "hook-events", {
			"hooks/hooks.json": JSON.stringify({ hooks }),
		}),
		"hooks",
		"hooks/hooks.json",
	);
	const unknown = new Set<string>();
	for (const f of [...report.warnings, ...report.errors]) {
		const m = /^hooks\.([^:\s]+): unknown hook event\b/.exec(f.message);
		if (m) unknown.add(m[1]);
	}
	expectCanaries("hook events", unknown, CANARY_EVENT, "PreToolUse");
	const known = new Set<string>();
	for (const e of events) if (!unknown.has(e)) known.add(e);
	return known;
}

/** Which of `candidates` are hook types (`command`, `prompt`, …). */
export function probeHookTypes(
	engine: Engine,
	candidates: Iterable<string>,
): Set<string> {
	const types = [...new Set([...candidates, CANARY_TYPE, "command"])];
	const report = reportFor(
		validatePlugin(engine, "hook-types", {
			"hooks/hooks.json": JSON.stringify({
				hooks: {
					PreToolUse: types.map((t, i) => ({
						matcher: `m${i}`,
						hooks: [{ type: t, command: "true" }],
					})),
				},
			}),
		}),
		"hooks",
		"hooks/hooks.json",
	);
	const unknown = new Set<string>();
	for (const f of [...report.warnings, ...report.errors]) {
		const m = /Unknown hook type "([^"]+)"/.exec(f.message);
		if (m) unknown.add(m[1]);
	}
	expectCanaries("hook types", unknown, CANARY_TYPE, "command");
	return new Set(types.filter((t) => !unknown.has(t)));
}

/**
 * Which of `candidates` are typed fields of an MCP server entry.
 *
 * Detection is by type error: each candidate is set to a sentinel of the wrong
 * type under every transport. A key the engine accepts with any value is not
 * detected, so this finds additions and proves nothing about absences.
 */
export function probeMcpServerFields(
	engine: Engine,
	candidates: Iterable<string>,
): Set<string> {
	const keys = new Set([...candidates, CANARY_KEY, "command"]);
	keys.delete("type");
	const detected = new Set<string>();
	for (const type of ["stdio", "http", "sse"]) {
		for (const sentinel of [SENTINEL_NUMBER, SENTINEL_OBJECT]) {
			const server: Record<string, unknown> = { type };
			for (const k of keys) server[k] = sentinel;
			const report = reportFor(
				validatePlugin(engine, "mcp", {
					".mcp.json": JSON.stringify({ mcpServers: { probe: server } }),
				}),
				"mcp",
				".mcp.json",
			);
			for (const f of [...report.errors, ...report.warnings]) {
				const m = /^mcpServers\.probe\.([^.]+)/.exec(f.path);
				if (m) detected.add(m[1]);
			}
		}
	}
	if (detected.has(CANARY_KEY) || !detected.has("command")) {
		throw new EngineProbeError(
			"MCP server fields: canaries misbehaved " +
				`(canary detected: ${detected.has(CANARY_KEY)}, command detected: ${detected.has("command")})`,
		);
	}
	return detected;
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

interface SettingsFinding {
	path: string;
	message: string;
}

/**
 * Colour sequences. NO_COLOR is set, so this is a second line of defence. Built
 * from a char code so the source holds no control character.
 */
const ANSI_ESCAPE = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`,
	"g",
);

/** Run `doctor` against one settings.json and return its invalid-path lines. */
function doctorSettings(engine: Engine, settings: unknown): SettingsFinding[] {
	const dir = engine.scratch("settings");
	writeFiles(dir, { ".claude/settings.json": JSON.stringify(settings) });
	const r = engine.run(["doctor"], dir);
	const text = `${r.stdout}\n${r.stderr}`.replace(ANSI_ESCAPE, "");
	const out: SettingsFinding[] = [];
	for (const line of text.split("\n")) {
		const m = /settings\.json › ([^\s:]+): (.*)$/.exec(line);
		if (m) out.push({ path: m[1], message: m[2] });
	}
	return out;
}

/**
 * Does this `doctor` line show that the engine has a schema for the key?
 *
 * An allow-list, because the engine also reports keys it merely remembers:
 * `sandbox.network.allowRead` draws "This was renamed and does nothing now",
 * and a linter should keep calling that key unknown. A message in a wording
 * this does not recognise is ignored, which costs one undiscovered key and
 * never a wrongly accepted one.
 */
export function isEvidenceOfKnownKey(message: string): boolean {
	if (/renamed|does nothing/i.test(message)) return false;
	return (
		// "Expected array, but received number", "must be an object; received number"
		/\breceived\b/.test(message) ||
		/^Invalid (input|value)\b/.test(message) ||
		/^Too (big|small)\b/.test(message) ||
		/can't be read\b/.test(message) ||
		/only honored from managed settings\b/.test(message) ||
		/\bis an alias for\b/.test(message)
	);
}

function nest(prefix: string[], value: unknown): unknown {
	return prefix.reduceRight((acc, key) => ({ [key]: acc }), value);
}

/**
 * Which of `candidates` are typed settings keys under `prefix` (`[]` for the
 * top level, `["sandbox","network"]` for `sandbox.network.*`).
 *
 * Same method and same limit as {@link probeMcpServerFields}: settings.json is
 * a passthrough object, so the engine says nothing about a key it does not
 * know, and nothing about a known key that accepts any value. Candidates are
 * tested together, and one key can hide another, so a key missing from the
 * result is not a key the engine rejects.
 *
 * `knownTyped` is a key under `prefix` that has always had a fixed type; it is
 * the positive canary.
 */
export function probeSettingsKeys(
	engine: Engine,
	prefix: string[],
	candidates: Iterable<string>,
	knownTyped: string,
): Set<string> {
	const depth = prefix.length;
	const detect = (keys: Iterable<string>): Set<string> => {
		const found = new Set<string>();
		for (const sentinel of [SENTINEL_NUMBER, SENTINEL_OBJECT]) {
			const obj: Record<string, unknown> = {};
			for (const k of keys) obj[k] = sentinel;
			for (const f of doctorSettings(engine, nest(prefix, obj))) {
				if (!isEvidenceOfKnownKey(f.message)) continue;
				const segs = f.path.split(".");
				if (segs.length <= depth) continue;
				if (prefix.some((p, i) => segs[i] !== p)) continue;
				found.add(segs[depth].replace(/\[\d+\]$/, ""));
			}
		}
		return found;
	};
	const where = prefix.length ? `settings ${prefix.join(".")}.*` : "settings keys";

	// The canaries are checked on their own first. Keys of one object can mask
	// each other: with the newer `sandbox.filesystem.allow` present, 2.1.358
	// stops reporting the older `allowWrite`. So a batch says which candidates
	// it could see, and only this two-key run says whether the report can be
	// read at all.
	const control = detect([CANARY_KEY, knownTyped]);
	if (control.has(CANARY_KEY) || !control.has(knownTyped)) {
		throw new EngineProbeError(
			`${where}: canaries misbehaved (canary detected: ${control.has(CANARY_KEY)}, ` +
				`${knownTyped} detected: ${control.has(knownTyped)}). ` +
				"`claude doctor` no longer reports invalid settings the way this probe reads them.",
		);
	}

	const detected = detect(new Set([...candidates, CANARY_KEY]));
	if (detected.has(CANARY_KEY)) {
		throw new EngineProbeError(
			`${where}: the engine reported the canary key once other candidates were present, ` +
				"so a report in this batch does not mean the key is known.",
		);
	}
	detected.add(knownTyped);
	return detected;
}

/** Split `A, B, C` or `"a", "b"` as the engine prints a list of valid values. */
function parseValueList(text: string): string[] {
	return text
		.split(",")
		.map((s) => s.trim().replace(/^"(.*)"$/, "$1"))
		.filter((s) => /^[A-Za-z][\w-]*$/.test(s));
}

/**
 * The hook events settings.json accepts, as the engine itself lists them when
 * it meets one it does not know. An enumeration, not a candidate test.
 */
export function probeSettingsHookEvents(engine: Engine): Set<string> {
	const lines = doctorSettings(engine, { hooks: { [CANARY_EVENT]: [] } });
	const hit = lines.find((l) => l.path === `hooks.${CANARY_EVENT}`);
	const m = hit ? /Valid events: (.+)$/.exec(hit.message) : null;
	const events = m ? parseValueList(m[1]) : [];
	if (events.length < 5 || !events.includes("PreToolUse")) {
		throw new EngineProbeError(
			"settings hook events: `claude doctor` did not list the valid events for an unknown one " +
				`(got ${JSON.stringify(hit?.message.slice(0, 120) ?? null)})`,
		);
	}
	return new Set(events);
}

/**
 * The values of the enum at `path` in settings.json, as the engine lists them
 * when given one it does not accept. Null when it prints no such list — the
 * caller keeps what it had.
 */
export function probeSettingsEnum(
	engine: Engine,
	path: string[],
): string[] | null {
	const lines = doctorSettings(engine, nest(path, CANARY_TYPE));
	const hit = lines.find((l) => l.path === path.join("."));
	const m = hit ? /Expected one of: (.+)$/.exec(hit.message) : null;
	if (!m) return null;
	const values = parseValueList(m[1]);
	return values.length >= 2 ? values.sort() : null;
}
