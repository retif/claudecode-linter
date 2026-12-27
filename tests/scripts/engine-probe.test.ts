import {
	chmodSync,
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	EngineProbeError,
	isEvidenceOfKnownKey,
	openEngine,
	probeHookTypes,
	probeMcpServerFields,
	probePluginHookEvents,
	probePluginManifestKeys,
	probeSettingsEnum,
	probeSettingsHookEvents,
	probeSettingsKeys,
	type Engine,
} from "../../scripts/lib/engine.js";

/**
 * Every case runs the probes against tests/fixtures/fake-engine/claude, a
 * script that answers in the real binary's wording. Nothing here downloads or
 * runs Claude Code. `misbehave` edits the fake's behaviour for one case, which
 * is how each fail-closed path is reached.
 */
const FIXTURE = join(import.meta.dirname!, "..", "fixtures", "fake-engine");
const VERSION = "9.9.9";

const opened: Array<{ dir: string; engine?: Engine }> = [];

function fakeEngine(misbehave: Record<string, unknown> = {}): {
	binary: string;
	open: () => Engine;
} {
	const dir = mkdtempSync(join(tmpdir(), "fake-engine-"));
	const binary = join(dir, "claude");
	copyFileSync(join(FIXTURE, "claude"), binary);
	chmodSync(binary, 0o755);
	const behaviour = JSON.parse(
		readFileSync(join(FIXTURE, "behaviour.json"), "utf8"),
	);
	writeFileSync(
		join(dir, "behaviour.json"),
		JSON.stringify({ ...behaviour, ...misbehave }),
	);
	const slot: { dir: string; engine?: Engine } = { dir };
	opened.push(slot);
	return {
		binary,
		open: () => {
			slot.engine = openEngine(binary, VERSION);
			return slot.engine;
		},
	};
}

