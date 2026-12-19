#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const gateDir = join(root, ".gate");
const tsc = join(root, "node_modules", ".bin", "tsc");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
execFileSync(tsc, ["-p", join(root, "tsconfig.build.json")], {
	cwd: root,
	stdio: "inherit",
});

function listFiles(directory) {
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...listFiles(path));
		else if (entry.isFile()) files.push(path);
	}
	return files;
}

const files = listFiles(dist)
	.map((path) => relative(dist, path).split("\\").join("/"))
	.sort()
	.map((path) => ({
		path,
		bytes: statSync(join(dist, path)).size,
		sha256: createHash("sha256").update(readFileSync(join(dist, path))).digest("hex"),
	}));

mkdirSync(gateDir, { recursive: true });
writeFileSync(
	join(gateDir, "dist-manifest.json"),
	JSON.stringify(
		{
			schema: "pi-llmgates/dist-manifest/v1",
			generated_at: new Date().toISOString(),
			files,
		},
		null,
	) + "\n",
);
console.log(`Built ${files.length} emitted file(s); manifest: .gate/dist-manifest.json`);
