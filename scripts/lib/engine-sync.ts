/**
 * Engine mode: keep the contracts current for a Claude Code release that ships
 * no JavaScript source (oleks/claudecode-linter#61).
 *
 * The AST extractors read the Zod schemas. When there is no source they cannot
 * run, and the contracts of the last source-bearing release (2.1.337) are all
 * there is to start from. Engine mode carries those forward and corrects them
 * against the release itself, using three kinds of evidence, strongest first:
 *
 *   engine        the binary's own validator, asked directly (lib/engine.ts)
 *   declarations  TypeScript the release ships: `tools-external.d.ts` and
 *                 `claude-code.d.ts` embedded in the binary, `sdk-tools.d.ts`
 *                 in the npm package
 *   carried       the previous contracts file, unchanged
 *
 * The rule for combining them: a member is REMOVED only on engine evidence
 * that exactly enumerates the set (hook events, hook types, plugin manifest
 * keys). Everything else only ever grows. A linter that knows one name too many
 * misses a typo; one that knows one too few reports valid configuration as
 * wrong, which is the failure this repo treats as worse.
 *
 * What engine mode cannot do is discover a name nobody proposed. The engine
 * confirms or rejects candidates; it does not list settings keys or frontmatter
 * fields. Candidates come from the declarations above, the embedded docs and
 * schemastore. A new settings key documented in none of them stays unknown to
 * the linter until one of them mentions it.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readEmbeddedText, readEmbeddedTexts, type BunGraph } from "./bun-graph.js";
import {
	probeHookTypes,
	probeMcpServerFields,
	probePluginHookEvents,
	probePluginManifestKeys,
	probeSettingsEnum,
	probeSettingsHookEvents,
	probeSettingsKeys,
	type Engine,
} from "./engine.js";

export type Contracts = Record<string, string[] | undefined>;

/** How one contract set was arrived at in engine mode. */
export type Evidence =
	| "engine"
	| "carried+engine"
	| "carried+declarations"
	| "carried";

export interface EngineProvenance {
	mode: "engine";
	/** The last release whose contracts were read from source. */
	astVersion: string;
	fields: Record<string, Evidence>;
}

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

/** Every identifier-shaped token in `texts`. */
export function collectTokens(texts: Iterable<string>): Set<string> {
	const out = new Set<string>();
	for (const text of texts) {
		for (const m of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{1,63}/g)) {
			out.add(m[0]);
		}
	}
	return out;
}

/** Every property name declared anywhere in a JSON Schema. */
export function schemaPropertyNames(schema: unknown, out = new Set<string>()): Set<string> {
	if (Array.isArray(schema)) {
		for (const item of schema) schemaPropertyNames(item, out);
		return out;
	}
	if (!schema || typeof schema !== "object") return out;
	for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
		if (
			(key === "properties" || key === "patternProperties") &&
			value &&
			typeof value === "object" &&
			!Array.isArray(value)
		) {
			for (const [name, sub] of Object.entries(value)) {
				if (key === "properties") out.add(name);
				schemaPropertyNames(sub, out);
			}
		} else {
			schemaPropertyNames(value, out);
		}
	}
	return out;
}

const isCamel = (s: string) => /^\$?[a-z][A-Za-z0-9_]*$/.test(s);
const isPascal = (s: string) => /^[A-Z][A-Za-z0-9]+$/.test(s);
const isLower = (s: string) => /^[a-z][a-z0-9]*$/.test(s);

// ---------------------------------------------------------------------------
// Declarations
// ---------------------------------------------------------------------------

export interface BuiltinToolDeclarations {
	tools: string[];
	/** The `model` enum of the Agent tool, when declared. */
	agentModels: string[];
}

/**
 * Read `interface BuiltinToolInputs { Name: {…} … }` from the embedded
 * `tools-external.d.ts`: the tools this build has, by the name the model
 * calls them.
 */