afterEach(() => {
	for (const { dir, engine } of opened.splice(0)) {
		engine?.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("openEngine", () => {
	it("accepts a binary that reports the expected version", () => {
		expect(fakeEngine().open().version).toBe(VERSION);
	});

	it("refuses a binary that is a different release", () => {
		const { open } = fakeEngine({ version: "9.9.8" });
		expect(open).toThrow(EngineProbeError);
		expect(open).toThrow(/expected 9\.9\.9/);
	});

	it("refuses a path that cannot be run", () => {
		expect(() => openEngine(join(tmpdir(), "no-such-claude-binary"), VERSION)).toThrow(
			EngineProbeError,
		);
	});
});

describe("probePluginManifestKeys", () => {
	it("keeps the candidates the engine knows and drops the rest", () => {
		const known = probePluginManifestKeys(fakeEngine().open(), [
			"version",
			"icon",
			"hooks",
			"notAKey",
			"alsoNotAKey",
		]);
		expect([...known].sort()).toEqual(["description", "hooks", "icon", "name", "version"]);
	});

	it("does not count a key that belongs in marketplace.json", () => {
		const known = probePluginManifestKeys(fakeEngine().open(), ["source", "strict", "icon"]);
		expect(known.has("source")).toBe(false);
		expect(known.has("strict")).toBe(false);
		expect(known.has("icon")).toBe(true);
	});

	it("fails when the engine reports nothing, rather than accepting everything", () => {
		const engine = fakeEngine({ manifestSilent: true }).open();
		expect(() => probePluginManifestKeys(engine, ["notAKey"])).toThrow(
			/did not reject the canary/,
		);
	});

	it("fails when the engine rejects a key every release has", () => {
		const engine = fakeEngine({ manifestRejectAll: true }).open();
		expect(() => probePluginManifestKeys(engine, ["icon"])).toThrow(
			/rejected "description"/,
		);
	});

	it("fails when the validator does not print JSON", () => {
		const engine = fakeEngine({ validateOutput: "not-json" }).open();
		expect(() => probePluginManifestKeys(engine, ["icon"])).toThrow(/did not print JSON/);
	});
});

describe("probePluginHookEvents", () => {
	it("keeps known events only", () => {
		const known = probePluginHookEvents(fakeEngine().open(), [
			"SessionStart",
			"Stop",
			"MadeUpEvent",
		]);
		expect([...known].sort()).toEqual(["PreToolUse", "SessionStart", "Stop"]);
	});

	it("fails when unknown events are no longer reported", () => {
		const engine = fakeEngine({ hooksSilent: true }).open();
		expect(() => probePluginHookEvents(engine, ["MadeUpEvent"])).toThrow(
			/did not reject the canary/,
		);
	});

	it("fails when there is no hooks report at all", () => {
		const engine = fakeEngine({ omitHooksReport: true }).open();
		expect(() => probePluginHookEvents(engine, ["Stop"])).toThrow(/no "hooks" report/);
	});
});

describe("probeHookTypes", () => {
	it("keeps known types only", () => {
		const known = probeHookTypes(fakeEngine().open(), ["prompt", "agent", "http"]);
		expect([...known].sort()).toEqual(["command", "prompt"]);
	});

	it("fails when unknown types are no longer reported", () => {
		const engine = fakeEngine({ hooksSilent: true }).open();
		expect(() => probeHookTypes(engine, ["prompt"])).toThrow(/did not reject the canary/);
	});
});

describe("probeMcpServerFields", () => {
	it("detects typed fields across transports", () => {
		const detected = probeMcpServerFields(fakeEngine().open(), [
			"args",
			"env",
			"url",
			"headers",
			"madeUp",
		]);
		expect([...detected].sort()).toEqual(["args", "command", "env", "headers", "url"]);
	});

	it("fails when the engine reports every key, canary included", () => {
		const engine = fakeEngine({ mcpReportEverything: true }).open();
		expect(() => probeMcpServerFields(engine, ["args"])).toThrow(/canaries misbehaved/);
	});
});

describe("probeSettingsKeys", () => {
	it("detects typed top-level keys", () => {
		const detected = probeSettingsKeys(
			fakeEngine().open(),
			[],
			["model", "cleanupPeriodDays", "includeCoAuthoredBy", "sandbox", "madeUp"],
			"permissions",
		);
		expect([...detected].sort()).toEqual([
			"cleanupPeriodDays",
			"includeCoAuthoredBy",
			"model",
			"permissions",
			"sandbox",
		]);
	});

	it("detects nested keys under a prefix", () => {
		const detected = probeSettingsKeys(
			fakeEngine().open(),
			["permissions"],
			["deny", "defaultMode", "madeUp"],
			"allow",
		);
		expect([...detected].sort()).toEqual(["allow", "defaultMode", "deny"]);
	});

	it("does not count a key the engine only remembers as renamed", () => {
		const detected = probeSettingsKeys(fakeEngine().open(), [], ["oldName"], "permissions");
		expect(detected.has("oldName")).toBe(false);
	});

	it("survives one candidate masking the control key", () => {
		// With `allow` in the batch the fake stops reporting `allowWrite`, as
		// 2.1.358 does. The control run still vouches for the report format.
		const detected = probeSettingsKeys(
			fakeEngine().open(),
			["sandbox", "filesystem"],
			["allow", "denyRead", "madeUp"],
			"allowWrite",
		);
		expect([...detected].sort()).toEqual(["allow", "allowWrite", "denyRead"]);
	});

	it("fails when doctor reports nothing", () => {
		const engine = fakeEngine({ doctorSilent: true }).open();
		expect(() => probeSettingsKeys(engine, [], ["model"], "permissions")).toThrow(
			/canaries misbehaved/,
		);
	});

	it("fails when doctor reports every key, canary included", () => {
		const engine = fakeEngine({ doctorReportEverything: true }).open();
		expect(() => probeSettingsKeys(engine, [], ["model"], "permissions")).toThrow(
			/canaries misbehaved/,
		);
	});
});

describe("probeSettingsHookEvents", () => {
	it("returns the list the engine prints", () => {
		expect([...probeSettingsHookEvents(fakeEngine().open())].sort()).toEqual([
			"Notification",
			"PostToolUse",
			"PreToolUse",
			"SessionStart",
			"Setup",
			"Stop",
		]);
	});

	it("fails when the engine stops listing the valid events", () => {
		const engine = fakeEngine({ hookEventsWithoutList: true }).open();
		expect(() => probeSettingsHookEvents(engine)).toThrow(/did not list the valid events/);
	});

	it("fails when doctor reports nothing", () => {
		const engine = fakeEngine({ doctorSilent: true }).open();
		expect(() => probeSettingsHookEvents(engine)).toThrow(EngineProbeError);
	});
});

describe("probeSettingsEnum", () => {
	it("returns the enum the engine prints", () => {
		expect(probeSettingsEnum(fakeEngine().open(), ["permissions", "defaultMode"])).toEqual([
			"acceptEdits",
			"default",
			"plan",
		]);
	});

	it("returns null when the engine prints no list", () => {
		const engine = fakeEngine({ enumWithoutList: true }).open();
		expect(probeSettingsEnum(engine, ["permissions", "defaultMode"])).toBeNull();
	});

	it("returns null for a path that is not an enum", () => {
		expect(probeSettingsEnum(fakeEngine().open(), ["model"])).toBeNull();
	});
});

describe("isEvidenceOfKnownKey", () => {
	it.each([
		"Expected array, but received number",
		"Invalid input: expected string, received number. The plugin loader drops this server at load.",
		'Invalid value. Expected one of: "acceptEdits", "plan"',
		'"modelPricing" must be an object; received number. It was ignored.',
		"Too big: expected number to be <=1",
		"Something here can't be read, so it opens nothing.",
		'"isolation" is only honored from managed settings and was ignored here.',
		'"allowedMarketplaces" is an alias for "strictKnownMarketplaces" and this file sets both',
	])("accepts %s", (message) => {
		expect(isEvidenceOfKnownKey(message)).toBe(true);
	});

	it.each([
		"This was renamed and does nothing now. Use sandbox.network.allow.",
		"Unrecognized key",
		"Some wording this probe has never seen",
		"",
	])("rejects %s", (message) => {
		expect(isEvidenceOfKnownKey(message)).toBe(false);
	});
});
