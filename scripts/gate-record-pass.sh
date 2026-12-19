#!/usr/bin/env bash
# Record the manual portion of docs/pre-publish-gate.md (§3–§4).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

BUILD_FILE=".gate/pre-publish-build.json"
if [[ ! -f "$BUILD_FILE" ]]; then
	echo "error: missing $BUILD_FILE — run ./scripts/pre-publish-gate.sh first" >&2
	exit 1
fi

TESTS="${GATE_TESTS:-}"
INSTALL_METHOD="${GATE_INSTALL_METHOD:-}"
PI_VERSION="${GATE_PI_VERSION:-}"
VERIFIED_BY="${GATE_VERIFIED_BY:-}"
while [[ $# -gt 0 ]]; do
	case "$1" in
	--tests) TESTS="${2:-}"; shift 2 ;;
	--install-method) INSTALL_METHOD="${2:-}"; shift 2 ;;
	--pi-version) PI_VERSION="${2:-}"; shift 2 ;;
	--verified-by|--by) VERIFIED_BY="${2:-}"; shift 2 ;;
	-h|--help)
		echo "Usage: $0 --tests \"login,catalog,smoke-reload\" --install-method pi-unpacked-dir --pi-version 1.6.1 --verified-by \"name\""
		exit 0
		;;
	*) echo "error: unknown argument: $1" >&2; exit 1 ;;
	esac
done

if [[ -z "$TESTS" || -z "$INSTALL_METHOD" || -z "$PI_VERSION" || -z "$VERIFIED_BY" ]]; then
	echo "error: --tests, --install-method, --pi-version and --verified-by are required" >&2
	exit 1
fi

case "$INSTALL_METHOD" in
	pi-unpacked-dir|npm-unpacked-dir|pi-registry) ;;
	*) echo "error: unsupported --install-method: $INSTALL_METHOD" >&2; exit 1 ;;
esac
if [[ ! "$PI_VERSION" =~ ^([0-9]+\.[0-9]+\.[0-9]+|latest)$ ]]; then
	echo "error: --pi-version must be a semver or latest" >&2
	exit 1
fi

IFS=',' read -r -a TEST_ITEMS <<<"$TESTS"
for item in "${TEST_ITEMS[@]}"; do
	item="${item//[[:space:]]/}"
	if [[ ! "$item" =~ ^(login|catalog|smoke-reload|inference|endpoint|balance|input-history|restore-last-model|model-audit|tps|compat-[0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
		echo "error: unsupported gate test id: $item" >&2
		exit 1
	fi
done

node ./scripts/gate-receipt.mjs assert-clean
HEAD="$(git rev-parse HEAD)"
BUILD_COMMIT="$(node -p "require('./${BUILD_FILE}').commit")"
BUILD_TGZ="$(node -p "require('./${BUILD_FILE}').tgz")"
BUILD_SHA="$(node -p "require('./${BUILD_FILE}').sha256")"
if [[ "$HEAD" != "$BUILD_COMMIT" ]]; then
	echo "error: HEAD ($HEAD) != build commit ($BUILD_COMMIT); re-run ./scripts/pre-publish-gate.sh" >&2
	exit 1
fi
if [[ ! -f "$BUILD_TGZ" ]]; then
	echo "error: gate tarball is missing: $BUILD_TGZ" >&2
	exit 1
fi
if [[ "$(sha256sum "$BUILD_TGZ" | awk '{print $1}')" != "$BUILD_SHA" ]]; then
	echo "error: gate tarball SHA-256 no longer matches the build receipt" >&2
	exit 1
fi

VERIFIED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export GATE_BUILD_FILE="$BUILD_FILE"
export GATE_TESTS_VALUE="$TESTS"
export GATE_INSTALL_METHOD_VALUE="$INSTALL_METHOD"
export GATE_PI_VERSION_VALUE="$PI_VERSION"
export GATE_VERIFIED_BY_VALUE="$VERIFIED_BY"
export GATE_VERIFIED_AT="$VERIFIED_AT"
node <<'EOF'
const fs = require("node:fs");
const build = JSON.parse(fs.readFileSync(process.env.GATE_BUILD_FILE, "utf8"));
const tests = (process.env.GATE_TESTS_VALUE ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const pass = {
  schema: "pre-publish-gate/v2",
  status: "PASS",
  commit: build.commit,
  version_at_gate: build.version,
  tgz: build.tgz,
  sha256: build.sha256,
  built_at: build.built_at,
  manual_witness: {
    claim: "manual_observation_not_machine_proof",
    tests,
    install_method: process.env.GATE_INSTALL_METHOD_VALUE,
    pi_version: process.env.GATE_PI_VERSION_VALUE,
    verified_by: process.env.GATE_VERIFIED_BY_VALUE,
    verified_at: process.env.GATE_VERIFIED_AT,
  },
};
fs.writeFileSync(".gate/pre-publish-pass.json", JSON.stringify(pass, null, 2) + "\n");
EOF

echo "Gate PASS recorded → .gate/pre-publish-pass.json"
echo "  commit: $HEAD"
echo "  tests: $TESTS"
echo "  install: $INSTALL_METHOD"
echo "  pi: $PI_VERSION"
echo "  by: $VERIFIED_BY"
