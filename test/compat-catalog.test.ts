import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import {
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	MAX_CATALOG_MODELS,
	MAX_MODEL_ID_BYTES,
	MAX_MODEL_NAME_BYTES,
	UNIVERSAL_THINKING_LEVEL_MAP,
} from "../extensions/catalog.js";
import {
	applyPricingCacheToResolver,
	clearPricingCacheMemory,
} from "../extensions/model-pricing-cache.js";
import {
	applyGatewayModelCompat,
	compatModelsUrl,
	deepseekOpenAICompat,
	isDeepSeekCompatModel,
	isMoonshotKimiCompatModel,
	isMoonshotKimiK3Model,
	isZaiGlmCompatModel,
	mapCompatModelsPayload,
	moonshotKimiOpenAICompat,
	resolveCompatContextWindow,
	zaiGlmOpenAICompat,
} from "../extensions/compat/catalog.js";

const OPTIONS = {
	providerId: "work-newapi",
	inferenceBaseUrl: "https://gateway.example/v1",
};

const BARE_RATES = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 };
const VENDOR_RATES = { input: 10, output: 20, cacheRead: 1, cacheWrite: 10 };

afterEach(() => {
	clearPricingCacheMemory();
});

describe("compatModelsUrl", () => {
	it("uses only the normalized inference base and /models", () => {
		expect(compatModelsUrl("  https://gateway.example/v1///  ")).toBe(
			"https://gateway.example/v1/models",
		);
		expect(compatModelsUrl("https://gateway.example/v1")).not.toContain("client_version");
	});
});

describe("resolveCompatContextWindow", () => {
	it("prefers a positive explicit context over LiteLLM memory", () => {
		applyPricingCacheToResolver({
			updatedAt: 1,
			rates: {},
			contextWindows: { "context-model": 222_222 },
		});

		expect(resolveCompatContextWindow("context-model", 111_111)).toBe(111_111);
	});

	it("falls back to bare-model LiteLLM memory, then the default", () => {
		applyPricingCacheToResolver({
			updatedAt: 1,
			rates: {},
			contextWindows: { "context-model": 222_222 },
		});

		expect(resolveCompatContextWindow("context-model")).toBe(222_222);
		expect(resolveCompatContextWindow("missing-model", 0)).toBe(DEFAULT_CONTEXT_WINDOW);
	});
});