export function parseBuiltinToolInputs(dts: string): BuiltinToolDeclarations {
	const start = /interface BuiltinToolInputs\s*\{/.exec(dts);
	if (!start) return { tools: [], agentModels: [] };
	const lines = dts.slice(start.index + start[0].length).split("\n");

	let memberIndent: number | null = null;
	const tools: string[] = [];
	let inAgent = false;
	let agentModels: string[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		const indent = line.length - line.trimStart().length;
		const member = /^(\s*)(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$]*))\??:\s*\{/.exec(line);
		if (memberIndent === null) {
			if (!member) continue;
			memberIndent = indent;
		}
		if (indent < memberIndent) break; // closing brace of the interface
		if (indent === memberIndent) {
			inAgent = false;
			if (member) {
				const name = member[2] ?? member[3] ?? member[4];
				tools.push(name);
				inAgent = name === "Agent";
			}
			continue;
		}
		if (inAgent && indent === memberIndent + 2) {
			const model = /^\s*model\??:\s*(.+)$/.exec(line);
			if (model) {
				agentModels = [...model[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
			}
		}
	}
	return { tools: [...new Set(tools)].sort(), agentModels: agentModels.sort() };
}

// ---------------------------------------------------------------------------
// Evidence gathering
// ---------------------------------------------------------------------------

export interface EngineEvidence {
	pluginManifestKeys: Set<string>;
	hookEvents: Set<string>;
	hookTypes: Set<string>;
	mcpServerFields: Set<string>;
	settingsKeys: Set<string>;
	permissionsFields: Set<string>;
	sandboxFields: Set<string>;
	sandboxNetworkFields: Set<string>;
	sandboxFilesystemFields: Set<string>;
	permissionModes: string[] | null;
	declaredTools: string[];
	declaredAgentModels: string[];
}

export interface EvidenceInputs {
	engine: Engine;
	graph: BunGraph;
	sdkToolsDts: string | null;
	sdkTools: string[];
	prev: Contracts;
	/** Directory holding the committed schemas and `schemastore/`. */
	contractsDir: string;
}

function readSchemaProps(path: string): Set<string> {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return schemaPropertyNames(parsed.schema ?? parsed);
	} catch {
		// A schema that is absent proposes no candidates; it is not evidence.
		return new Set();
	}
}

/** Ask the release everything engine mode knows how to ask. */
export function gatherEvidence(inputs: EvidenceInputs): EngineEvidence {
	const { engine, graph, prev, contractsDir } = inputs;

	const toolsDts = readEmbeddedText(graph, /^tools-external\.d\.ts-[0-9a-f]+\.txt\.zst$/);
	const pluginDts = readEmbeddedText(graph, /^claude-code\.d\.ts-[0-9a-f]+\.txt\.zst$/);
	const docs = readEmbeddedTexts(graph, /\.md\.zst$/);
	const declared = parseBuiltinToolInputs(toolsDts ?? "");

	const pool = collectTokens([
		toolsDts ?? "",
		pluginDts ?? "",
		inputs.sdkToolsDts ?? "",
		...docs,
	]);
	for (const file of [
		"plugin.schema.json",
		"settings.schema.json",
		"mcp.schema.json",
		"hooks.schema.json",
		"schemastore/settings.schema.json",
		"schemastore/plugin-manifest.schema.json",
	]) {
		for (const name of readSchemaProps(join(contractsDir, file))) pool.add(name);
	}
	for (const members of Object.values(prev)) {
		for (const m of members ?? []) pool.add(m);
	}
	const camel = [...pool].filter(isCamel);
	const pascal = [...pool].filter(isPascal);
	const lower = [...pool].filter(isLower);

	const hookEvents = probePluginHookEvents(engine, pascal);
	for (const e of probeSettingsHookEvents(engine)) hookEvents.add(e);

	return {
		pluginManifestKeys: probePluginManifestKeys(engine, camel),
		hookEvents,
		hookTypes: probeHookTypes(engine, lower),
		mcpServerFields: probeMcpServerFields(engine, camel),
		settingsKeys: probeSettingsKeys(engine, [], camel, "permissions"),
		permissionsFields: probeSettingsKeys(engine, ["permissions"], camel, "allow"),
		sandboxFields: probeSettingsKeys(engine, ["sandbox"], camel, "enabled"),
		sandboxNetworkFields: probeSettingsKeys(
			engine,
			["sandbox", "network"],
			camel,
			"allowedDomains",
		),
		sandboxFilesystemFields: probeSettingsKeys(
			engine,
			["sandbox", "filesystem"],
			camel,
			"allowWrite",
		),
		permissionModes: probeSettingsEnum(engine, ["permissions", "defaultMode"]),
		declaredTools: [...new Set([...declared.tools, ...inputs.sdkTools])].sort(),
		declaredAgentModels: declared.agentModels,
	};
}

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

const union = (...sets: Iterable<string>[]): string[] => {
	const out = new Set<string>();
	for (const s of sets) for (const v of s) out.add(v);
	return [...out].sort();
};

/**
 * Combine the previous contracts with what the release answered. Pure: the
 * same inputs always give the same contracts, so a re-run of a published
 * release reproduces the committed file.
 */
export function buildEngineContracts(
	prev: Contracts,
	ev: EngineEvidence,
): { contracts: Contracts; fields: Record<string, Evidence> } {
	const p = (field: string): string[] => prev[field] ?? [];
	const contracts: Contracts = {};
	const fields: Record<string, Evidence> = {};
	const set = (field: string, values: string[], evidence: Evidence) => {
		contracts[field] = values.length > 0 ? values : undefined;
		fields[field] = evidence;
	};

	set("tools", union(p("tools"), ev.declaredTools), "carried+declarations");
	set("hookEvents", [...ev.hookEvents].sort(), "engine");
	set("hookTypes", [...ev.hookTypes].sort(), "engine");
	set(
		"promptEvents",
		p("promptEvents").filter((e) => ev.hookEvents.has(e)),
		"carried+engine",
	);
	set("agentColors", p("agentColors"), "carried");
	set(
		"agentModels",
		union(p("agentModels"), ev.declaredAgentModels),
		"carried+declarations",
	);
	set(
		"pluginJsonFields",
		p("pluginJsonFields").filter((k) => ev.pluginManifestKeys.has(k)),
		"carried+engine",
	);
	set("agentFrontmatter", p("agentFrontmatter"), "carried");
	set("commandFrontmatter", p("commandFrontmatter"), "carried");
	set("skillFrontmatter", p("skillFrontmatter"), "carried");
	set(
		"mcpServerFields",
		union(p("mcpServerFields"), ev.mcpServerFields),
		"carried+engine",
	);
	set(
		"settingsUserFields",
		union(p("settingsUserFields"), ev.settingsKeys),
		"carried+engine",
	);
	set("settingsProjectFields", p("settingsProjectFields"), "carried");
	set(
		"permissionsFields",
		union(p("permissionsFields"), ev.permissionsFields),
		"carried+engine",
	);
	set("sandboxFields", union(p("sandboxFields"), ev.sandboxFields), "carried+engine");
	set(
		"sandboxNetworkFields",
		union(p("sandboxNetworkFields"), ev.sandboxNetworkFields),
		"carried+engine",
	);
	set(
		"sandboxFilesystemFields",
		union(p("sandboxFilesystemFields"), ev.sandboxFilesystemFields),
		"carried+engine",
	);
	set(
		"permissionModes",
		ev.permissionModes ?? p("permissionModes"),
		ev.permissionModes ? "engine" : "carried",
	);
	set("pluginSubagentBlockedTools", p("pluginSubagentBlockedTools"), "carried");

	return { contracts, fields };
}

// ---------------------------------------------------------------------------
// plugin.schema.json
// ---------------------------------------------------------------------------

export interface SchemaReconciliation {
	schema: Record<string, unknown>;
	added: string[];
	removed: string[];
}

/**
 * Bring the top-level properties of the carried plugin.json schema in line
 * with the keys the engine recognises.
 *
 * A key the engine knows and the schema lacks is added as `{}`: its type is
 * unknown, and an empty schema is the only one guaranteed not to be stricter
 * than the runtime. A key the engine reports as unknown is dropped, from
 * `required` too. Nested structure is untouched — the engine was only asked
 * about the top level.
 */
export function reconcilePluginSchema(
	schema: Record<string, unknown>,
	engineKeys: Set<string>,
): SchemaReconciliation {
	const props = {
		...((schema.properties as Record<string, unknown> | undefined) ?? {}),
	};
	const added: string[] = [];
	const removed: string[] = [];
	for (const key of Object.keys(props)) {
		if (!engineKeys.has(key)) {
			delete props[key];
			removed.push(key);
		}
	}
	for (const key of [...engineKeys].sort()) {
		if (!(key in props)) {
			props[key] = {};
			added.push(key);
		}
	}
	const out: Record<string, unknown> = { ...schema, properties: props };
	if (Array.isArray(schema.required)) {
		out.required = (schema.required as string[]).filter((k) => k in props);
	}
	return { schema: out, added, removed: removed.sort() };
}
