#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const input = process.argv[2];
if (!input) throw new Error("usage: package-smoke.mjs <tarball-or-unpacked-directory>");

let packageRoot = resolve(input);
let temporaryRoot;
let extractedTarball = false;
try {
	if (!existsSync(join(packageRoot, "package.json"))) {
		temporaryRoot = mkdtempSync(join(tmpdir(), "pi-llmgates-package-smoke-"));
		execFileSync("tar", ["-xzf", packageRoot, "-C", temporaryRoot, "--strip-components=1"]);
		packageRoot = temporaryRoot;
		extractedTarball = true;
	}
	const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	if (extractedTarball) {
		// A tarball has no node_modules. Its manifest still contains the project's
		// devDependencies, so remove those from the disposable copy before npm
		// install; otherwise --omit=dev also suppresses explicitly requested peers
		// that are listed there. Install published dependencies and explicit peer
		// ranges so this mode is self-contained. The CI workflow passes an
		// already-installed directory and skips this branch.
		const installPkg = { ...pkg };
		delete installPkg.devDependencies;
		writeFileSync(join(packageRoot, "package.json"), JSON.stringify(installPkg));
		const peerSpecs = Object.entries(pkg.peerDependencies ?? {}).map(
			([name, range]) => `${name}@${range}`,
		);
		execFileSync(
			"npm",
			[
				"install",
				"--no-save",
				"--omit=dev",
				"--ignore-scripts",
				"--no-audit",
				"--no-fund",
				"--package-lock=false",
				...peerSpecs,
			],
			{ cwd: packageRoot, stdio: "inherit" },
		);
	}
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