describe("mapCompatModelsPayload", () => {
	it("stamps adaptive-thinking compat on models routed to messages", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "claude-opus-4-8" },
				{ id: "claude-opus-5" },
				{ id: "claude-sonnet-4-6" },
				{ id: "claude-sonnet-4-5-20250929" },
				{ id: "claude-3-7-sonnet-20250219" },
			],
			{ ...OPTIONS, endpointOverride: () => "messages" },
		);

		expect(models.map(({ id, api, compat }) => ({ id, api, compat }))).toEqual([
			{ id: "claude-opus-4-8", api: "anthropic-messages", compat: { forceAdaptiveThinking: true, supportsTemperature: false } },
			{ id: "claude-opus-5", api: "anthropic-messages", compat: { forceAdaptiveThinking: true, supportsTemperature: false } },
			{ id: "claude-sonnet-4-6", api: "anthropic-messages", compat: { forceAdaptiveThinking: true } },
			{ id: "claude-sonnet-4-5-20250929", api: "anthropic-messages", compat: undefined },
			{ id: "claude-3-7-sonnet-20250219", api: "anthropic-messages", compat: undefined },
		]);
	});

	it("leaves chat_completions routing without anthropic compat", () => {
		const { models } = mapCompatModelsPayload([{ id: "claude-opus-4-8" }], OPTIONS);
		expect(models[0]?.api).toBe("openai-completions");
		expect(models[0]?.compat).toBeUndefined();
	});

	it("routes by the endpoint the gateway declares for the model", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "kiro/claude-opus-5", web_chat_endpoint: "messages" },
				{ id: "gpt-image-mini", web_chat_endpoint: "responses" },
				{ id: "glm-5.3", web_chat_endpoint: "chat_completions" },
				{ id: "declared-by-inference", inference_endpoint: "messages" },
				// inference_endpoint is the more specific field: it wins outright.
				{ id: "both-declared", inference_endpoint: "responses", web_chat_endpoint: "messages" },
			],
			OPTIONS,
		);

		expect(models.map(({ id, api, baseUrl }) => ({ id, api, baseUrl }))).toEqual([
			{ id: "kiro/claude-opus-5", api: "anthropic-messages", baseUrl: "https://gateway.example" },
			{ id: "gpt-image-mini", api: "openai-responses", baseUrl: OPTIONS.inferenceBaseUrl },
			{ id: "glm-5.3", api: "openai-completions", baseUrl: OPTIONS.inferenceBaseUrl },
			{ id: "declared-by-inference", api: "anthropic-messages", baseUrl: "https://gateway.example" },
			{ id: "both-declared", api: "openai-responses", baseUrl: OPTIONS.inferenceBaseUrl },
		]);
		// Claude routed to messages by the gateway's own declaration still gets the
		// adaptive-thinking metadata that only applies on that transport.
		expect(models[0]?.compat).toEqual({ forceAdaptiveThinking: true, supportsTemperature: false });
	});

	it("keeps chat_completions when the declared endpoint is missing or unroutable", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "no-declaration" },
				// An unknown string must not reach toPiApiType, whose default branch
				// would silently route it to openai-responses.
				{ id: "unknown-endpoint", web_chat_endpoint: "web_ui" },
				{ id: "blank-endpoint", inference_endpoint: "   " },
				{ id: "non-string-endpoint", web_chat_endpoint: 7 as unknown as string },
			],
			OPTIONS,
		);

		expect(models.every((model) => model.api === "openai-completions")).toBe(true);
		expect(models.map((model) => model.id)).toEqual([
			"no-declaration",
			"unknown-endpoint",
			"blank-endpoint",
			"non-string-endpoint",
		]);
	});

	it("lets a per-model override beat the gateway declaration", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "gpt-5.6-sol", web_chat_endpoint: "chat_completions" },
				{ id: "kiro/claude-opus-5", web_chat_endpoint: "messages" },
			],
			{
				...OPTIONS,
				endpointOverride: (id) => (id === "gpt-5.6-sol" ? "responses" : undefined),
			},
		);

		expect(models.map(({ id, api }) => ({ id, api }))).toEqual([
			{ id: "gpt-5.6-sol", api: "openai-responses" },
			{ id: "kiro/claude-opus-5", api: "anthropic-messages" },
		]);
	});

	it("drops image and video generation models the agent cannot drive", () => {
		const { models, catalogRefs } = mapCompatModelsPayload(
			[
				{ id: "gpt-image-2", capability_tags: ["image_generation", "image_edit"] },
				{ id: "grok-imagine-video-1.5", capability_tags: ["video_generation", "video_t2v"] },
				{ id: "glm-5.3", capability_tags: ["chat"] },
				{ id: "untagged" },
			],
			OPTIONS,
		);

		expect(models.map((model) => model.id)).toEqual(["glm-5.3", "untagged"]);
		expect(catalogRefs.map((ref) => ref.id)).toEqual(["glm-5.3", "untagged"]);
	});

	it.each([
		["array", [{ id: "array-model" }]],
		["data", { data: [{ id: "data-model" }] }],
		["models", { models: [{ id: "models-model" }] }],
	])("accepts the %s catalog shape", (_shape, payload) => {
		const { models } = mapCompatModelsPayload(payload, OPTIONS);

		expect(models).toHaveLength(1);
		expect(models[0]?.provider).toBe(OPTIONS.providerId);
		expect(models[0]?.baseUrl).toBe(OPTIONS.inferenceBaseUrl);
	});

	it("keeps literal IDs, skips blank IDs, and deduplicates exact IDs", () => {
		const { models, catalogRefs } = mapCompatModelsPayload(
			[
				{ id: "Claude-Custom", provider_id: "anthropic" },
				{ id: "Claude-Custom", provider_id: "anthropic" },
				{ id: "claude-custom", provider_id: "anthropic" },
				{ id: "   ", slug: "must-not-be-used" },
				{ slug: "also-must-not-be-used" },
			],
			OPTIONS,
		);

		expect(models.map(({ id, name }) => ({ id, name }))).toEqual([
			{ id: "Claude-Custom", name: "Claude-Custom" },
			{ id: "claude-custom", name: "claude-custom" },
		]);
		expect(models.every((model) => model.api === "openai-completions")).toBe(true);
		expect(catalogRefs).toEqual([
			{ id: "Claude-Custom", providerId: "anthropic" },
			{ id: "claude-custom", providerId: "anthropic" },
		]);
	});

	it("prefers display_name then name over bare id", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "m1", display_name: " Fancy M1 ", name: "ignored" },
				{ id: "m2", name: " Named M2 " },
				{ id: "m3" },
			],
			OPTIONS,
		);
		expect(models.map(({ id, name }) => ({ id, name }))).toEqual([
			{ id: "m1", name: "Fancy M1" },
			{ id: "m2", name: "Named M2" },
			{ id: "m3", name: "m3" },
		]);
	});

	it("strips control characters from gateway ids and display names", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "ok\nline", display_name: "Name\u001b[31mRed" },
				{ id: "\u0007", display_name: "bell-only" },
			],
			OPTIONS,
		);
		expect(models.map(({ id, name }) => ({ id, name }))).toEqual([
			{ id: "okline", name: "Name[31mRed" },
		]);
		expect(models.every((model) => !/[\p{Control}]/u.test(model.id + model.name))).toBe(true);
	});

	it("uses only true known upstream vendors in catalog refs and never the instance ID", () => {
		const { catalogRefs } = mapCompatModelsPayload(
			[
				{ id: "known-vendor", provider_id: "OpenAI" },
				{ id: "unknown-vendor", provider_id: "some-reseller" },
				{ id: "no-vendor" },
			],
			OPTIONS,
		);

		expect(catalogRefs).toEqual([
			{ id: "known-vendor", providerId: "openai" },
			{ id: "unknown-vendor" },
			{ id: "no-vendor" },
		]);
		expect(catalogRefs.some((ref) => ref.providerId === OPTIONS.providerId)).toBe(false);
	});

	it("ignores non-string provider IDs without failing catalog mapping", () => {
		const { models, catalogRefs } = mapCompatModelsPayload(
			[
				{ id: "numeric-provider", provider_id: 123 },
				{ id: "object-provider", provider_id: { id: "openai" } },
			],
			OPTIONS,
		);

		expect(models.map((model) => model.id)).toEqual(["numeric-provider", "object-provider"]);
		expect(catalogRefs).toEqual([
			{ id: "numeric-provider" },
			{ id: "object-provider" },
		]);
	});

	it("resolves catalog context fields before memory and never treats max_tokens as context", () => {
		applyPricingCacheToResolver({
			updatedAt: 1,
			rates: {},
			contextWindows: {
				"explicit-context": 222_222,
				"max-len-context": 333_333,
				"memory-context": 444_444,
			},
		});

		const { models } = mapCompatModelsPayload(
			[
				{ id: "explicit-context", context_window: 111_111, max_model_len: 999_999 },
				{ id: "max-len-context", max_model_len: 123_456 },
				{ id: "memory-context" },
				{ id: "max-tokens-is-output", max_tokens: 7_777 },
			],
			OPTIONS,
		);

		expect(models.map((model) => model.contextWindow)).toEqual([
			111_111,
			123_456,
			444_444,
			DEFAULT_CONTEXT_WINDOW,
		]);
		expect(models[3]?.maxTokens).toBe(7_777);
	});

	it("uses max_output_tokens, then max_tokens, then the output default", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "explicit-output", max_output_tokens: 8_888, max_tokens: 7_777 },
				{ id: "catalog-output", max_tokens: 6_666 },
				{ id: "default-output" },
			],
			OPTIONS,
		);

		expect(models.map((model) => model.maxTokens)).toEqual([
			8_888,
			6_666,
			DEFAULT_MAX_TOKENS,
		]);
	});

	it("resolves cost by bare model ID even when a real vendor is known", () => {
		applyPricingCacheToResolver({
			updatedAt: 1,
			rates: {
				"shared-model": BARE_RATES,
				"anthropic/shared-model": VENDOR_RATES,
			},
		});

		const { models } = mapCompatModelsPayload(
			[{ id: "shared-model", provider_id: "anthropic" }],
			OPTIONS,
		);

		expect(models[0]?.cost).toEqual(BARE_RATES);
	});

	it("reuses the catalog reasoning and modality heuristics", () => {
		const { models } = mapCompatModelsPayload(
			[
				{
					id: "vision-no-reasoning",
					capability_tags: ["chat", "vision"],
					supported_reasoning_levels: [{ effort: "none" }],
				},
			],
			OPTIONS,
		);

		expect(models[0]).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			thinkingLevelMap: UNIVERSAL_THINKING_LEVEL_MAP,
		});
	});

	it("uses exact OpenAI metadata with the fixed completions API", () => {
		const { models } = mapCompatModelsPayload(
			[{ id: "gpt-5.6-sol", provider_id: "openai" }],
			OPTIONS,
		);

		expect(models[0]?.api).toBe("openai-completions");
		expect(models[0]?.thinkingLevelMap).toEqual(UNIVERSAL_THINKING_LEVEL_MAP);
	});

	it("does not carry Anthropic adaptive compat through 2API", () => {
		const { models } = mapCompatModelsPayload(
			[
				{
					id: "claude-opus-4-7",
					provider_id: "anthropic",
					supported_reasoning_levels: [{ effort: "xhigh" }, { effort: "max" }],
				},
			],
			OPTIONS,
		);

		expect(models[0]?.api).toBe("openai-completions");
		expect(models[0]?.compat).toBeUndefined();
		expect(models[0]?.thinkingLevelMap).toEqual(UNIVERSAL_THINKING_LEVEL_MAP);
	});

	it("uses universal map for CPA Claude models without gateway-reported levels", () => {
		const { models } = mapCompatModelsPayload(
			[{ id: "claude-opus-4-7", provider_id: "anthropic" }],
			{ providerId: "local-cpa", inferenceBaseUrl: "http://127.0.0.1:8317/v1" },
		);

		expect(models[0]?.api).toBe("openai-completions");
		expect(models[0]?.compat).toBeUndefined();
		expect(models[0]?.thinkingLevelMap).toEqual(UNIVERSAL_THINKING_LEVEL_MAP);
	});

	it("uses universal map for K3 while injecting transport compat", () => {
		const { models } = mapCompatModelsPayload(
			[
				{
					id: "k3",
					supported_reasoning_levels: [{ effort: "xhigh" }, { effort: "max" }],
				},
			],
			OPTIONS,
		);

		expect(models[0]?.compat).toEqual(moonshotKimiOpenAICompat("k3"));
		expect(models[0]?.thinkingLevelMap).toEqual(UNIVERSAL_THINKING_LEVEL_MAP);
	});

	it("injects Moonshot/Kimi openai-completions compat for CPA and Sub2API gateways", () => {
		const sub2Options = {
			providerId: "work-sub2api",
			inferenceBaseUrl: "https://sub2.example/v1",
		};
		const { models } = mapCompatModelsPayload(
			[
				{ id: "kimi-k2.7-code-highspeed" },
				{ id: "k3" },
				{ id: "moonshot/kimi-k2.5", provider_id: "some-reseller" },
				{ id: "gpt-4o", provider_id: "openai" },
			],
			sub2Options,
		);

		expect(models[0]?.compat).toEqual(moonshotKimiOpenAICompat("kimi-k2.7-code-highspeed"));
		expect(models[1]?.compat).toEqual(moonshotKimiOpenAICompat("k3"));
		expect(models[1]?.thinkingLevelMap).toEqual(UNIVERSAL_THINKING_LEVEL_MAP);
		expect(models[2]?.compat).toEqual(moonshotKimiOpenAICompat("moonshot/kimi-k2.5"));
		expect(models[3]?.compat).toBeUndefined();
	});

	it("injects DeepSeek OpenAI compat for gateway-routed models", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "deepseek-chat", provider_id: "deepseek" },
				{ id: "deepseek-reasoner" },
				{ id: "custom-alias", provider_id: "deepseek-ai" },
				{ id: "gpt-4o", provider_id: "openai" },
			],
			OPTIONS,
		);

		expect(models[0]?.compat).toEqual(deepseekOpenAICompat());
		expect(models[1]?.compat).toEqual(deepseekOpenAICompat());
		expect(models[2]?.compat).toEqual(deepseekOpenAICompat());
		expect((models[2] as { gatewayVendor?: string }).gatewayVendor).toBe("deepseek-ai");
		expect(models[3]?.compat).toBeUndefined();
	});

	it("matches pi-ai's native DeepSeek transport metadata", () => {
		expect(deepseekOpenAICompat()).toEqual({
			supportsStore: false,
			supportsDeveloperRole: false,
			requiresReasoningContentOnAssistantMessages: true,
			thinkingFormat: "deepseek",
		});
	});

	it("detects DeepSeek models by vendor or id prefix", () => {
		expect(isDeepSeekCompatModel("custom-alias", "deepseek")).toBe(true);
		expect(isDeepSeekCompatModel("custom-alias", "deepseek-ai")).toBe(true);
		expect(isDeepSeekCompatModel("deepseek-chat")).toBe(true);
		expect(isDeepSeekCompatModel("vendor/deepseek-reasoner")).toBe(true);
		expect(isDeepSeekCompatModel("gpt-4o", "openai")).toBe(false);
	});

	it("patches cached DeepSeek models with the non-developer role compat", () => {
		const cached = { id: "deepseek-chat", api: "openai-completions" } as unknown as Model<Api>;
		applyGatewayModelCompat(cached);
		expect(cached.compat).toEqual(deepseekOpenAICompat());
	});

	it("reapplies vendor compat to a cached alias without a fresh vendor argument", () => {
		const { models } = mapCompatModelsPayload(
			[{ id: "custom-alias", provider_id: "deepseek-ai" }],
			OPTIONS,
		);
		const cached = { ...models[0], compat: undefined } as Model<Api>;

		applyGatewayModelCompat(cached);

		expect(cached.compat).toEqual(deepseekOpenAICompat());
	});

	it("injects Z.ai/GLM request compat without changing unrelated models", () => {
		const { models } = mapCompatModelsPayload(
			[
				{ id: "glm-5.3-flash" },
				{ id: "glm-4.6", provider_id: "zai" },
				{ id: "custom-alias", provider_id: "zai-coding-cn" },
				{ id: "gpt-4o", provider_id: "openai" },
			],
			OPTIONS,
		);

		expect(models[0]?.compat).toEqual(zaiGlmOpenAICompat());
		expect(models[1]?.compat).toEqual(zaiGlmOpenAICompat());
		expect(models[2]?.compat).toEqual(zaiGlmOpenAICompat());
		expect((models[2] as { gatewayVendor?: string }).gatewayVendor).toBe("zai-coding-cn");
		expect(models[3]?.compat).toBeUndefined();
	});

	it("shares native Z.ai role/thinking flags without cloning model-specific options", () => {
		const nativeCompat = getBuiltinModel("zai", "glm-4.7").compat;
		const gatewayCompat = zaiGlmOpenAICompat();

		expect(gatewayCompat).toMatchObject({
			supportsStore: nativeCompat?.supportsStore,
			thinkingFormat: nativeCompat?.thinkingFormat,
		});
		// pi-ai >=1.6 drops this from native GLM metadata, but a gateway URL never
		// triggers its Z.ai URL detection, so the gateway keeps the system role explicit.
		expect(gatewayCompat.supportsDeveloperRole).toBe(false);
		expect(gatewayCompat.maxTokensField).toBe("max_tokens");
		// Effort support stays endpoint-detected; native tool_stream is not opted in.
		expect(gatewayCompat).not.toHaveProperty("supportsReasoningEffort");
		expect(gatewayCompat).not.toHaveProperty("zaiToolStream");
	});

	it("detects Z.ai/GLM models by normalized vendor or id prefix", () => {
		for (const vendor of ["zai", "zai-coding-cn", "z-ai", "zhipu", "zhipuai", "bigmodel", "glm"]) {
			expect(isZaiGlmCompatModel("custom-alias", ` ${vendor.toUpperCase()} `)).toBe(true);
		}
		expect(isZaiGlmCompatModel("glm")).toBe(true);
		expect(isZaiGlmCompatModel("glm-5.3-flash")).toBe(true);
		expect(isZaiGlmCompatModel(" vendor/GLM-4.6 ")).toBe(true);
		expect(isZaiGlmCompatModel("chatglm3-6b")).toBe(true);
		expect(isZaiGlmCompatModel("gpt-4o", "openai")).toBe(false);
		expect(isZaiGlmCompatModel("deepseek-chat", "deepseek")).toBe(false);
	});

	it("patches cached GLM models with the non-developer role compat", () => {
		const cached = { id: "glm-5.3-flash", api: "openai-completions" } as unknown as Model<Api>;
		applyGatewayModelCompat(cached);

		expect(cached.compat).toEqual(zaiGlmOpenAICompat());
	});

	it("persists the GLM vendor hint and reapplies compat after JSON cache serialization", () => {
		const { models } = mapCompatModelsPayload(
			[{ id: "custom-glm", provider_id: " ZHIPUAI " }],
			OPTIONS,
		);
		const cached = JSON.parse(JSON.stringify(models[0])) as Model<Api>;
		delete cached.compat;

		applyGatewayModelCompat(cached);

		expect((cached as { gatewayVendor?: string }).gatewayVendor).toBe("zhipuai");
		expect(cached.compat).toEqual(zaiGlmOpenAICompat());
		expect(cached.thinkingLevelMap).toEqual(UNIVERSAL_THINKING_LEVEL_MAP);
	});

	it.each([
		["deepseek", "deepseek"],
		["deepseek-ai", "deepseek"],
		["moonshotai", "kimi"],
		["moonshotai-cn", "kimi"],
		["moonshot", "kimi"],
		["kimi-coding", "kimi"],
		["kimi-coding-cn", "kimi"],
		["zai", "glm"],
		["zai-coding-cn", "glm"],
		["z-ai", "glm"],
		["zhipu", "glm"],
		["zhipuai", "glm"],
		["bigmodel", "glm"],
		["glm", "glm"],
	] as const)("gives known vendor %s priority over fresh and cached alias names", (vendor, family) => {
		for (const id of ["glm-alias", "deepseek-alias", "kimi-alias", "k3", "vendor/chatglm-alias"]) {
			const expectedCompat = {
				deepseek: deepseekOpenAICompat(),
				kimi: moonshotKimiOpenAICompat(id),
				glm: zaiGlmOpenAICompat(),
			}[family];
			const { models } = mapCompatModelsPayload(
				[{ id, provider_id: ` ${vendor.toUpperCase()} ` }],
				OPTIONS,
			);
			expect(models[0]?.compat).toEqual(expectedCompat);

			const cached = JSON.parse(JSON.stringify(models[0])) as Model<Api>;
			delete cached.compat;
			applyGatewayModelCompat(cached);
			expect(cached.compat).toEqual(expectedCompat);
		}
	});

	it.each([
		["some-reseller", "glm-alias", "glm"],
		["openai", "deepseek-alias", "deepseek"],
		["some-reseller", "kimi-alias", "kimi"],
		[undefined, "vendor/chatglm3-6b", "glm"],
	] as const)("falls back to id detection for unrecognized vendor %s and id %s", (vendor, id, family) => {
		const expectedCompat = {
			deepseek: deepseekOpenAICompat(),
			kimi: moonshotKimiOpenAICompat(id),
			glm: zaiGlmOpenAICompat(),
		}[family];
		const { models } = mapCompatModelsPayload([{ id, provider_id: vendor }], OPTIONS);
		expect(models[0]?.compat).toEqual(expectedCompat);
	});

	it("prefers an explicit known vendor to both the model id and cached vendor hint", () => {
		const cached = {
			id: "glm-alias",
			api: "openai-completions",
			gatewayVendor: "zai",
		} as unknown as Model<Api>;

		applyGatewayModelCompat(cached, " MOONSHOTAI ");

		expect(cached.compat).toEqual(moonshotKimiOpenAICompat(cached.id));
	});

	it.each(["openai-completions", "openai-responses"] as const)(
		"keeps the GLM system-role patch without changing api %s",
		(api) => {
			const cached = { id: "glm-4.7", api } as unknown as Model<Api>;
			applyGatewayModelCompat(cached);

			expect(cached.api).toBe(api);
			expect(cached.compat).toMatchObject({ supportsDeveloperRole: false });
		},
	);

	it("does not stamp OpenAI-shaped compat on a GLM model routed to messages", () => {
		const { models } = mapCompatModelsPayload(
			[{ id: "glm-4.7", provider_id: "zhipuai", inference_endpoint: "messages" }],
			OPTIONS,
		);
		const routed = models[0]!;
		expect(routed.api).toBe("anthropic-messages");
		expect(routed.compat).toBeUndefined();

		const cached = { ...routed, compat: { supportsTemperature: false } } as Model<"anthropic-messages">;
		applyGatewayModelCompat(cached);
		expect(cached.compat).toEqual({ supportsTemperature: false });
	});

	it("detects Moonshot/Kimi models by vendor or id prefix", () => {
		expect(isMoonshotKimiCompatModel("custom-alias", "moonshotai-cn")).toBe(true);
		expect(isMoonshotKimiCompatModel("kimi-k2.6")).toBe(true);
		expect(isMoonshotKimiCompatModel("vendor/kimi-k3")).toBe(true);
		expect(isMoonshotKimiCompatModel("k3")).toBe(true);
		expect(isMoonshotKimiCompatModel("kimi3")).toBe(true);
		expect(isMoonshotKimiK3Model("kimi3")).toBe(true);
		expect(isMoonshotKimiCompatModel("gpt-4o", "openai")).toBe(false);
	});


	it("uses kimi-k3-specific compat when the model id indicates k3", () => {
		const nativeReasoningEffort = (getBuiltinModel("moonshotai", "kimi-k3").compat as Record<string, unknown>)
			.supportsReasoningEffort;
		expect(moonshotKimiOpenAICompat("kimi-k3")).toMatchObject({
			supportsDeveloperRole: false,
			supportsReasoningEffort: nativeReasoningEffort,
			deferredToolsMode: "kimi",
			supportsMidConvoSystemMessages: true,
			supportsMidConvoToolAdditions: true,
		});
		expect(moonshotKimiOpenAICompat("k3")).toMatchObject({
			supportsDeveloperRole: false,
			supportsReasoningEffort: nativeReasoningEffort,
			deferredToolsMode: "kimi",
		});
		expect(moonshotKimiOpenAICompat("kimi3")).toMatchObject({
			supportsDeveloperRole: false,
			supportsReasoningEffort: nativeReasoningEffort,
			deferredToolsMode: "kimi",
		});
		expect(moonshotKimiOpenAICompat("kimi-k2.7-code-highspeed")).toMatchObject({
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			thinkingFormat: "deepseek",
		});
	});

	it("mirrors every Kimi K3 compat key the installed pi-ai declares natively", () => {
		const native = getBuiltinModel("moonshotai", "kimi-k3").compat as Record<string, unknown> | undefined;
		expect(native).toBeDefined();
		const gateway = moonshotKimiOpenAICompat("kimi-k3") as Record<string, unknown>;
		for (const [key, value] of Object.entries(native!)) {
			expect(gateway[key], key).toEqual(value);
		}
	});

	it("patches cached gateway models that predate compat metadata", () => {
		const cached: Model<"openai-completions"> = {
			id: "k3",
			name: "k3",
			provider: "work-sub2api",
			baseUrl: "https://sub2.example/v1",
			api: "openai-completions",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
			thinkingLevelMap: { off: "cached-off", max: "cached-max" },
		};

		applyGatewayModelCompat(cached);

		expect(cached.compat).toEqual(moonshotKimiOpenAICompat("k3"));
		expect(cached.thinkingLevelMap).toEqual(UNIVERSAL_THINKING_LEVEL_MAP);
		expect(isMoonshotKimiK3Model("k3")).toBe(true);
	});

	it.each(["openai-completions", "openai-responses"] as const)(
		"still applies the compat patch for api %s",
		(api) => {
			// supportsDeveloperRole: false is the load-bearing field and exists on both
			// OpenAICompletionsCompat and OpenAIResponsesCompat. Core maps Kimi ids to
			// openai-responses by default, so skipping it there would resurrect the
			// Moonshot "tokenization failed" error.
			const model = { id: "k3", api } as unknown as Model<Api>;
			applyGatewayModelCompat(model);
			expect(model.compat).toMatchObject({ supportsDeveloperRole: false });
		},
	);

	it("does not apply OpenAI-shaped compat to a Kimi model routed to anthropic-messages", () => {
		// AnthropicMessagesCompat shares none of these fields, so applying them would
		// be metadata from the wrong API family.
		const model = { id: "k3", api: "anthropic-messages" } as unknown as Model<Api>;
		applyGatewayModelCompat(model);
		expect(model.compat).toBeUndefined();
	});
});

