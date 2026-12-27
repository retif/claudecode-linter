/**
 * Reader for the module graph `bun build --compile` appends to a native
 * executable, and the proof that a Claude Code binary carries no JS source.
 *
 * Why this exists (oleks/claudecode-linter#61): from Claude Code 2.1.339 the
 * platform binaries are compiled ahead of time. The application's JavaScript is
 * machine code; the module graph still lists the JS modules, but with
 * zero-length `contents` and `bytecode`. Every AST-based extractor in this repo
 * therefore has nothing to parse. What the graph does still hold is a set of
 * zstd-compressed assets, among them first-party TypeScript declarations
 * (`claude-code.d.ts`, `tools-external.d.ts`) that the engine-mode extractor
 * reads.
 *
 * Layout (measured on linux-x64 2.1.358, not taken from Bun's source):
 *
 *   [payload: byte_count bytes]
 *   [Offsets, 32 bytes: byte_count u64, modules {off,len u32},
 *    entry_point_id u32, argv {off,len u32}, flags u32]
 *   ["\n---- Bun! ----\n"]
 *
 * The modules table is an array of 52-byte records inside the payload:
 * name, contents, sourcemap, bytecode, module_info, origin_path (each
 * {off,len u32}, relative to the payload start), then encoding, loader,
 * module_format, side (u8 each).
 *
 * Older releases (<= 2.1.337) use a different record size. They also still
 * carry their source, so the AST path handles them and this reader is never
 * asked. Anything that does not validate against the layout above throws:
 * a misread table must not be mistaken for "no source".
 */

import { spawnSync } from "node:child_process";
import * as zlib from "node:zlib";

const TRAILER = Buffer.from("\n---- Bun! ----\n");
const OFFSETS_SIZE = 32;
const RECORD_SIZE = 52;
/** Loader byte Bun writes for a JavaScript module. */
const LOADER_JS = 1;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export interface BunModule {
	/** Virtual path, e.g. `/$bunfs/root/cli`. */
	name: string;
	contents: Buffer;
	bytecodeLength: number;
	loader: number;
}

export interface BunGraph {
	modules: BunModule[];
	entryPointId: number;
}

/**
 * Parse the module graph. Throws when the trailer is missing or the table does
 * not match the documented layout.
 */
export function parseBunModuleGraph(binary: Buffer): BunGraph {
	const trailerAt = binary.lastIndexOf(TRAILER);
	if (trailerAt < OFFSETS_SIZE) {
		throw new Error("no Bun module-graph trailer in the binary");
	}
	const offsets = binary.subarray(trailerAt - OFFSETS_SIZE, trailerAt);
	const byteCountBig = offsets.readBigUInt64LE(0);
	const tableOff = offsets.readUInt32LE(8);
	const tableLen = offsets.readUInt32LE(12);
	const entryPointId = offsets.readUInt32LE(16);

	if (byteCountBig > BigInt(trailerAt - OFFSETS_SIZE)) {
		throw new Error(
			`module graph claims ${byteCountBig} payload bytes, more than precede the trailer`,
		);
	}
	const byteCount = Number(byteCountBig);
	const base = trailerAt - OFFSETS_SIZE - byteCount;
	if (tableLen === 0 || tableOff + tableLen > byteCount) {
		throw new Error("module table lies outside the payload");
	}
	if (tableLen % RECORD_SIZE !== 0) {
		throw new Error(
			`module table is ${tableLen} bytes, not a multiple of the ${RECORD_SIZE}-byte record this reader knows`,
		);
	}

	const slice = (off: number, len: number, what: string): Buffer => {
		if (off + len > byteCount) {
			throw new Error(`${what} lies outside the payload`);
		}
		return binary.subarray(base + off, base + off + len);
	};

	const count = tableLen / RECORD_SIZE;
	const modules: BunModule[] = [];
	for (let i = 0; i < count; i++) {
		const rec = binary.subarray(
			base + tableOff + i * RECORD_SIZE,
			base + tableOff + (i + 1) * RECORD_SIZE,
		);
		const name = slice(rec.readUInt32LE(0), rec.readUInt32LE(4), "module name")
			.toString("utf8")
			.replace(/\0+$/, "");
		// The name is the layout check: a wrong record size lands these offsets
		// on arbitrary bytes, which do not spell a virtual path.
		if (!/^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])[\x20-\x7e]*$/.test(name)) {
			throw new Error(
				`module ${i} has an implausible name (${JSON.stringify(name.slice(0, 40))}); the record layout has changed`,
			);
		}
		modules.push({
			name,
			contents: slice(
				rec.readUInt32LE(8),
				rec.readUInt32LE(12),
				`contents of ${name}`,
			),
			bytecodeLength: rec.readUInt32LE(28),
			loader: rec[49],
		});
	}
	if (entryPointId >= modules.length) {
		throw new Error("entry point id is outside the module table");
	}
	return { modules, entryPointId };
}

