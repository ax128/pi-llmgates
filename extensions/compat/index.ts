import { readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type {
	Credential,
	OAuthCredential,
	Provider,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EndpointRefreshResult } from "../catalog-store.js";
import { compatInstanceAddedMessage } from "../login-ui.js";
import {
	createCompatBootstrapProvider,
	createCompatProvider,
	type CompatBootstrapResult,
	type CompatHydrationResult,
	type CompatProvider,
	type CompatProviderOptions,
} from "./provider.js";
import {
	addInstance,
	assertAuthEntryAbsent,
	decodeCompatRefreshMeta,
	deleteInstanceOverrides,
	deleteProviderAuthEntry,
	deleteProviderAuthEntryIfEqual,
	listInstances,
	parseAuthFile,
	removeInstance,
	writeProviderOAuthCredential,
} from "./storage.js";
import { normalizeInstanceId, type CompatInstance } from "./types.js";
import { errorSummary } from "../util.js";
import type { ModelAuditStreamHook } from "../model-audit/runtime.js";

export interface RegisterCompatGatewaysOptions {
	reservedProviderIds?: Iterable<string>;
	fetchImpl?: typeof fetch;
	now?: () => number;
	createProvider?: (options: CompatProviderOptions) => CompatProvider;
	/** Optional registry lookup seam; production uses the public model registry when available. */
	getRegisteredProvider?: (providerId: string) => Provider | undefined;
	/**
	 * Test seam for the auth.json watcher; production uses `fs.watch`. Kept off
	 * the user-facing surface deliberately — the poll interval stays a constant
	 * that tests reach with fake timers rather than a second injectable knob.
	 */
	watchImpl?: typeof watch;
	/** `/model-audit` observer handed to every instance provider. */
	modelAudit?: ModelAuditStreamHook;
}

export interface CompatGatewayRegistration {
	providers: Map<string, CompatProvider>;
	/** Whether a saved model belongs to a provider whose cache must hydrate before restore. */
	requiresHydration(providerId: string): boolean;
	/** Bounded cache-only hydration result for last-model restore. */
	waitForHydration(providerId: string): Promise<CompatHydrationResult>;
	/** The `/login` entry that adds new gateway instances. */
	bootstrapProvider: Provider;
	/**
	 * Foreground refresh for one instance, routed through this module so the
	 * refreshed catalog is re-registered with pi. The provider's own
	 * refreshEndpointForeground only publishes in-memory models; without the
	 * re-registration the model registry keeps the pre-change `api` and a caller
	 * verifying against it would always see a stale value.
	 */
	refreshEndpointForeground(instanceId: string): Promise<EndpointRefreshResult>;
}

export type CompatCommand =
	| { action: "list" }
	| { action: "remove"; id: string }
	| { action: "help" };

const COMPAT_COMMAND_USAGE =
	"Usage: /llmgates list | /llmgates remove <id> | /llmgates help";
const COMPAT_COMMAND_HELP = `${COMPAT_COMMAND_USAGE}\n/logout removes its selected auth.json credential; this extension then deletes the matching compatible gateway registry entry and endpoint overrides. The auth.json watcher normally triggers that immediately; if the watcher cannot start or silently misses the event, a low-frequency reconciliation picks it up within 60s. /reload or a restart still triggers a cleanup right away, but is no longer the only way to recover. Orphan auth (an auth.json key with no registry entry) must be deleted manually.`;

export function parseCompatCommand(args: string): CompatCommand {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	if (
		parts.length === 0 ||
		(parts.length === 1 && parts[0]?.toLowerCase() === "help")
	) {
		return { action: "help" };
	}
	if (parts.length === 1 && parts[0]?.toLowerCase() === "list") {
		return { action: "list" };
	}
	if (parts.length === 2 && parts[0]?.toLowerCase() === "remove") {
		return { action: "remove", id: parts[1]! };
	}
	throw new Error(COMPAT_COMMAND_USAGE);
}

export function formatCompatInstanceList(
	instances: readonly CompatInstance[],
): string {
	if (instances.length === 0)
		return "No configured compatible gateway instances.";
	return instances
		.map(
			(instance) =>
				`id=${instance.id} scheme=${instance.scheme} baseUrl=${instance.baseUrl} name=${instance.name}`,
		)
		.join("\n");
}

function errorText(error: unknown): string {
	return errorSummary(error);
}

function compatInitError(error: unknown): Error {
	return new Error(
		`Compat initialization failed: ${error instanceof Error ? error.message : String(error)}`,
		{
			cause: error,
		},
	);
}

function logWarn(message: string): void {
	console.warn(`[pi-llmgates-compat] ${message}`);
}

function readAuthMap(agentDir: string): Record<string, Credential> {
	try {
		return parseAuthFile(
			readFileSync(join(agentDir, "auth.json"), "utf8"),
		) as Record<string, Credential>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

function hasAuthEntry(
	auth: Record<string, Credential>,
	providerId: string,
): boolean {
	return Object.keys(auth).some(
		(key) => key.toLowerCase() === providerId.toLowerCase(),
	);
}

type CleanupAuthRead =
	| { status: "ok"; auth: Record<string, Credential> }
	| { status: "missing" }
	| { status: "unreadable"; error: unknown };

/**
 * Logout cleanup must never infer "logged out" from a file it could not read:
 * a missing auth.json (manual credential reset, sync gap) or one caught
 * mid-rewrite must skip the round instead of purging every instance. Unlike
 * `readAuthMap` (startup, where ENOENT legitimately means "no credentials"),
 * deletion decisions need a positively readable file.
 */
function readAuthMapForCleanup(agentDir: string): CleanupAuthRead {
	try {
		return {
			status: "ok",
			auth: parseAuthFile(
				readFileSync(join(agentDir, "auth.json"), "utf8"),
			) as Record<string, Credential>,
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { status: "missing" };
		return { status: "unreadable", error };
	}
}

function matchingOAuthCredential(
	auth: Record<string, Credential>,
	instance: CompatInstance,
): OAuthCredential | undefined {
	const credential = auth[instance.id];
	if (credential?.type !== "oauth" || !credential.access?.trim())
		return undefined;
	const meta = decodeCompatRefreshMeta(credential.refresh);
	return meta?.scheme === instance.scheme ? credential : undefined;
}

export function registerCompatGateways(
	pi: ExtensionAPI,
	agentDir: string,
	options: RegisterCompatGatewaysOptions = {},
): CompatGatewayRegistration {
	const providers = new Map<string, CompatProvider>();
	/** Providers successfully registered by this runtime, used when Pi has no ownership lookup. */
	const locallyRegisteredProviders = new Map<string, CompatProvider>();
	/** Providers removed from the active map but awaiting retryable shutdown/unregister cleanup. */
	const retiringProviders = new Map<string, CompatProvider>();
	const idTransactions = new Map<string, Promise<void>>();
	const reservedProviderIds = [...(options.reservedProviderIds ?? [])];
	const watchImpl = options.watchImpl ?? watch;
	const createProvider = options.createProvider ?? createCompatProvider;
	const HYDRATION_TIMEOUT_MS = 1_000;
	let runtimeRegistry: {
		getRegisteredNativeProvider?: (providerId: string) => Provider | undefined;
	} | undefined;

	function registeredProviderLookup(providerId: string): {
		available: boolean;
		provider?: Provider;
	} {
		if (options.getRegisteredProvider) {
			return { available: true, provider: options.getRegisteredProvider(providerId) };
		}
		// SAFETY: older pi versions do not expose this optional lookup on ExtensionAPI;
		// the runtime guard below only calls it after checking its function shape.
		const direct = (pi as ExtensionAPI & {
			getRegisteredNativeProvider?: (id: string) => Provider | undefined;
		}).getRegisteredNativeProvider;
		if (typeof direct === "function") {
			return { available: true, provider: direct.call(pi, providerId) };
		}
		if (runtimeRegistry?.getRegisteredNativeProvider) {
			return {
				available: true,
				provider: runtimeRegistry.getRegisteredNativeProvider(providerId),
			};
		}
		return { available: false };
	}

	let instances: CompatInstance[];
	let startupAuth: Record<string, Credential> = {};
	let startupCredentials = new Map<string, OAuthCredential>();
	try {
		instances = listInstances(agentDir);
		const seen = new Set<string>();
		for (const instance of instances) {
			normalizeInstanceId(instance.id, reservedProviderIds);
			const key = instance.id.toLowerCase();
			if (seen.has(key))
				throw new Error(
					`Registry contains duplicate stored ID "${instance.id}"`,
				);
			seen.add(key);
		}
		const auth = readAuthMap(agentDir);
		startupAuth = auth;
		startupCredentials = new Map(
			instances.flatMap((instance) => {
				const credential = matchingOAuthCredential(auth, instance);
				return credential ? [[instance.id, credential] as const] : [];
			}),
		);
	} catch (error) {
		throw compatInitError(error);
	}

	async function withIdTransaction<T>(
		id: string,
		fn: () => Promise<T>,
	): Promise<T> {
		const key = id.toLowerCase();
		const previous = idTransactions.get(key);
		const run = previous ? previous.catch(() => {}).then(fn) : fn();
		const tail = run.then(
			() => undefined,
			() => undefined,
		);
		idTransactions.set(key, tail);
		try {
			return await run;
		} finally {
			if (idTransactions.get(key) === tail) idTransactions.delete(key);
		}
	}

	function registerCurrent(provider: CompatProvider): void {
		if (providers.get(provider.id) !== provider) return;
		const current = registeredProviderLookup(provider.id);
		if (current.available && current.provider && current.provider !== provider) {
			logWarn(
				`Skipped registration for ${provider.id}: the runtime registry is owned by another provider; run /reload after resolving the ID conflict.`,
			);
			return;
		}
		try {
			pi.registerProvider(provider);
			locallyRegisteredProviders.set(provider.id.toLowerCase(), provider);
		} catch (error) {
			logWarn(
				`Failed to re-register ${provider.id}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	function canRegisterProvider(provider: CompatProvider): boolean {
		const current = registeredProviderLookup(provider.id);
		if (current.available && current.provider && current.provider !== provider) {
			logWarn(
				`Skipped registration for ${provider.id}: the runtime registry is owned by another provider; run /reload after resolving the ID conflict.`,
			);
			return false;
		}
		return true;
	}

	async function retireProviderRuntime(
		providerId: string,
		provider?: CompatProvider,
	): Promise<string[]> {
		const key = providerId.toLowerCase();
		const trackedProvider =
			provider ?? locallyRegisteredProviders.get(key) ?? retiringProviders.get(key);
		const failures: string[] = [];

		// Stop advertising the provider before awaiting shutdown. A refresh completion
		// can arrive while shutdown is draining; leaving it in `providers` would let
		// registerCurrent() re-register a provider that the user is removing.
		if (trackedProvider && providers.get(trackedProvider.id) === trackedProvider) {
			providers.delete(trackedProvider.id);
			retiringProviders.set(key, trackedProvider);
		}
		if (trackedProvider) {
			try {
				await trackedProvider.shutdown();
			} catch (error) {
				failures.push(`provider shutdown: ${errorText(error)}`);
			}
		}

		const ownership = registeredProviderLookup(providerId);
		const locallyOwned =
			trackedProvider !== undefined &&
			locallyRegisteredProviders.get(key) === trackedProvider;
		if (
			ownership.available &&
			ownership.provider &&
			ownership.provider !== trackedProvider
		) {
			logWarn(
				`Skipped unregister for ${providerId}: runtime registry is owned by another provider.`,
			);
		} else if (ownership.available || locallyOwned) {
			try {
				pi.unregisterProvider(providerId);
			} catch (error) {
				failures.push(`runtime unregister: ${errorText(error)}`);
			}
		} else {
			logWarn(
				`Skipped unregister for ${providerId}: runtime ownership cannot be queried safely and this runtime did not register the provider.`,
			);
		}

		// Keep a failed runtime provider in the retry maps instead of deleting
		// persisted state around a cleanup that may still be incomplete.
		if (trackedProvider && failures.length === 0) {
			locallyRegisteredProviders.delete(key);
			retiringProviders.delete(key);
		}
		return failures;
	}

	async function retirePreviousProvider(instanceId: string): Promise<void> {
		const key = instanceId.toLowerCase();
		const previousEntry = [...providers.entries()].find(
			([id]) => id.toLowerCase() === key,
		);
		const previousProvider =
			previousEntry?.[1] ?? locallyRegisteredProviders.get(key) ?? retiringProviders.get(key);
		if (!previousProvider) return;

		const failures = await retireProviderRuntime(previousProvider.id, previousProvider);
		if (failures.length > 0) {
			throw new Error(
				`Previous runtime provider retirement failed for ${instanceId}; ` +
					`run /reload to recover. ${failures.join("; ")}`,
			);
		}
	}

	let authWatcher: FSWatcher | undefined;
	let orphanCleanup: Promise<void> | undefined;
	let orphanCleanupRequested = false;
	let orphanCleanupRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let orphanCleanupRetryCount = 0;
	let authCleanupPollTimer: ReturnType<typeof setInterval> | undefined;
	let lastAuthFingerprint: string | undefined;
	let stopped = false;

	const ORPHAN_CLEANUP_MAX_RETRIES = 3;
	const ORPHAN_CLEANUP_RETRY_DELAY_MS = 1_000;
	/**
	 * `fs.watch` has a failure mode with no error to catch: Node does not
	 * guarantee event delivery on network filesystems and some mounts, so a
	 * watcher can be established successfully and then stay silent forever. This
	 * reconciliation is the backstop for exactly that — it never decides on its
	 * own what to delete, it only adds a second trigger for the existing
	 * `requestOrphanCleanup()`.
	 */
	const AUTH_CLEANUP_POLL_INTERVAL_MS = 60_000;

	function scheduleOrphanCleanupRetry(): void {
		if (stopped) return;
		if (orphanCleanupRetryTimer) return;
		if (orphanCleanupRetryCount >= ORPHAN_CLEANUP_MAX_RETRIES) {
			logWarn(
				`auth.json stayed unreadable after ${ORPHAN_CLEANUP_MAX_RETRIES} cleanup retries; run /reload to retry logout cleanup.`,
			);
			return;
		}
		orphanCleanupRetryCount += 1;
		orphanCleanupRetryTimer = setTimeout(() => {
			orphanCleanupRetryTimer = undefined;
			requestOrphanCleanup();
		}, ORPHAN_CLEANUP_RETRY_DELAY_MS);
		orphanCleanupRetryTimer.unref();
	}

	function stopOrphanCleanupRetry(): void {
		if (orphanCleanupRetryTimer) {
			clearTimeout(orphanCleanupRetryTimer);
			orphanCleanupRetryTimer = undefined;
		}
	}

	async function pruneOrphanedInstances(): Promise<void> {
		const authRead = readAuthMapForCleanup(agentDir);
		if (authRead.status === "unreadable") {
			logWarn(
				`auth.json is temporarily unreadable; skipping compatible gateway logout cleanup this round: ${errorText(authRead.error)}`,
			);
			scheduleOrphanCleanupRetry();
			return;
		}
		if (authRead.status === "missing") {
			if (listInstances(agentDir).length > 0) {
				logWarn(
					"auth.json is missing; skipping compatible gateway logout cleanup this round so instances are not deleted on a missing file.",
				);
			}
			return;
		}
		// A positively readable file settles any pending retry budget.
		stopOrphanCleanupRetry();
		orphanCleanupRetryCount = 0;
		const auth = authRead.auth;
		for (const instance of listInstances(agentDir)) {
			if (hasAuthEntry(auth, instance.id)) continue;
			await withIdTransaction(instance.id, async () => {
				const currentAuthRead = readAuthMapForCleanup(agentDir);
				if (currentAuthRead.status !== "ok") {
					if (currentAuthRead.status === "unreadable")
						scheduleOrphanCleanupRetry();
					return;
				}
				if (hasAuthEntry(currentAuthRead.auth, instance.id)) return;
				const current = listInstances(agentDir).find(
					(stored) => stored.id.toLowerCase() === instance.id.toLowerCase(),
				);
				if (!current) return;

				const failures: string[] = [];
				try {
					await retirePreviousProvider(current.id);
				} catch (error) {
					failures.push(`provider cleanup: ${errorText(error)}`);
					logWarn(
						`Failed to purge logged-out ${current.id}: ${failures.join("; ")}; ` +
							"registry and endpoint overrides were kept so /reload can recover.",
					);
					return;
				}
				try {
					await removeInstance(agentDir, current.id);
				} catch (error) {
					failures.push(`registry cleanup: ${errorText(error)}`);
				}
				try {
					await deleteInstanceOverrides(agentDir, current.id);
				} catch (error) {
					failures.push(`endpoint override cleanup: ${errorText(error)}`);
				}
				if (failures.length > 0) {
					logWarn(
						`Failed to purge logged-out ${current.id}: ${failures.join("; ")}`,
					);
					return;
				}
				logWarn(
					`Removed logged-out compatible gateway instance "${current.id}": registry entry, runtime provider, and endpoint overrides deleted.`,
				);
			});
		}
	}

	function requestOrphanCleanup(): void {
		if (stopped) return;
		orphanCleanupRequested = true;
		if (orphanCleanup) return;
		orphanCleanup = Promise.resolve()
			.then(async () => {
				while (orphanCleanupRequested) {
					orphanCleanupRequested = false;
					await pruneOrphanedInstances();
				}
			})
			.catch((error) =>
				logWarn(
					`Failed to purge logged-out compatible gateway instances: ${errorText(error)}`,
				),
			)
			.finally(() => {
				orphanCleanup = undefined;
				if (orphanCleanupRequested) requestOrphanCleanup();
			});
	}

	/**
	 * A cheap file-state fingerprint, not a content hash: this runs every minute
	 * and auth.json holds credentials, so it must not read, parse or hash the
	 * file. Combining dev/ino/size/mtimeMs/ctimeMs covers coarse timestamp
	 * granularity, a same-size rewrite in place, and the atomic replace pi
	 * normally does (which changes inode and ctime).
	 *
	 * ENOENT and other stat errors get stable sentinels so a file that stays
	 * missing or stays unreadable does not re-trigger cleanup every minute. The
	 * fingerprint never contains the path.
	 */
	function readAuthFingerprint(): string {
		try {
			const stat = statSync(join(agentDir, "auth.json"));
			return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return "missing";
			return `error:${code ?? "UNKNOWN"}`;
		}
	}

	/** Idempotent: re-baselines on every session_start but never stacks timers. */
	function startAuthCleanupPoll(): void {
		if (stopped) return;
		lastAuthFingerprint = readAuthFingerprint();
		if (authCleanupPollTimer) return;
		authCleanupPollTimer = setInterval(() => {
			if (stopped) return;
			const fingerprint = readAuthFingerprint();
			// Unchanged state is silent: no cleanup, no log. The gate exists only
			// here — the watcher stays unconditional (see startAuthWatcher).
			if (fingerprint === lastAuthFingerprint) return;
			lastAuthFingerprint = fingerprint;
			requestOrphanCleanup();
		}, AUTH_CLEANUP_POLL_INTERVAL_MS);
		authCleanupPollTimer.unref();
	}

	function stopAuthCleanupPoll(): void {
		if (authCleanupPollTimer) {
			clearInterval(authCleanupPollTimer);
			authCleanupPollTimer = undefined;
		}
	}

	function startAuthWatcher(): void {
		if (authWatcher) return;
		let watcherForThisStart: FSWatcher | undefined;
		try {
			watcherForThisStart = watchImpl(
				agentDir,
				{ persistent: false },
				(_event, filename) => {
					// A callback already queued when an older watcher was closed must not
					// act on a later session's watcher generation.
					if (stopped || !watcherForThisStart || authWatcher !== watcherForThisStart)
						return;
					if (filename && filename.toString() !== "auth.json") return;
					// Deliberately NOT fingerprint-gated. Today every auth.json event
					// triggers cleanup, and a metadata-invisible write (coarse mtime,
					// same size, same inode) would be dropped by both the poll and a
					// gated watcher — this reconciliation is here to ADD a backstop,
					// not to weaken the primary path. Duplicate work is already
					// collapsed by requestOrphanCleanup's in-flight merge.
					lastAuthFingerprint = readAuthFingerprint();
					requestOrphanCleanup();
				},
			);
			authWatcher = watcherForThisStart;
			watcherForThisStart.on("error", (error) => {
				const failed = watcherForThisStart;
				if (!failed || authWatcher !== failed) return;
				authWatcher = undefined;
				try {
					failed.close();
				} catch {
					// Already torn down by the same failure; nothing to release.
				}
				logWarn(`auth.json watcher stopped: ${errorText(error)}`);
			});
		} catch (error) {
			if (watcherForThisStart && authWatcher === watcherForThisStart) {
				authWatcher = undefined;
				try {
					watcherForThisStart.close();
				} catch {
					// Setup already failed; preserve the original error below.
				}
			}
			logWarn(
				`Could not watch auth.json for logout cleanup: ${errorText(error)}`,
			);
		}
	}

	function stopAuthWatcher(): void {
		const watcher = authWatcher;
		authWatcher = undefined;
		watcher?.close();
	}

	function rollbackStartupInstances(
		registered: readonly CompatProvider[],
	): void {
		for (const provider of [...registered].reverse()) {
			if (providers.get(provider.id) === provider) {
				providers.delete(provider.id);
			}
			const ownership = registeredProviderLookup(provider.id);
			const locallyOwned =
				locallyRegisteredProviders.get(provider.id.toLowerCase()) === provider;
			if (
				(ownership.available && ownership.provider === provider) ||
				(!ownership.available && locallyOwned)
			) {
				try {
					pi.unregisterProvider(provider.id);
					locallyRegisteredProviders.delete(provider.id.toLowerCase());
				} catch (error) {
					logWarn(
						`Failed to unregister ${provider.id} during startup rollback: ${errorText(error)}`,
					);
				}
			} else if (!ownership.available) {
				logWarn(
					`Skipped startup rollback unregister for ${provider.id}: runtime ownership cannot be queried safely and this runtime did not register the provider.`,
				);
			}
			void provider.shutdown().catch((error) => {
				logWarn(
					`Failed to shut down ${provider.id} during startup rollback: ${errorText(error)}`,
				);
			});
		}
	}

	function makeProvider(
		instance: CompatInstance,
		initialCatalog?: CompatProviderOptions["initialCatalog"],
	): CompatProvider {
		let provider!: CompatProvider;
		provider = createProvider({
			agentDir,
			instance,
			initialCatalog,
			fetchImpl: options.fetchImpl,
			now: options.now,
			modelAudit: options.modelAudit,
			onModelsChanged: (changed) => {
				if (changed === provider) registerCurrent(provider);
			},
		});
		return provider;
	}

	async function persistValidated({
		instance,
		credential,
		initialCatalog,
	}: CompatBootstrapResult): Promise<void> {
		await withIdTransaction(instance.id, async () => {
			if (
				listInstances(agentDir).some(
					(stored) => stored.id.toLowerCase() === instance.id.toLowerCase(),
				)
			) {
				throw new Error(
					`Instance ID "${instance.id}" already exists in the compatibility registry; ` +
						"if it was just logged out, wait for the cleanup to finish or run /reload.",
				);
			}
			await assertAuthEntryAbsent(agentDir, instance.id);
			const runtimeOwner = registeredProviderLookup(instance.id);
			if (runtimeOwner.available && runtimeOwner.provider) {
				throw new Error(
					`Provider ID "${instance.id}" is already owned by another runtime provider; choose a different ID or run /reload after resolving the conflict.`,
				);
			}
			await writeProviderOAuthCredential(agentDir, instance.id, credential);
			try {
				await addInstance(agentDir, instance);
			} catch (error) {
				try {
					await deleteProviderAuthEntryIfEqual(
						agentDir,
						instance.id,
						credential,
					);
				} catch (compensationError) {
					throw new Error(
						`Registry write failed and exact auth compensation also failed: ${compensationError instanceof Error ? compensationError.message : String(compensationError)}`,
						{ cause: error },
					);
				}
				throw error;
			}

			const provider = makeProvider(instance, initialCatalog);
			providers.set(instance.id, provider);
			provider.beginSession("login");
			try {
				if (!canRegisterProvider(provider)) {
					throw new Error(`Provider ID "${instance.id}" is owned by another runtime provider`);
				}
				pi.registerProvider(provider);
				locallyRegisteredProviders.set(provider.id.toLowerCase(), provider);
			} catch (error) {
				if (providers.get(instance.id) === provider)
					providers.delete(instance.id);
				await provider.shutdown();
				throw new Error(
					`Instance ${instance.id} was persisted, but runtime registration failed; run /reload to recover. ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			}
			provider.startInitialPricingSync();
			announceInstanceAdded(instance);
		});
	}

	/**
	 * The login flow's own `interaction.notify` renders into pi's login dialog,
	 * which is torn down as soon as `login()` resolves — so the instance id (the
	 * one thing the `default` scheme derives rather than asks for, and the handle
	 * every later `/login <id>` and `/balance <id>` needs) would flash for at most
	 * one frame. Post it as a session message too, which survives the dialog.
	 *
	 * Never let this sink the login: the instance is already persisted and
	 * registered by the time it runs, and some run modes have no session to post
	 * into.
	 */
	function announceInstanceAdded(instance: CompatInstance): void {
		try {
			pi.sendMessage(
				{
					customType: "llmgates-login",
					content: compatInstanceAddedMessage(instance),
					display: true,
				},
				{ triggerTurn: false },
			);
		} catch (error) {
			logWarn(
				`Added ${instance.id}, but the confirmation message could not be posted: ${errorText(error)}`,
			);
		}
	}

	const bootstrapProvider = createCompatBootstrapProvider({
		reservedProviderIds,
		resolveExistingInstanceIds: () =>
			listInstances(agentDir).map((instance) => instance.id),
		fetchImpl: options.fetchImpl,
		now: options.now,
		onValidated: persistValidated,
	});
	pi.registerProvider(bootstrapProvider);

	pi.registerCommand("llmgates", {
		description: "List, remove, or get help for compatible gateway instances",
		handler: async (args, ctx) => {
			let command: CompatCommand;
			try {
				command = parseCompatCommand(args);
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
				return;
			}

			if (command.action === "help") {
				ctx.ui.notify(COMPAT_COMMAND_HELP, "info");
				return;
			}
			if (command.action === "list") {
				try {
					ctx.ui.notify(
						formatCompatInstanceList(listInstances(agentDir)),
						"info",
					);
				} catch (error) {
					ctx.ui.notify(
						`Failed to read compatible gateway registry: ${errorText(error)}`,
						"error",
					);
				}
				return;
			}

			await withIdTransaction(command.id, async () => {
				let instance: CompatInstance | undefined;
				try {
					instance = listInstances(agentDir).find(
						(stored) => stored.id.toLowerCase() === command.id.toLowerCase(),
					);
				} catch (error) {
					ctx.ui.notify(
						`Failed to read compatible gateway registry: ${errorText(error)}`,
						"error",
					);
					return;
				}
				if (!instance) {
					ctx.ui.notify(
						`Compatible gateway instance "${command.id}" was not found or was already removed.`,
						"info",
					);
					return;
				}

				const provider = providers.get(instance.id);
				const failures = await retireProviderRuntime(instance.id, provider);
				if (failures.length > 0) {
					ctx.ui.notify(
						`Compatible gateway instance "${instance.id}" removal was partial: ${failures.join("; ")}; ` +
							"registry and credentials were kept so the cleanup can be retried.",
						"warning",
					);
					return;
				}
				try {
					await removeInstance(agentDir, instance.id);
				} catch (error) {
					failures.push(`registry cleanup: ${errorText(error)}`);
				}
				try {
					await deleteProviderAuthEntry(agentDir, instance.id);
				} catch (error) {
					failures.push(`auth cleanup: ${errorText(error)}`);
				}
				try {
					// Leaving this behind means a later instance recreated with the same id
					// silently inherits the removed one's endpoints.
					await deleteInstanceOverrides(agentDir, instance.id);
				} catch (error) {
					failures.push(`endpoint override cleanup: ${errorText(error)}`);
				}

				if (failures.length > 0) {
					ctx.ui.notify(
						`Compatible gateway instance "${instance.id}" removal was partial: ${failures.join("; ")}`,
						"warning",
					);
					return;
				}
				ctx.ui.notify(
					`Removed compatible gateway instance "${instance.id}".`,
					"info",
				);
			});
		},
	});

	pi.on("session_start", (event, ctx) => {
		runtimeRegistry = ctx?.modelRegistry;
		stopped = false;
		startAuthWatcher();
		startAuthCleanupPoll();
		requestOrphanCleanup();
		const reason =
			typeof (event as { reason?: unknown })?.reason === "string"
				? (event as { reason: string }).reason
				: "start";
		for (const provider of providers.values()) {
			provider.beginSession(reason);
			void provider
				.startBackgroundRefresh()
				.then(() => registerCurrent(provider))
				.catch(() => {});
		}
	});

	pi.on("session_shutdown", async () => {
		stopped = true;
		stopAuthWatcher();
		stopAuthCleanupPoll();
		stopOrphanCleanupRetry();
		const providersToShutdown = new Set([
			...[...providers.values()],
			...[...retiringProviders.values()],
		]);
		await Promise.allSettled([
			...[...providersToShutdown].map((provider) => provider.shutdown()),
			...(orphanCleanup ? [orphanCleanup] : []),
		]);
	});

	const startupRegistered: CompatProvider[] = [];
	for (const instance of instances) {
		if (!startupCredentials.has(instance.id)) {
			if (hasAuthEntry(startupAuth, instance.id)) {
				logWarn(
					`Skipping ${instance.id}: registry metadata has no matching OAuth auth entry; ` +
						`repair auth.json or remove it with /llmgates remove ${instance.id}.`,
				);
			}
			continue;
		}
		const provider = makeProvider(instance);
		providers.set(instance.id, provider);
		if (!canRegisterProvider(provider)) {
			providers.delete(instance.id);
			void provider.shutdown().catch(() => {});
			continue;
		}
		try {
			pi.registerProvider(provider);
			locallyRegisteredProviders.set(provider.id.toLowerCase(), provider);
			startupRegistered.push(provider);
		} catch (error) {
			providers.delete(instance.id);
			rollbackStartupInstances(startupRegistered);
			throw compatInitError(error);
		}
	}

	async function refreshEndpointForeground(
		instanceId: string,
	): Promise<EndpointRefreshResult> {
		const provider = providers.get(instanceId);
		if (!provider) return { status: "not-ready" };
		const result = await provider.refreshEndpointForeground();
		if (result.status === "ok") registerCurrent(provider);
		return result;
	}

	function findProvider(providerId: string): CompatProvider | undefined {
		const exact = providers.get(providerId);
		if (exact) return exact;
		const lowered = providerId.toLowerCase();
		return [...providers.entries()].find(([id]) => id.toLowerCase() === lowered)?.[1];
	}

	function requiresHydration(providerId: string): boolean {
		return findProvider(providerId) !== undefined;
	}

	async function waitForHydration(providerId: string): Promise<CompatHydrationResult> {
		const provider = findProvider(providerId);
		if (!provider) return { status: "unavailable", reason: "provider-not-registered" };
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<CompatHydrationResult>((resolve) => {
			timer = setTimeout(
				() => resolve({ status: "timeout", reason: `hydration exceeded ${HYDRATION_TIMEOUT_MS}ms` }),
				HYDRATION_TIMEOUT_MS,
			);
			timer.unref?.();
		});
		try {
			return await Promise.race([provider.hydrationReady(), timeout]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	return {
		providers,
		bootstrapProvider,
		requiresHydration,
		waitForHydration,
		refreshEndpointForeground,
	};
}
