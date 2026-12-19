#!/usr/bin/env bash
# Publish @llmgates_api/pi-llmgates-provider using NPM_TOKEN from .env.
# Gate flow: pre-publish-gate.sh → unpacked-directory verification → gate-record-pass.sh
# → OTP auth conversation → this script. This script never performs the OTP conversation.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [[ ! -f .env ]]; then
	echo "error: missing .env (copy .env.example and set NPM_TOKEN)" >&2
	exit 1
fi

read_npm_token() {
	node --input-type=module -e '
		import { readFileSync } from "node:fs";
		let text;
		try { text = readFileSync(".env", "utf8"); } catch { process.exit(2); }
		for (const line of text.split(/\r?\n/)) {
			const m = line.match(/^\s*NPM_TOKEN\s*=\s*(.*?)\s*$/);
			if (!m) continue;
			let value = m[1];
			if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'"'"'") && value.endsWith("'"'"'"))) value = value.slice(1, -1);
			if (!value) process.exit(1);
			process.stdout.write(value);
			process.exit(0);
		}
		process.exit(1);
	'
}

NPM_TOKEN_VALUE="$(read_npm_token)" || {
	echo "error: NPM_TOKEN empty in .env" >&2
	exit 1
}
unset NPM_TOKEN

PASS_FILE=".gate/pre-publish-pass.json"
BUILD_FILE=".gate/pre-publish-build.json"
HEAD="$(git rev-parse HEAD)"
GATE_COMMIT=""
GATE_VERSION=""

if [[ "${GATE_SKIP:-}" == "1" ]]; then
	echo "warning: GATE_SKIP=1 — maintainer emergency override; no receipt will be treated as proof" >&2
else
	node ./scripts/gate-receipt.mjs assert-clean
	if [[ ! -f "$PASS_FILE" || ! -f "$BUILD_FILE" ]]; then
		echo "error: missing gate receipts — complete docs/pre-publish-gate.md §2–§4 first" >&2
		exit 1
	fi
	GATE_COMMIT="$(node -p "require('./${PASS_FILE}').commit")"
	GATE_VERSION="$(node -p "require('./${PASS_FILE}').version_at_gate")"
	GATE_STATUS="$(node -p "require('./${PASS_FILE}').status")"
	GATE_SCHEMA="$(node -p "require('./${PASS_FILE}').schema")"
	if [[ "$GATE_STATUS" != "PASS" || "$GATE_SCHEMA" != "pre-publish-gate/v2" ]]; then
		echo "error: $PASS_FILE is not a valid v2 PASS receipt" >&2
		exit 1
	fi
	if [[ "$HEAD" == "$GATE_COMMIT" ]]; then
		:
	else
		node ./scripts/validate-bump.mjs "$GATE_COMMIT" "$HEAD"
		echo "==> validated bump-only changes since gate commit $GATE_COMMIT"
	fi
fi

VERSION="$(node -p "require('./package.json').version")"
echo "Publishing @llmgates_api/pi-llmgates-provider@$VERSION"

if [[ "${SKIP_CHECK:-}" != "1" ]]; then
	npm run check
fi

# Pack only after the explicit build. npm pack also runs prepack, whose clean build
# removes stale dist files again. The tarball below is the exact artifact passed to
# npm publish; the final receipt binds its bytes before any registry operation.
npm run build
PACK_OUTPUT="$(npm pack 2>&1)"
PUBLISH_TGZ="$(echo "$PACK_OUTPUT" | tail -1)"
if [[ ! -f "$PUBLISH_TGZ" ]]; then
	echo "error: npm pack did not produce $PUBLISH_TGZ" >&2
	exit 1
fi

# shellcheck source=lib/assert-tarball.sh
source "$ROOT/scripts/lib/assert-tarball.sh"
assert_publish_tarball "$PUBLISH_TGZ"

if [[ "${GATE_SKIP:-}" != "1" ]]; then
	PUBLISH_SHA256="$(sha256sum "$PUBLISH_TGZ" | awk '{print $1}')"
	node ./scripts/gate-receipt.mjs final \
		--tgz "$PUBLISH_TGZ" \
		--build-file "$BUILD_FILE" \
		--pass-file "$PASS_FILE" >/dev/null
	echo "  final receipt: .gate/pre-publish-final.json"
	echo "  final sha256:  $PUBLISH_SHA256"
fi

NPM_TOKEN="$NPM_TOKEN_VALUE" npm publish "$PUBLISH_TGZ" --access public --ignore-scripts "$@"

REMOTE="$(NPM_TOKEN="$NPM_TOKEN_VALUE" npm view @llmgates_api/pi-llmgates-provider version)"
echo "Published. registry version=$REMOTE"
echo
echo "Install examples (send to user):"
echo "  pi install npm:@llmgates_api/pi-llmgates-provider              # first install"
echo "  pi update npm:@llmgates_api/pi-llmgates-provider               # upgrade an existing install"
echo "  pi install npm:@llmgates_api/pi-llmgates-provider@$VERSION      # pin this version"
echo "  pi install -l npm:@llmgates_api/pi-llmgates-provider@$VERSION   # this project only"
echo "  (for an existing install, a version-less 'pi install' only moves within ^<installed> — see docs/npm-package.md 2)"
echo
echo "Tag (if needed): git tag v$VERSION && git push origin v$VERSION"
