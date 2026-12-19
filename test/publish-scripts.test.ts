import { execFileSync, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const assertScript = join(repoRoot, "scripts/lib/assert-tarball.sh");
const recordScript = join(repoRoot, "scripts/gate-record-pass.sh");
const receiptScript = join(repoRoot, "scripts/gate-receipt.mjs");
const bumpScript = join(repoRoot, "scripts/validate-bump.mjs");
// Snapshotted before any test runs: nothing here may create or destroy a real receipt.
const gateReceiptExisted = existsSync(join(repoRoot, ".gate/pre-publish-pass.json"));

function requiredPackageTree(root: string): void {
	const pkg = join(root, "package");
	mkdirSync(join(pkg, "dist"), { recursive: true });
	for (const rel of [
		"package.json",
		"dist/index.js",
		"dist/tps.js",
		"README.md",
		"README.en.md",
		"CHANGELOG.md",
		"LICENSE",
	]) {
		writeFileSync(join(pkg, rel), `${rel}\n`);
	}
}

function packTree(root: string, extraArgs: string[] = []): string {
	const tgz = join(root, "pkg.tgz");
	execFileSync("tar", ["-czf", tgz, "-C", root, "package", ...extraArgs]);
	return tgz;
}

describe("assert-tarball.sh", () => {
	it("accepts a tarball that contains every published path", () => {
		const dir = mkdtempSync(join(tmpdir(), "llg-tgz-ok-"));
		try {
			requiredPackageTree(dir);
			const tgz = packTree(dir);
			execFileSync("bash", [assertScript, tgz], {
				encoding: "utf8",
				env: { ...process.env, DIST_MANIFEST: join(dir, "missing-manifest.json") },
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects a tarball missing README.en.md", () => {
		const dir = mkdtempSync(join(tmpdir(), "llg-tgz-missing-"));
		try {
			requiredPackageTree(dir);
			rmSync(join(dir, "package/README.en.md"));
			const tgz = packTree(dir);
			expect(() => execFileSync("bash", [assertScript, tgz])).toThrow(/README\.en\.md/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects same-path dist content that differs from the emitted manifest", () => {
		const dir = mkdtempSync(join(tmpdir(), "llg-tgz-manifest-"));
		try {
			requiredPackageTree(dir);
			const expectedFiles = ["index.js", "tps.js"].map((path) => {
				const content = readFileSync(join(dir, "package/dist", path));
				return {
					path,
					bytes: content.byteLength,
					sha256: createHash("sha256").update(content).digest("hex"),
				};
			});
			const manifest = join(dir, "dist-manifest.json");
			writeFileSync(
				manifest,
				JSON.stringify({ schema: "pi-llmgates/dist-manifest/v1", files: expectedFiles }),
			);
			writeFileSync(join(dir, "package/dist/index.js"), "tampered\\n");
			const tgz = packTree(dir);
			expect(() => execFileSync("node", [join(repoRoot, "scripts/assert-tarball.mjs"), tgz, manifest])).toThrow(
				/mismatch for package\/dist\/index\.js/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("publish receipt tooling", () => {
	it("binds npm publish to the packed tarball and writes a final receipt", () => {
		const source = readFileSync(join(repoRoot, "scripts/publish-npm.sh"), "utf8");
		expect(source).toContain('npm publish "$PUBLISH_TGZ"');
		expect(source).toContain("gate-receipt.mjs final");
		expect(source).not.toContain('npm publish --access public --ignore-scripts "$@"');
	});
});

describe("validate-bump.mjs", () => {
	function bumpSandbox(changelog: string): { root: string; base: string } {
		const root = mkdtempSync(join(tmpdir(), "llg-bump-"));
		mkdirSync(join(root, "scripts"), { recursive: true });
		copyFileSync(bumpScript, join(root, "scripts/validate-bump.mjs"));
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.0" }) + "\n");
		writeFileSync(join(root, "CHANGELOG.md"), changelog);
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
				cwd: root,
				encoding: "utf8",
			});
		git("init", "-q");
		git("add", ".");
		git("commit", "-q", "-m", "base");
		const base = git("rev-parse", "HEAD").trim();
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.1" }) + "\n");
		return { root, base };
	}

	it("accepts an unreleased heading conversion without changing release notes", () => {
		const { root, base } = bumpSandbox("# Changelog\n\n## [Unreleased]\n- keep\n");
		try {
			writeFileSync(
				join(root, "CHANGELOG.md"),
				"# Changelog\n\n## [0.1.1] — 2026-01-01\n- keep\n[0.1.1]: https://example.invalid/compare\n",
			);
			const git = (...args: string[]) =>
				execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
					cwd: root,
					encoding: "utf8",
				});
			git("add", ".");
			git("commit", "-q", "-m", "release");
			execFileSync("node", [join(root, "scripts/validate-bump.mjs"), base], { cwd: root });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects deletion of existing release notes during a bump", () => {
		const { root, base } = bumpSandbox("# Changelog\n\n## [Unreleased]\n- delete me\n");
		try {
			writeFileSync(
				join(root, "CHANGELOG.md"),
				"# Changelog\n\n## [0.1.1] — 2026-01-01\n[0.1.1]: https://example.invalid/compare\n",
			);
			const git = (...args: string[]) =>
				execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
					cwd: root,
					encoding: "utf8",
				});
			git("add", ".");
			git("commit", "-q", "-m", "release");
			expect(() => execFileSync("node", [join(root, "scripts/validate-bump.mjs"), base], { cwd: root })).toThrow(
				/must not delete/i,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("gate-record-pass.sh schema", () => {
	function gateSandbox(): { root: string; commit: string } {
		const root = mkdtempSync(join(tmpdir(), "llg-gate-"));
		mkdirSync(join(root, "scripts"), { recursive: true });
		copyFileSync(recordScript, join(root, "scripts/gate-record-pass.sh"));
		copyFileSync(receiptScript, join(root, "scripts/gate-receipt.mjs"));
		writeFileSync(join(root, ".gitignore"), ".gate/\nfixture.tgz\n");
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
				{ cwd: root, encoding: "utf8" },
			);
		git("init", "-q");
		git("add", ".");
		git("commit", "-q", "-m", "fixture");
		return { root, commit: git("rev-parse", "HEAD").trim() };
	}

	it("accepts controlled witness fields and emits the v2 manual schema", async () => {
		const { root, commit } = gateSandbox();
		try {
			mkdirSync(join(root, ".gate"), { recursive: true });
			const tgz = join(root, "fixture.tgz");
			writeFileSync(tgz, "fixture");
			writeFileSync(join(root, ".gate/pre-publish-build.json"), `${JSON.stringify({
				schema: "pre-publish-gate/v2",
				phase: "build",
				commit,
				version: "0.0.0-test",
				tgz,
				sha256: createHash("sha256").update("fixture").digest("hex"),
				built_at: "2026-01-01T00:00:00Z",
			}, null, 2)}\n`);

			await execFileAsync(
				"bash",
				[join(root, "scripts/gate-record-pass.sh"), "--tests", "login,compat-1.6.1", "--install-method", "pi-unpacked-dir", "--pi-version", "1.6.1", "--verified-by", "test"],
				{ cwd: root },
			);

			const pass = JSON.parse(readFileSync(join(root, ".gate/pre-publish-pass.json"), "utf8")) as {
				schema: string;
				manual_witness: { tests: string[]; install_method: string; pi_version: string; verified_by: string };
				commit: string;
			};
			expect(pass.schema).toBe("pre-publish-gate/v2");
			expect(pass.manual_witness).toMatchObject({
				tests: ["login", "compat-1.6.1"],
				install_method: "pi-unpacked-dir",
				pi_version: "1.6.1",
				verified_by: "test",
			});
			expect(pass.commit).toBe(commit);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects arbitrary test IDs", async () => {
		const { root, commit } = gateSandbox();
		try {
			mkdirSync(join(root, ".gate"), { recursive: true });
			const tgz = join(root, "fixture.tgz");
			writeFileSync(tgz, "fixture");
			writeFileSync(join(root, ".gate/pre-publish-build.json"), JSON.stringify({
				schema: "pre-publish-gate/v2", phase: "build", commit, version: "0.0.0-test", tgz,
				sha256: createHash("sha256").update("fixture").digest("hex"), built_at: "now",
			}));
			await expect(execFileAsync(
				"bash",
				[join(root, "scripts/gate-record-pass.sh"), "--tests", "login,arbitrary", "--install-method", "pi-unpacked-dir", "--pi-version", "1.6.1", "--verified-by", "test"],
				{ cwd: root },
			)).rejects.toThrow(/unsupported gate test id/i);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("leaves this repository's .gate receipts untouched", () => {
		expect(existsSync(join(repoRoot, ".gate/pre-publish-pass.json"))).toBe(gateReceiptExisted);
	});
});
