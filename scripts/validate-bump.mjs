#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(join(fileURLToPath(new URL(".", import.meta.url)), ".."));
const [base, head = "HEAD"] = process.argv.slice(2);
if (!base) throw new Error("usage: validate-bump.mjs <gate-commit> [head]");

function git(...args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}
function readAt(commit, path) {
	return git("show", `${commit}:${path}`);
}
function sameExceptVersion(before, after, path) {
	const oldPkg = JSON.parse(before);
	const newPkg = JSON.parse(after);
	const oldVersion = oldPkg.version;
	const newVersion = newPkg.version;
	if (typeof oldVersion !== "string" || typeof newVersion !== "string" || oldVersion === newVersion) {
		throw new Error(`${path} must change exactly the package version`);
	}
	const normalize = (value) => {
		const copy = structuredClone(value);
		copy.version = oldVersion;
		return JSON.stringify(copy);
	};
	if (normalize(oldPkg) !== normalize(newPkg)) throw new Error(`${path} changed fields other than version`);
	return { oldVersion, newVersion };
}

const changed = git("diff", "--name-only", base, head).split(/\r?\n/).filter(Boolean);
const allowed = new Set([
	"package.json",
	"package-lock.json",
	"README.md",
	"README.en.md",
	"docs/npm-package.md",
	"CHANGELOG.md",
]);
for (const path of changed) {
	if (!allowed.has(path)) throw new Error(`non-bump change since gate: ${path}`);
}
if (!changed.includes("package.json")) throw new Error("package.json must carry the version bump");

const oldPackage = JSON.parse(readAt(base, "package.json"));
const newPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { oldVersion, newVersion } = sameExceptVersion(
	JSON.stringify(oldPackage),
	JSON.stringify(newPackage),
	"package.json",
);

if (changed.includes("package-lock.json")) {
	const oldLock = JSON.parse(readAt(base, "package-lock.json"));
	const newLock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
	const normalizeLock = (value) => {
		const copy = structuredClone(value);
		if (typeof copy.version === "string") copy.version = oldVersion;
		if (copy.packages?.[""] && typeof copy.packages[""].version === "string") {
			copy.packages[""].version = oldVersion;
		}
		return JSON.stringify(copy);
	};
	if (normalizeLock(oldLock) !== normalizeLock(newLock)) {
		throw new Error("package-lock.json changed fields other than the root version");
	}
}

for (const path of ["README.md", "README.en.md", "docs/npm-package.md"]) {
	if (!changed.includes(path)) continue;
	const before = readAt(base, path);
	const after = readFileSync(join(root, path), "utf8");
	if (after.replaceAll(newVersion, oldVersion) !== before) {
		throw new Error(`${path} contains changes other than ${oldVersion} → ${newVersion}`);
	}
}

if (changed.includes("CHANGELOG.md")) {
	const diff = git("diff", "--unified=0", base, head, "--", "CHANGELOG.md");
	const additions = diff
		.split("\n")
		.filter((line) => line.startsWith("+") && !line.startsWith("+++"));
	const allowedAddition = (line) =>
		(line.startsWith("+##") && line.includes(newVersion)) ||
		(line.startsWith("+[") && line.includes(newVersion) && line.includes("]:"));
	if (additions.length === 0 || additions.some((line) => !allowedAddition(line))) {
		throw new Error("CHANGELOG.md bump changes may only add the new version heading or its link");
	}
}

console.log(`bump validation: PASS (${oldVersion} → ${newVersion})`);
