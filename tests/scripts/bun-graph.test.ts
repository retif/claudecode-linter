import * as zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	extractBunEmbeddedModules,
	SourcelessBundleError,
} from "../../scripts/extract-contracts.js";
import {
	parseBunModuleGraph,
	proveSourceless,
	readEmbeddedText,
	readEmbeddedTexts,
} from "../../scripts/lib/bun-graph.js";

const VERSION = "9.9.9";
const LOADER_JS = 1;
const LOADER_FILE = 5;

interface FakeModule {
	name: string;
	contents?: Buffer;
	bytecodeLength?: number;
	loader: number;
}

/**
 * Build a binary with a Bun module graph in the layout measured on 2.1.358:
 * payload, 52-byte records, 32-byte offsets block, trailer.
 */
function fakeBinary(
	modules: FakeModule[],
	opts: { entry?: number; recordSize?: number; banner?: boolean; trailer?: boolean } = {},
): Buffer {
	const recordSize = opts.recordSize ?? 52;
	const chunks: Buffer[] = [];
	let offset = 0;
	const put = (buf: Buffer): [number, number] => {
		const at = offset;
		chunks.push(buf);
		offset += buf.length;
		return [at, buf.length];
	};
	if (opts.banner !== false) put(Buffer.from(`${VERSION} (Claude Code)\0`));

	const records: Buffer[] = [];
	for (const m of modules) {
		const rec = Buffer.alloc(recordSize);
		const [nameOff, nameLen] = put(Buffer.from(m.name));
		const [contentsOff, contentsLen] = put(m.contents ?? Buffer.alloc(0));
		rec.writeUInt32LE(nameOff, 0);
		rec.writeUInt32LE(nameLen, 4);
		rec.writeUInt32LE(contentsOff, 8);
		rec.writeUInt32LE(contentsLen, 12);
		rec.writeUInt32LE(m.bytecodeLength ?? 0, 28);
		rec[recordSize - 4] = 1; // encoding
		rec[recordSize - 3] = m.loader;
		records.push(rec);
	}
	const [tableOff, tableLen] = put(Buffer.concat(records));

	const offsets = Buffer.alloc(32);
	offsets.writeBigUInt64LE(BigInt(offset), 0);
	offsets.writeUInt32LE(tableOff, 8);
	offsets.writeUInt32LE(tableLen, 12);
	offsets.writeUInt32LE(opts.entry ?? 0, 16);

	return Buffer.concat([
		Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]), // ELF-ish prefix
		...chunks,
		offsets,
		opts.trailer === false ? Buffer.alloc(0) : Buffer.from("\n---- Bun! ----\n"),
	]);
}

const sourcelessModules = (): FakeModule[] => [
	{ name: "/$bunfs/root/cli", loader: LOADER_JS },
	{ name: "/$bunfs/root/src/worker.js", loader: LOADER_JS },
	{
		name: "/$bunfs/root/notes-0a1b2c3d.md.zst",
		loader: LOADER_FILE,
		contents: Buffer.from("plain notes"),
	},
];

describe("parseBunModuleGraph", () => {
	it("reads names, contents and loaders", () => {
		const graph = parseBunModuleGraph(fakeBinary(sourcelessModules()));
		expect(graph.modules.map((m) => m.name)).toEqual([
			"/$bunfs/root/cli",
			"/$bunfs/root/src/worker.js",
			"/$bunfs/root/notes-0a1b2c3d.md.zst",
		]);
		expect(graph.modules[2].contents.toString()).toBe("plain notes");
		expect(graph.modules[0].loader).toBe(LOADER_JS);
		expect(graph.entryPointId).toBe(0);
	});

	it("throws when there is no trailer", () => {
		expect(() =>
			parseBunModuleGraph(fakeBinary(sourcelessModules(), { trailer: false })),
		).toThrow(/no Bun module-graph trailer/);
	});

	it("throws when the table is not made of 52-byte records", () => {
		// Two 60-byte records: 120 bytes, not a multiple of 52.
		expect(() =>
			parseBunModuleGraph(
				fakeBinary(sourcelessModules().slice(0, 2), { recordSize: 60 }),
			),
		).toThrow(/not a multiple of the 52-byte record/);
	});

	it("throws when a different record size happens to divide evenly", () => {
		// Thirteen 64-byte records are 832 bytes = sixteen 52-byte records, so
		// only the name check can tell the layout is wrong.
		const modules = Array.from({ length: 13 }, (_, i) => ({
			name: `/$bunfs/root/m${i}.js`,
			loader: LOADER_JS,
		}));
		expect(() =>
			parseBunModuleGraph(fakeBinary(modules, { recordSize: 64 })),
		).toThrow(/implausible name|outside the payload/);
	});

	it("throws when the entry point is outside the table", () => {
		expect(() =>
			parseBunModuleGraph(fakeBinary(sourcelessModules(), { entry: 7 })),
		).toThrow(/entry point id/);
	});
});