describe("mapCompatModelsPayload member-level tolerance", () => {
	afterEach(() => {
		delete process.env.LLMGATES_DEBUG;
	});

	it("publishes the good members of a payload that also holds junk", () => {
		const { models, stats } = mapCompatModelsPayload(
			[null, { id: "good" }, "x", { id: "also-good" }],
			OPTIONS,
		);

		expect(models.map((model) => model.id)).toEqual(["good", "also-good"]);
		expect(stats).toMatchObject({ sourceCount: 4, skippedNonObject: 2, invalidId: 0 });
	});

	it("refuses a non-empty payload whose members are all invalid", () => {
		expect(() => mapCompatModelsPayload([null, null, { id: "" }], OPTIONS)).toThrow(
			/none of the 3 member/i,
		);
	});

	it("refuses object-shaped junk that would map to zero models", () => {
		expect(() => mapCompatModelsPayload([{}], OPTIONS)).toThrow(/none of the 1 member/i);
		// Sanitizing a control-char-only id leaves nothing: object-shaped, still unusable.
		expect(() => mapCompatModelsPayload([{ id: "\u0007" }], OPTIONS)).toThrow(
			/none of the 1 member/i,
		);
	});

	it("refuses a payload of only non-object members", () => {
		expect(() => mapCompatModelsPayload([null, "x", 1], OPTIONS)).toThrow(/none of the 3 member/i);
	});

	it("still allows a legitimately empty catalog", () => {
		for (const payload of [[], { data: [] }, { models: [] }]) {
			const { models, stats } = mapCompatModelsPayload(payload, OPTIONS);
			expect(models).toEqual([]);
			expect(stats.sourceCount).toBe(0);
		}
	});

	it("still allows a catalog that holds only generation models", () => {
		const { models, stats } = mapCompatModelsPayload(
			[
				{ id: "img", capability_tags: ["image_generation"] },
				{ id: "vid", capability_tags: ["video_t2v"] },
			],
			OPTIONS,
		);

		expect(models).toEqual([]);
		expect(stats).toMatchObject({ sourceCount: 2, unsupportedGeneration: 2, invalidId: 0 });
	});

	// Deliberately stricter than the rule above: a payload carrying a bad member is
	// not trustworthy enough to publish an empty catalog from, even if its only
	// other member is a legitimately unsupported generation model.
	it("refuses a generation-only catalog that also contains a bad member", () => {
		expect(() =>
			mapCompatModelsPayload(
				[{ id: "img", capability_tags: ["image_generation"] }, null],
				OPTIONS,
			),
		).toThrow(/none of the 2 member/i);
	});

	it("drops over-budget model fields and preserves good members", () => {
		const { models, stats } = mapCompatModelsPayload(
			[
				{ id: "x".repeat(MAX_MODEL_ID_BYTES + 1) },
				{ id: "long-name", name: "x".repeat(MAX_MODEL_NAME_BYTES + 1) },
				{ id: "good" },
			],
			OPTIONS,
		);
		expect(models.map((model) => model.id)).toEqual(["good"]);
		expect(stats).toMatchObject({ overlongId: 1, overlongName: 1 });
	});

	it("rejects a catalog made entirely of over-budget members", () => {
		expect(() => mapCompatModelsPayload([{ id: "x".repeat(MAX_MODEL_ID_BYTES + 1) }], OPTIONS)).toThrow(
			/none of the 1 member/i,
		);
	});

	it("caps the selectable catalog at the model budget", () => {
		const { models, stats } = mapCompatModelsPayload(
			Array.from({ length: MAX_CATALOG_MODELS + 1 }, (_, index) => ({ id: `model-${index}` })),
			OPTIONS,
		);
		expect(models).toHaveLength(MAX_CATALOG_MODELS);
		expect(stats.modelLimit).toBe(1);
	});

	it("treats duplicates as routine, not as damage", () => {
		const { models, stats } = mapCompatModelsPayload(
			[{ id: "dup" }, { id: "dup" }],
			OPTIONS,
		);

		expect(models.map((model) => model.id)).toEqual(["dup"]);
		expect(stats).toMatchObject({ duplicateId: 1, invalidId: 0, skippedNonObject: 0 });
	});

	it("logs at most one debug line per payload and nothing without LLMGATES_DEBUG", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			mapCompatModelsPayload([null, "x", { id: "" }, { id: "good" }], OPTIONS);
			expect(warn).not.toHaveBeenCalled();

			process.env.LLMGATES_DEBUG = "1";
			mapCompatModelsPayload([null, "x", { id: "" }, { id: "good" }], OPTIONS);
			expect(warn).toHaveBeenCalledOnce();
			const line = String(warn.mock.calls[0]?.[0]);
			expect(line).toMatch(/skipped 3 invalid member\(s\) of 4/);
			// Counts only — no remote member content, no model ids.
			expect(line).not.toContain("good");

			// Duplicates and generation models stay silent.
			warn.mockClear();
			mapCompatModelsPayload(
				[{ id: "dup" }, { id: "dup" }, { id: "img", capability_tags: ["image_generation"] }],
				OPTIONS,
			);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
});

describe("mapCompatModelsPayload explicit context ids", () => {
	it("keys the set by the sanitized id so it matches the mapped model", () => {
		const rawId = "ctrl\u0007id";
		const { models, explicitContextIds } = mapCompatModelsPayload(
			[{ id: rawId, context_window: 424_242 }],
			OPTIONS,
		);

		expect(models[0]!.id).toBe("ctrlid");
		expect(explicitContextIds.has("ctrlid")).toBe(true);
		// The raw id was the old key, and it can never equal a mapped model id.
		expect(explicitContextIds.has(rawId)).toBe(false);
	});

	it("counts an id as explicit when any member with that id declares a window", () => {
		const { explicitContextIds } = mapCompatModelsPayload(
			[{ id: "dup" }, { id: "dup", context_window: 321_000 }],
			OPTIONS,
		);

		expect(explicitContextIds.has("dup")).toBe(true);
	});

	it("accepts max_model_len and ignores non-positive or non-numeric windows", () => {
		const { explicitContextIds } = mapCompatModelsPayload(
			[
				{ id: "vllm", max_model_len: 65_536 },
				{ id: "zero", context_window: 0 },
				{ id: "text", context_window: "128000" },
			],
			OPTIONS,
		);

		expect(explicitContextIds.has("vllm")).toBe(true);
		expect(explicitContextIds.has("zero")).toBe(false);
		expect(explicitContextIds.has("text")).toBe(false);
	});
});
