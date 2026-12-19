#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const matrix = JSON.parse(readFileSync(join(root, "docs/compatibility-matrix.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const workflow = readFileSync(join(root, ".github/workflows/check.yml"), "utf8");

for (const peer of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
	if (pkg.peerDependencies?.[peer] !== matrix.declaredPeerRange?.[peer]) {
		throw new Error(`${peer} peer range differs between package.json and compatibility-matrix.json`);
	}
}
const required = matrix.requiredCiVersions;
if (!Array.isArray(required) || required.length === 0 || new Set(required).size !== required.length) {
	throw new Error("requiredCiVersions must be a non-empty list of unique versions");
}
for (const version of required) {
	if (!workflow.includes(`\"${version}\"`)) {
		throw new Error(`workflow is missing required compatibility version ${version}`);
	}
}
if (!workflow.includes(`\"${matrix.latestCanary}\"`)) {
	throw new Error(`workflow is missing latest canary ${matrix.latestCanary}`);
}
if (!Array.isArray(matrix.runtimeCertifiedVersions) || !Array.isArray(matrix.sourceCheckedVersions)) {
	throw new Error("compatibility evidence lists must be arrays");
}
for (const version of matrix.runtimeCertifiedVersions) {
	if (!matrix.sourceCheckedVersions.includes(version)) {
		throw new Error(`runtime-certified version ${version} is not source-checked`);
	}
}
console.log(`compatibility matrix: PASS (${required.length} required versions + ${matrix.latestCanary} canary)`);