export interface SourcelessVerdict {
	sourceless: boolean;
	/** One sentence saying what was measured. */
	reason: string;
	graph?: BunGraph;
}

/**
 * Decide, positively, whether this binary ships without JS source.
 *
 * The answer is `sourceless: true` only when every clause is verified. Any
 * doubt — unreadable graph, a JS module that still has contents, a binary that
 * does not name the expected release — is `false`, so the caller reports the
 * original extraction failure instead of quietly switching modes. A moved
 * marker in a binary that still has source must stay a red run.
 */
export function proveSourceless(
	binary: Buffer,
	version: string,
): SourcelessVerdict {
	let graph: BunGraph;
	try {
		graph = parseBunModuleGraph(binary);
	} catch (err) {
		return {
			sourceless: false,
			reason: `module graph unreadable: ${(err as Error).message}`,
		};
	}
	if (!binary.includes(Buffer.from(`${version} (Claude Code)`))) {
		return {
			sourceless: false,
			reason: `binary does not identify itself as Claude Code ${version}`,
		};
	}
	const js = graph.modules.filter((m) => m.loader === LOADER_JS);
	const entry = graph.modules[graph.entryPointId];
	if (js.length === 0 || entry.loader !== LOADER_JS) {
		return {
			sourceless: false,
			reason: "module graph has no JavaScript entry point",
		};
	}
	const withText = js.filter(
		(m) => m.contents.length > 0 || m.bytecodeLength > 0,
	);
	if (withText.length > 0) {
		return {
			sourceless: false,
			reason:
				`${withText.length} of ${js.length} JS module(s) still carry contents or bytecode ` +
				`(first: ${withText[0].name}); the source is present but was not found`,
		};
	}
	return {
		sourceless: true,
		reason:
			`all ${js.length} JS module(s), entry ${entry.name} included, have empty ` +
			`contents and bytecode (${graph.modules.length} modules in the graph)`,
		graph,
	};
}

function zstdDecompress(data: Buffer): Buffer {
	const native = (
		zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }
	).zstdDecompressSync;
	if (native) return native(data);
	// Node < 22.15 has no zstd. The CLI is on every GitHub runner image.
	const r = spawnSync("zstd", ["-d", "-c"], {
		input: data,
		maxBuffer: 1 << 28,
	});
	if (r.status !== 0 || !r.stdout) {
		throw new Error(
			"cannot decompress zstd: this Node has no zlib.zstdDecompressSync and the `zstd` CLI failed",
		);
	}
	return r.stdout;
}

/**
 * Text of the single embedded asset whose base name matches `pattern`, or null
 * when the graph holds none. More than one match throws: picking one silently
 * would make the result depend on table order.
 */
export function readEmbeddedText(
	graph: BunGraph,
	pattern: RegExp,
): string | null {
	const hits = graph.modules.filter(
		(m) => m.contents.length > 0 && pattern.test(m.name.split("/").pop() ?? ""),
	);
	if (hits.length === 0) return null;
	if (hits.length > 1) {
		throw new Error(
			`${hits.length} embedded assets match ${pattern}: ${hits.map((h) => h.name).join(", ")}`,
		);
	}
	const raw = hits[0].contents;
	const data = raw.subarray(0, 4).equals(ZSTD_MAGIC) ? zstdDecompress(raw) : raw;
	return data.toString("utf8");
}

/** Text of every embedded asset whose base name matches, decompressed. */
export function readEmbeddedTexts(graph: BunGraph, pattern: RegExp): string[] {
	const out: string[] = [];
	for (const m of graph.modules) {
		if (m.contents.length === 0) continue;
		if (!pattern.test(m.name.split("/").pop() ?? "")) continue;
		const data = m.contents.subarray(0, 4).equals(ZSTD_MAGIC)
			? zstdDecompress(m.contents)
			: m.contents;
		out.push(data.toString("utf8"));
	}
	return out;
}
