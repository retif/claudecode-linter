import { describe, expect, it } from "vitest";
import {
	buildEngineContracts,
	collectTokens,
	parseBuiltinToolInputs,
	reconcilePluginSchema,
	schemaPropertyNames,
	type Contracts,
	type EngineEvidence,
} from "../../scripts/lib/engine-sync.js";

const PREV: Contracts = {
	tools: ["Bash", "Read", "RetiredTool"],
	hookEvents: ["PreToolUse", "Stop", "RetiredEvent"],
	hookTypes: ["command", "prompt", "retired"],
	promptEvents: ["PreToolUse", "RetiredEvent"],
	agentColors: ["blue", "red"],
	agentModels: ["inherit", "opus"],
	pluginJsonFields: ["name", "version", "retiredField"],
	agentFrontmatter: ["description", "tools"],
	commandFrontmatter: ["description"],
	skillFrontmatter: ["name", "allowed-tools"],
	mcpServerFields: ["command", "cwd"],
	settingsUserFields: ["model", "theme"],
	settingsProjectFields: ["hooks"],
	permissionsFields: ["allow"],
	sandboxFields: ["enabled"],
	sandboxNetworkFields: ["allowedDomains"],
	sandboxFilesystemFields: ["allowWrite"],
	permissionModes: ["default", "plan"],
	pluginSubagentBlockedTools: ["Glob"],
};

function evidence(over: Partial<EngineEvidence> = {}): EngineEvidence {
	return {
		pluginManifestKeys: new Set(["name", "version", "icon"]),
		hookEvents: new Set(["PreToolUse", "Stop", "NewEvent"]),
		hookTypes: new Set(["command", "prompt", "agent"]),
		mcpServerFields: new Set(["command", "url"]),
		settingsKeys: new Set(["model", "timeFormat"]),
		permissionsFields: new Set(["allow", "deny"]),
		sandboxFields: new Set(["enabled", "windows"]),
		sandboxNetworkFields: new Set(["allow"]),
		sandboxFilesystemFields: new Set(["deny"]),
		permissionModes: ["acceptEdits", "default", "plan"],
		declaredTools: ["Bash", "EndConversation"],
		declaredAgentModels: ["fable", "opus"],
		...over,
	};
}

describe("buildEngineContracts", () => {
	const { contracts, fields } = buildEngineContracts(PREV, evidence());

	it("replaces the sets the engine enumerates exactly", () => {
		expect(contracts.hookEvents).toEqual(["NewEvent", "PreToolUse", "Stop"]);
		expect(contracts.hookTypes).toEqual(["agent", "command", "prompt"]);
		expect(contracts.permissionModes).toEqual(["acceptEdits", "default", "plan"]);
		expect(fields.hookEvents).toBe("engine");
		expect(fields.permissionModes).toBe("engine");
	});

	it("prunes carried subsets against the engine's answer", () => {
		expect(contracts.promptEvents).toEqual(["PreToolUse"]);
		expect(contracts.pluginJsonFields).toEqual(["name", "version"]);
	});

	it("only grows the sets the engine cannot enumerate", () => {
		// `theme` and `cwd` drew no report — untyped keys never do — and must
		// survive; a missing report is not a rejection.
		expect(contracts.settingsUserFields).toEqual(["model", "theme", "timeFormat"]);
		expect(contracts.mcpServerFields).toEqual(["command", "cwd", "url"]);
		expect(contracts.permissionsFields).toEqual(["allow", "deny"]);
		expect(contracts.sandboxFields).toEqual(["enabled", "windows"]);
		expect(contracts.sandboxNetworkFields).toEqual(["allow", "allowedDomains"]);
		expect(contracts.sandboxFilesystemFields).toEqual(["allowWrite", "deny"]);
		expect(fields.settingsUserFields).toBe("carried+engine");
	});

	it("adds declared tools and models without dropping carried ones", () => {
		expect(contracts.tools).toEqual(["Bash", "EndConversation", "Read", "RetiredTool"]);
		expect(contracts.agentModels).toEqual(["fable", "inherit", "opus"]);
		expect(fields.tools).toBe("carried+declarations");
	});

	it("carries what nothing in the release speaks to", () => {
		for (const field of [
			"agentColors",
			"agentFrontmatter",
			"commandFrontmatter",
			"skillFrontmatter",
			"settingsProjectFields",
			"pluginSubagentBlockedTools",
		]) {
			expect(contracts[field]).toEqual(PREV[field]);
			expect(fields[field]).toBe("carried");
		}
	});

	it("keeps the previous permission modes when the engine lists none", () => {
		const out = buildEngineContracts(PREV, evidence({ permissionModes: null }));
		expect(out.contracts.permissionModes).toEqual(["default", "plan"]);
		expect(out.fields.permissionModes).toBe("carried");
	});

	it("reaches a fixed point: its own output changes nothing on a second pass", () => {
		const again = buildEngineContracts(contracts, evidence());
		expect(again.contracts).toEqual(contracts);
	});

	it("covers every field the previous file had", () => {
		expect(Object.keys(contracts).sort()).toEqual(Object.keys(PREV).sort());
	});
});

