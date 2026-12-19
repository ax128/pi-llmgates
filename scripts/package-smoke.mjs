#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const input = process.argv[2];
if (!input) throw new Error("usage: package-smoke.mjs <tarball-or-unpacked-directory>");

let packageRoot = resolve(input);
let temporaryRoot;
try {
	if (!existsSync(join(packageRoot, "package.json"))) {
		temporaryRoot = mkdtempSync(join(tmpdir(), "pi-llmgates-package-smoke-"));
		execFileSync("tar", ["-xzf", packageRoot, "-C", temporaryRoot, "--strip-components=1"]);
		packageRoot = temporaryRoot;
	}
	const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	if (!Array.isArray(pkg.pi?.extensions) || pkg.pi.extensions.length < 2) {
		throw new Error("package manifest does not expose both pi extensions");
	}
	if (!pkg.files?.includes("dist")) throw new Error("package files whitelist omits dist");
	for (const peer of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
		if (typeof pkg.peerDependencies?.[peer] !== "string") {
			throw new Error(`package manifest omits peer dependency ${peer}`);
		}
	}
	for (const extension of pkg.pi.extensions) {
		const path = join(packageRoot, extension.replace(/^\.\//, ""));
		if (!existsSync(path)) throw new Error(`missing extension entry: ${extension}`);
		await import(`${pathToFileURL(path).href}?package-smoke=${Date.now()}`);
	}
	console.log(`package smoke: PASS (${pkg.name}@${pkg.version})`);
} finally {
	if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
}