describe("proveSourceless", () => {
	it("accepts a binary whose JS modules are all empty", () => {
		const verdict = proveSourceless(fakeBinary(sourcelessModules()), VERSION);
		expect(verdict.sourceless).toBe(true);
		expect(verdict.reason).toMatch(/all 2 JS module\(s\)/);
		expect(verdict.graph?.modules).toHaveLength(3);
	});

	it("refuses when a JS module still has contents", () => {
		const modules = sourcelessModules();
		modules[1].contents = Buffer.from("export var x=1;");
		const verdict = proveSourceless(fakeBinary(modules), VERSION);
		expect(verdict.sourceless).toBe(false);
		expect(verdict.reason).toMatch(/still carry contents or bytecode/);
	});

	it("refuses when a JS module still has bytecode", () => {
		const modules = sourcelessModules();
		modules[0].bytecodeLength = 4096;
		expect(proveSourceless(fakeBinary(modules), VERSION).sourceless).toBe(false);
	});

	it("refuses a binary that is not the release asked for", () => {
		const verdict = proveSourceless(fakeBinary(sourcelessModules()), "1.2.3");
		expect(verdict.sourceless).toBe(false);
		expect(verdict.reason).toMatch(/does not identify itself as Claude Code 1\.2\.3/);
	});

	it("refuses when the graph cannot be read", () => {
		const verdict = proveSourceless(
			fakeBinary(sourcelessModules(), { trailer: false }),
			VERSION,
		);
		expect(verdict.sourceless).toBe(false);
		expect(verdict.reason).toMatch(/module graph unreadable/);
	});

	it("refuses when the layout no longer matches", () => {
		const verdict = proveSourceless(
			fakeBinary(sourcelessModules().slice(0, 2), { recordSize: 60 }),
			VERSION,
		);
		expect(verdict.sourceless).toBe(false);
	});

	it("refuses when the entry point is not JavaScript", () => {
		const verdict = proveSourceless(
			fakeBinary(sourcelessModules(), { entry: 2 }),
			VERSION,
		);
		expect(verdict.sourceless).toBe(false);
		expect(verdict.reason).toMatch(/no JavaScript entry point/);
	});

	it("refuses a graph with no JS modules at all", () => {
		const verdict = proveSourceless(
			fakeBinary([sourcelessModules()[2]]),
			VERSION,
		);
		expect(verdict.sourceless).toBe(false);
	});
});

describe("extractBunEmbeddedModules on a sourceless binary", () => {
	it("throws SourcelessBundleError carrying the graph", () => {
		let caught: unknown;
		try {
			extractBunEmbeddedModules(fakeBinary(sourcelessModules()), VERSION);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(SourcelessBundleError);
		expect((caught as SourcelessBundleError).graph.modules).toHaveLength(3);
		expect((caught as Error).message).toMatch(/ships no JavaScript source/);
	});

	it("stays a plain layout error when the source is merely not found", () => {
		// A JS module with contents but no version banner: the bundle is there
		// and the slicer missed it. That must not switch modes.
		const modules = sourcelessModules();
		modules[0].contents = Buffer.from("var bundle=1;");
		let caught: unknown;
		try {
			extractBunEmbeddedModules(fakeBinary(modules), VERSION);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught).not.toBeInstanceOf(SourcelessBundleError);
		expect((caught as Error).message).toMatch(/not provably sourceless/);
	});
});

describe("readEmbeddedText", () => {
	const zstd = (
		zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }
	).zstdCompressSync;

	it("returns an uncompressed asset as is", () => {
		const graph = parseBunModuleGraph(fakeBinary(sourcelessModules()));
		expect(readEmbeddedText(graph, /^notes-[0-9a-f]+\.md\.zst$/)).toBe("plain notes");
	});

	it.skipIf(!zstd)("decompresses a zstd asset", () => {
		const modules = sourcelessModules();
		modules[2].contents = zstd!(Buffer.from("declare module 'claude-code' {}"));
		const graph = parseBunModuleGraph(fakeBinary(modules));
		expect(readEmbeddedText(graph, /\.md\.zst$/)).toBe(
			"declare module 'claude-code' {}",
		);
	});

	it("returns null when nothing matches", () => {
		const graph = parseBunModuleGraph(fakeBinary(sourcelessModules()));
		expect(readEmbeddedText(graph, /^tools-external\.d\.ts-/)).toBeNull();
	});

	it("does not match an empty module", () => {
		const graph = parseBunModuleGraph(fakeBinary(sourcelessModules()));
		expect(readEmbeddedText(graph, /^cli$/)).toBeNull();
	});

	it("throws rather than pick one of several matches", () => {
		const modules = [
			...sourcelessModules(),
			{
				name: "/$bunfs/root/notes-ffffffff.md.zst",
				loader: LOADER_FILE,
				contents: Buffer.from("other notes"),
			},
		];
		const graph = parseBunModuleGraph(fakeBinary(modules));
		expect(() => readEmbeddedText(graph, /^notes-/)).toThrow(/2 embedded assets match/);
		expect(readEmbeddedTexts(graph, /^notes-/)).toEqual(["plain notes", "other notes"]);
	});
});
