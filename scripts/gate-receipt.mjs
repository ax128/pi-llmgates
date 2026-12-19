#!/usr/bin/env node
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const gateDir = join(root, ".gate");

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function git(...args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

export function worktreeStatus() {
	return git("status", "--porcelain=v1", "--untracked-files=all");
}

export function assertCleanWorktree() {
	const status = worktreeStatus();
	if (status) {
		throw new Error(
			"worktree must be clean before a gate or receipt operation; " +
			"commit or remove the following paths first:\n" + status,
		);
	}
}

function fileSha256(path) {
	return sha256(readFileSync(path));
}

function packageJson() {
	return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
}

function parseArgs(args) {
	const out = {};
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
		const key = arg.slice(2).replaceAll("-", "_");
		const value = args[i + 1];
		if (!value || value.startsWith("--")) throw new Error(`missing value for ${arg}`);
		out[key] = value;
		i += 1;
	}
	return out;
}

function writeJson(path, payload) {
	mkdirSync(gateDir, { recursive: true });
	writeFileSync(path, JSON.stringify(payload, null, 2) + "\n");
}

function createBuildReceipt(tgz, manifest) {
	assertCleanWorktree();
	if (!existsSync(tgz)) throw new Error(`tarball not found: ${tgz}`);
	if (!existsSync(manifest)) throw new Error(`dist manifest not found: ${manifest}`);
	const status = worktreeStatus();
	const diff = git("diff", "--binary", "HEAD");
	const pkg = packageJson();
	const payload = {
		schema: "pre-publish-gate/v2",
		phase: "build",
		commit: git("rev-parse", "HEAD").trim(),
		version: pkg.version,
		tgz: resolve(tgz),
		sha256: fileSha256(tgz),
		dist_manifest: resolve(manifest),
		dist_manifest_sha256: fileSha256(manifest),
		worktree_status_sha256: sha256(status),
		tracked_diff_sha256: sha256(diff),
		built_at: new Date().toISOString(),
	};
	writeJson(join(gateDir, "pre-publish-build.json"), payload);
	return payload;
}

function createFinalReceipt(tgz, buildFile, passFile) {
	assertCleanWorktree();
	if (!existsSync(tgz)) throw new Error(`final tarball not found: ${tgz}`);
	const build = JSON.parse(readFileSync(buildFile, "utf8"));
	const pass = JSON.parse(readFileSync(passFile, "utf8"));
	if (build.schema !== "pre-publish-gate/v2" || build.phase !== "build") {
		throw new Error(`invalid build receipt: ${buildFile}`);
	}
	if (pass.schema !== "pre-publish-gate/v2" || pass.status !== "PASS") {
		throw new Error(`invalid manual gate receipt: ${passFile}`);
	}
	const pkg = packageJson();
	const payload = {
		schema: "pre-publish-gate/v2",
		phase: "final",
		commit: git("rev-parse", "HEAD").trim(),
		gate_commit: build.commit,
		version: pkg.version,
		tgz: resolve(tgz),
		sha256: fileSha256(tgz),
		gate_tgz_sha256: build.sha256,
		manual_witness: pass.manual_witness,
		built_at: new Date().toISOString(),
		finalized_at: new Date().toISOString(),
	};
	writeJson(join(gateDir, "pre-publish-final.json"), payload);
	return payload;
}

const [command, ...rest] = process.argv.slice(2);
try {
	if (command === "assert-clean") {
		assertCleanWorktree();
		console.log("worktree: clean");
	} else if (command === "build") {
		const args = parseArgs(rest);
		const receipt = createBuildReceipt(resolve(root, args.tgz), resolve(root, args.manifest));
		console.log(JSON.stringify(receipt, null, 2));
	} else if (command === "final") {
		const args = parseArgs(rest);
		const receipt = createFinalReceipt(
			resolve(root, args.tgz),
			resolve(root, args.build_file),
			resolve(root, args.pass_file),
		);
		console.log(JSON.stringify(receipt, null, 2));
	} else {
		throw new Error("usage: gate-receipt.mjs assert-clean | build --tgz <file> --manifest <file> | final --tgz <file> --build-file <file> --pass-file <file>");
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
