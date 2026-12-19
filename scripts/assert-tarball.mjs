#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const [tgz, manifestPath] = process.argv.slice(2);
if (!tgz) throw new Error("usage: assert-tarball.mjs <file.tgz> [dist-manifest.json]");

const listed = execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" })
	.split(/\r?\n/)
	.filter((path) => path && !path.endsWith("/"));
const actual = new Set(listed);

const required = [
	"package/package.json",
	"package/dist/index.js",
	"package/dist/tps.js",
	"package/README.md",
	"package/README.en.md",
	"package/CHANGELOG.md",
	"package/LICENSE",
];
for (const path of required) {
	if (!actual.has(path)) throw new Error(`${tgz} missing required path: ${path}`);
}

if (manifestPath) {
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (manifest.schema !== "pi-llmgates/dist-manifest/v1" || !Array.isArray(manifest.files)) {
		throw new Error(`invalid emitted-file manifest: ${manifestPath}`);
	}
	const expectedDist = new Set(manifest.files.map((file) => `package/dist/${file.path}`));
	const actualDist = new Set([...actual].filter((path) => path.startsWith("package/dist/")));
	for (const path of expectedDist) {
		if (!actualDist.has(path)) throw new Error(`${tgz} is missing emitted file: ${path}`);
	}
	for (const path of actualDist) {
		if (!expectedDist.has(path)) throw new Error(`${tgz} contains stale or unexpected emitted file: ${path}`);
	}
}
