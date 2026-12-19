#!/usr/bin/env node
import { createHash } from "node:crypto";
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
	const expectedDist = new Set();
	for (const file of manifest.files) {
		if (
			!file ||
			typeof file.path !== "string" ||
			!file.path ||
			file.path.startsWith("/") ||
			file.path.split("/").includes("..") ||
			!Number.isInteger(file.bytes) ||
			file.bytes < 0 ||
			typeof file.sha256 !== "string" ||
			!/^[0-9a-f]{64}$/i.test(file.sha256)
		) {
			throw new Error(`invalid emitted-file manifest entry: ${JSON.stringify(file)}`);
		}
		const path = `package/dist/${file.path}`;
		expectedDist.add(path);
		if (!actual.has(path)) throw new Error(`${tgz} is missing emitted file: ${path}`);
		const content = execFileSync("tar", ["-xOf", tgz, path]);
		const actualSha256 = createHash("sha256").update(content).digest("hex");
		if (content.byteLength !== file.bytes || actualSha256 !== file.sha256.toLowerCase()) {
			throw new Error(
				`${tgz} emitted file mismatch for ${path}: ` +
				`expected ${file.bytes} bytes/${file.sha256}, ` +
				`got ${content.byteLength} bytes/${actualSha256}`,
			);
		}
	}
	const actualDist = new Set([...actual].filter((path) => path.startsWith("package/dist/")));
	for (const path of actualDist) {
		if (!expectedDist.has(path)) throw new Error(`${tgz} contains stale or unexpected emitted file: ${path}`);
	}
}
