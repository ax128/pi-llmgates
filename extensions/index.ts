/**
 * OpenAI-compatible multi-gateway provider for pi (native Provider, pi >= 0.81.0).
 *
 * Every gateway (`newapi` / `sub2api` / `cpa` / `default`) is registered as its
 * own pi provider; `/login` on the bootstrap entry adds them.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { registerBalanceCommand } from "./balance.js";
import {
	createModelSelectReconciler,
	registerEndpointCommand,
} from "./endpoint.js";
import { registerEndpointSettingCommand } from "./endpoint-setting.js";
import { registerInputHistory } from "./input-history.js";
import {
	registerLastModelRestore,
	type LastModelHydrationResult,
} from "./last-model.js";
import { registerCatalogReloadCommand } from "./llmgates-reload.js";
import {
	registerCompatGateways,
	type CompatGatewayRegistration,
} from "./compat/index.js";
import { registerModelAuditCommand } from "./model-audit/command.js";
import {
	createModelAuditRuntime,
	registerModelAuditLifecycle,
	type ModelAuditRuntime,
} from "./model-audit/runtime.js";
import { envFlag, migrateLegacyConfigFiles } from "./util.js";

function logWarn(message: string): void {
	console.warn(`[pi-llmgates-provider] ${message}`);
}

function logDebug(message: string): void {
	if (envFlag("LLMGATES_DEBUG")) {
		console.info(`[pi-llmgates-provider] ${message}`);
	}
}

export default function (pi: ExtensionAPI): void {
	const agentDir = getAgentDir();

	try {
		migrateLegacyConfigFiles(agentDir);
	} catch (error) {
		logWarn(
			`Legacy config migration failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	/**
	 * Registered before the gateway wiring below and guarded on its own: input
	 * history has nothing to do with gateways, so an unparseable 2api.json must not
	 * take it down with the providers.
	 */
	try {
		registerInputHistory(pi, agentDir);
	} catch (error) {
		logWarn(
			`Input history registration failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	/**
	 * Guarded on its own for the same reason: restoring the last used model and
	 * thinking level is independent of both the gateways and the editor. The
	 * actual registration happens after compat so its session_start handler can
	 * await the provider cache-only hydration barrier.
	 */
	const registerLastModel = (
		awaitHydration?: (providerId: string) => Promise<LastModelHydrationResult>,
	): void => {
		try {
			registerLastModelRestore(pi, agentDir, { awaitHydration });
		} catch (error) {
			logWarn(
				`Last model restore registration failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	/**
	 * Upstream response model audit (`/model-audit`). Its command and root
	 * lifecycle are registered before, and guarded separately from, the gateway
	 * wiring: a broken 2api.json must not take the audit down, and an audit
	 * failure must never cost the gateways — without a runtime the providers
	 * simply do not observe.
	 */
	let modelAudit: ModelAuditRuntime | undefined;
	try {
		modelAudit = createModelAuditRuntime({ agentDir });
		registerModelAuditLifecycle(pi, modelAudit);
		registerModelAuditCommand(pi, agentDir, modelAudit);
	} catch (error) {
		modelAudit = undefined;
		logWarn(
			`Model audit registration failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	/**
	 * Do NOT rethrow out of the extension entry point: this runs inside pi's
	 * extension loader, where an exception can abort loading and take every
	 * command registered below down with it. A failed registration means no
	 * gateway is usable, so report why and leave pi otherwise intact.
	 */
	let compat: CompatGatewayRegistration;
	try {
		// Reserved ids (pi builtins, `llmgates`, the login entry) are owned by
		// compat/types.ts; nothing here adds to them.
		compat = registerCompatGateways(pi, agentDir, { modelAudit });
	} catch (error) {
		logWarn(
			`${error instanceof Error ? error.message : String(error)}. ` +
				"No gateway and no gateway command was registered; fix the reported problem and run /reload.",
		);
		registerLastModel();
		return;
	}

	registerLastModel((providerId) =>
		compat.requiresHydration(providerId)
			? compat.waitForHydration(providerId)
			: Promise.resolve({ status: "ready" }),
	);

	registerEndpointCommand(pi, agentDir, compat);
	registerEndpointSettingCommand(pi, agentDir, compat);
	registerCatalogReloadCommand(pi, compat);
	registerBalanceCommand(pi, compat);

	// Reconcile stale scoped Model objects (old api) after a /endpoint change so
	// Ctrl+P cycling rebinds to the registry's composed model. Self-guarded.
	const reconcileModelSelect = createModelSelectReconciler(
		() => compat.providers.keys(),
		(model) => pi.setModel(model),
	);
	pi.on("model_select", (event, ctx) => reconcileModelSelect(event, ctx));
	logDebug(`Registered ${compat.providers.size} gateway provider(s)`);
}
