#!/usr/bin/env node
// Writes one version into every manifest that carries it: the npm package and
// the Claude Code plugin under plugin/. The plugin's hook runs the npm package
// at the plugin's own version, so the two must never differ.
// Usage: node ci/set-version.mjs <version>
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
	console.error(`set-version: not a version: ${JSON.stringify(version)}`);
	process.exit(1);
}

for (const file of ["package.json", "plugin/.claude-plugin/plugin.json"]) {
	const manifest = JSON.parse(readFileSync(file, "utf8"));
	manifest.version = version;
	writeFileSync(file, `${JSON.stringify(manifest, null, "\t")}\n`);
	console.log(`${file}: ${version}`);
}