describe("reconcilePluginSchema", () => {
	const schema = {
		type: "object",
		properties: {
			name: { type: "string" },
			version: { type: "string" },
			gone: { type: "boolean" },
		},
		required: ["name", "gone"],
	};

	it("adds engine-only keys as an empty schema and drops rejected ones", () => {
		const out = reconcilePluginSchema(schema, new Set(["name", "version", "icon"]));
		expect(out.added).toEqual(["icon"]);
		expect(out.removed).toEqual(["gone"]);
		expect(out.schema.properties).toEqual({
			name: { type: "string" },
			version: { type: "string" },
			icon: {},
		});
		expect(out.schema.required).toEqual(["name"]);
	});

	it("leaves an agreeing schema alone and does not mutate its input", () => {
		const out = reconcilePluginSchema(schema, new Set(["name", "version", "gone"]));
		expect(out.added).toEqual([]);
		expect(out.removed).toEqual([]);
		expect(out.schema).toEqual(schema);
		expect(Object.keys(schema.properties)).toEqual(["name", "version", "gone"]);
	});
});

describe("parseBuiltinToolInputs", () => {
	const dts = `// The inputs of the built-in tools this build has.
declare module 'claude-code' {
  interface BuiltinToolInputs {
    Agent: {
      description: string
      model?: "sonnet" | "opus" | "haiku"
      nested?: {
        model?: "not-this-one"
      }
    }
    Bash: {
      command: string
      model?: "not-this-one-either"
    }
    "memory_list": {
      path?: string
    }
  }
  interface SomethingElse {
    NotATool: {
      x: string
    }
  }
}
`;

	it("reads the tool names and the Agent model enum", () => {
		expect(parseBuiltinToolInputs(dts)).toEqual({
			tools: ["Agent", "Bash", "memory_list"],
			agentModels: ["haiku", "opus", "sonnet"],
		});
	});

	it("returns nothing when the interface is absent", () => {
		expect(parseBuiltinToolInputs("export interface BashInput {}")).toEqual({
			tools: [],
			agentModels: [],
		});
		expect(parseBuiltinToolInputs("")).toEqual({ tools: [], agentModels: [] });
	});
});

describe("candidate collection", () => {
	it("collects identifier-shaped tokens", () => {
		const tokens = collectTokens(["`timeFormat` and PreToolUse; a $schema, x"]);
		expect(tokens.has("timeFormat")).toBe(true);
		expect(tokens.has("PreToolUse")).toBe(true);
		expect(tokens.has("$schema")).toBe(true);
		expect(tokens.has("x")).toBe(false);
	});

	it("collects property names at every depth of a schema", () => {
		const names = schemaPropertyNames({
			properties: {
				sandbox: {
					properties: { network: { properties: { allow: {} } } },
				},
				hooks: { additionalProperties: { items: { properties: { matcher: {} } } } },
			},
			$defs: { thing: { anyOf: [{ properties: { viaDefs: {} } }] } },
			description: "properties is also a word in prose",
		});
		expect([...names].sort()).toEqual([
			"allow",
			"hooks",
			"matcher",
			"network",
			"sandbox",
			"viaDefs",
		]);
	});
});
