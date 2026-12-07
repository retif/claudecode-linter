/**
 * The `.mcp.json` schema across the 2.1.333 / 2.1.334 changes
 * (oleks/claudecode-linter#58).
 *
 * Two independent breaks, both reproduced on the real bundles:
 *
 *  1. 2.1.333 — the sse and http transports end in `...nr()`, where `nr` is a
 *     plain `function nr(){return{orgMaxPermission:…}}` in the same module.
 *     Function declarations are not in the definition index, so the spread
 *     resolved to ANOTHER module's `nr` — a `task_assignment` object — and
 *     merged its five required fields into every URL server. Every valid
 *     sse/http config then failed `schema-valid`.
 *  2. 2.1.334 — the dedicated `{mcpServers:record(string, <union>)}` validator
 *     is gone (the file is parsed as `record(string, unknown)` and each entry
 *     checked against the union separately). The old anchor's first match
 *     became `pluginConfigs.mcpServers`, emitting a schema with one property
 *     path, which the drift gate rejected.
 *
 * In-memory fragments shaped like the real modules, so these stay stable
 * across Claude Code releases.
 */

import { describe, it, expect } from "vitest";
import {
	buildCorpusWithRanges,
	buildMcpJsonSchema,
	indexDefinitions,
} from "../../scripts/extract-plugin-schema.js";
import type { JSONSchema } from "../../scripts/extract-plugin-schema.js";

const STDIO =
	'kin=f(()=>__zod.object({type:__zod.literal("stdio").optional(),command:__zod.string().min(1,"Command cannot be empty"),args:__zod.array(__zod.string()).optional(),env:__zod.record(__zod.string(),__zod.string()).optional()}))';
const SSE =
	'_fo=f(()=>__zod.object({type:__zod.literal("sse"),url:__zod.string(),headers:__zod.record(__zod.string(),__zod.string()).optional(),...nr()}))';
const HTTP =
	'ANn=f(()=>__zod.object({type:__zod.enum(["http","streamable-http"]),url:__zod.string(),...nr()}))';
const LOCAL_NR =
	'function nr(){return{orgMaxPermission:__zod.string().nullable().optional()}}';

/** The unrelated module whose `nr` the 2.1.333 spread used to pick up. */
const FOREIGN_NR =
	'var nr=f(()=>__zod.object({type:__zod.literal("task_assignment"),taskId:__zod.string(),subject:__zod.string(),assignedBy:__zod.string()}));';
/** A second foreign `nr`, so the name is ambiguous corpus-wide. */
const OTHER_NR = 'var nr=f(()=>__zod.object({unrelated:__zod.string()}));';

/** Settings module: `pluginConfigs.mcpServers` precedes the real config. */
const PLUGIN_CONFIGS =
	'var pc=f(()=>__zod.object({pluginConfigs:__zod.record(__zod.string(),__zod.object({mcpServers:__zod.record(__zod.string(),__zod.record(__zod.string(),__zod.union([__zod.string(),__zod.number()]))).optional(),options:__zod.record(__zod.string(),__zod.string()).optional()})).optional()}));';
/** The SDK's own stdio object: no "Command cannot be empty". */
const SDK_STDIO =
	'var wt=f(()=>__zod.object({type:__zod.literal("stdio").optional(),command:__zod.string(),args:__zod.array(__zod.string()).optional()})),Xys=f(()=>__zod.union([wt()]));';

function transports(withDedicated: boolean): string {
	return (
		`${LOCAL_NR}var ${STDIO},${SSE},${HTTP},` +
		'zEe=f(()=>__zod.union([kin(),_fo(),ANn()]))' +
		(withDedicated
			? ',gy=f(()=>__zod.object({mcpServers:__zod.record(__zod.string(),zEe())}));'
			: ";")
	);
}

function schemaFor(modules: string[]): JSONSchema | null {
	const { source, moduleRanges } = buildCorpusWithRanges(modules);
	return buildMcpJsonSchema(indexDefinitions(source, moduleRanges));
}

function branches(schema: JSONSchema | null): JSONSchema[] {
	const servers = (schema?.properties as Record<string, JSONSchema>)
		?.mcpServers;
	return ((servers?.additionalProperties as JSONSchema)?.anyOf ??
		[]) as JSONSchema[];
}

function props(b: JSONSchema): string[] {
	return Object.keys((b.properties as Record<string, JSONSchema>) ?? {});
}

describe("buildMcpJsonSchema on the 2.1.334+ shape (no dedicated validator)", () => {
	const modules = [PLUGIN_CONFIGS, FOREIGN_NR, SDK_STDIO, transports(false), OTHER_NR];

	it("finds the server union instead of pluginConfigs.mcpServers", () => {
		const schema = schemaFor(modules);
		expect(schema).not.toBeNull();
		expect(schema!.required).toEqual(["mcpServers"]);
		const b = branches(schema);
		expect(b).toHaveLength(3);
		expect(props(b[0])).toEqual(
			expect.arrayContaining(["type", "command", "args", "env"]),
		);
		expect(JSON.stringify(schema)).not.toContain('"options"');
	});

	it("declines when the stdio anchor is ambiguous", () => {
		const dup = transports(false).replace(/kin=/, "kin=").replace(
			/^/,
			'var kin2=f(()=>__zod.object({type:__zod.literal("stdio").optional(),command:__zod.string().min(1,"Command cannot be empty")}));',
		);
		// Two "Command cannot be empty" stdio objects and no dedicated
		// validator: neither route may guess.
		expect(schemaFor([PLUGIN_CONFIGS, dup])).toBeNull();
	});

	it("returns null rather than a pluginConfigs schema when no union exists", () => {
		expect(schemaFor([PLUGIN_CONFIGS, SDK_STDIO])).toBeNull();
	});
});

describe("buildMcpJsonSchema on the pre-2.1.334 shape", () => {
	it("still resolves via the union and matches the dedicated validator", () => {
		const schema = schemaFor([PLUGIN_CONFIGS, FOREIGN_NR, transports(true), OTHER_NR]);
		expect(branches(schema)).toHaveLength(3);
	});
});

describe("object spread of a module-local `function X(){return{…}}`", () => {
	const schema = schemaFor([FOREIGN_NR, transports(false), OTHER_NR]);

	it("merges the local field bag into sse and http", () => {
		const [, sse, http] = branches(schema);
		expect(props(sse)).toContain("orgMaxPermission");
		expect(props(http)).toContain("orgMaxPermission");
	});

	it("never merges a foreign module's required fields", () => {
		const text = JSON.stringify(schema);
		expect(text).not.toContain("task_assignment");
		expect(text).not.toContain("taskId");
		const [, sse] = branches(schema);
		expect(sse.required).toEqual(["type", "url"]);
	});

	it("skips an ambiguous foreign spread instead of guessing", () => {
		// No local `nr` at all: two foreign bindings, neither in this module.
		const noLocal = transports(false).replace(LOCAL_NR, "");
		const s = schemaFor([FOREIGN_NR, noLocal, OTHER_NR]);
		const [, sse] = branches(s);
		expect(props(sse)).toEqual(["type", "url", "headers"]);
		expect(sse.required).toEqual(["type", "url"]);
	});
});
