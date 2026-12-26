import assert from "node:assert/strict";
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
    createRuntimeCatalogSource,
    fetchCatalog,
    MagpieCatalogError,
    type MagpieCatalogModel,
    syncModelsJson,
} from "../src/catalog.ts";
import { MAGPIE_CATALOG_TTL_MS, MAGPIE_GATEWAY_API_KEY_ENV } from "../src/config.ts";

const directories: string[] = [];

async function temporaryDirectory(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "magpie-catalog-"));
    directories.push(dir);
    return dir;
}

after(async () => {
    for (const dir of directories) {
        await rm(dir, { recursive: true, force: true });
    }
});

function sampleModel(overrides: Partial<MagpieCatalogModel> = {}): MagpieCatalogModel {
    return {
        type: "chat",
        id: "provider/example",
        name: "Example Model",
        api: "openai-responses",
        provider: "magpie",
        baseUrl: "https://gateway.example.test/v1",
        input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 16_384,
        tools: true,
        ...overrides,
    };
}

function makeMainCatalog(models: unknown[]) {
    return { data: models };
}

describe("Magpie catalog fetch", () => {
    it("maps authoritative catalog with codex metadata, root endpoint, scientific pricing, and [::1] / /api/v1 support", async () => {
        const requests: { url: string; authorization: string }[] = [];
        const fetchMock: typeof fetch = async (input, init) => {
            const url = input instanceof URL ? input.toString() : String(input);
            requests.push({
                url,
                authorization: String(new Headers(init?.headers).get("Authorization")),
            });
            const pathname = new URL(url).pathname;
            if (pathname.endsWith("/codex/models")) {
                return new Response(
                    JSON.stringify({
                        models: [
                            {
                                slug: "provider/example",
                                display_name: "Ignored display name",
                                default_reasoning_level: "high",
                                supported_reasoning_levels: [
                                    { effort: "low" },
                                    { effort: "high" },
                                    { effort: "persistent" },
                                ],
                                input_modalities: ["image", "text"],
                                context_window: 2_000,
                                effective_context_window_percent: 90,
                                supports_parallel_tool_calls: true,
                                supports_search_tool: true,
                            },
                        ],
                    }),
                    { status: 200 },
                );
            }
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: "provider/example",
                            display_name: "Example Model",
                            context_window: 1_000,
                            max_output_tokens: 100,
                            modalities: { input: ["text", "audio", "image", "pdf"] },
                            pricing: {
                                prompt: "1e-6",
                                completion: "2.5E-5",
                                input_cache_read: "2.5E-7",
                                input_cache_write: "0.0000003",
                            },
                            reasoning: true,
                            supported_reasoning_levels: [
                                { effort: "low" },
                                { effort: "high" },
                                { effort: "ultra" },
                            ],
                            tool_call: true,
                        },
                        {
                            id: "provider/default-text",
                            context_window: 4_000,
                            max_output_tokens: 500,
                            modalities: { input: [] },
                            reasoning: false,
                            tool_call: false,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const catalog = await fetchCatalog("https://gateway.example.test/api/v1/", "test-key", {
            fetch: fetchMock,
        });
        assert.equal(catalog.endpoint, "https://gateway.example.test/api");
        assert.deepEqual(
            requests.map((r) => new URL(r.url).pathname),
            ["/api/v1/codex/models", "/api/v1/models"],
        );
        assert.ok(requests.every((r) => r.authorization === "Bearer test-key"));

        const model = catalog.models[0];
        assert.ok(model);
        assert.equal(model.baseUrl, "https://gateway.example.test/api/v1");
        assert.deepEqual(model.input, ["text", "image"]);
        assert.deepEqual(model.cost, {
            input: 1,
            output: 25,
            cacheRead: 0.25,
            cacheWrite: 0.3,
        });
        assert.equal(model.defaultReasoningLevel, "high");
        assert.equal(model.effectiveContextWindow, 900);
        assert.equal(model.supportsParallelToolCalls, true);
        assert.equal(model.supportsSearchTool, true);

        const defaultText = catalog.models[1];
        assert.ok(defaultText);
        assert.deepEqual(defaultText.input, ["text"]);
        assert.equal(defaultText.name, "provider/default-text");

        const ipv6Catalog = await fetchCatalog("http://[::1]:8080/v1/", "test-key", {
            fetch: fetchMock,
        });
        assert.equal(ipv6Catalog.endpoint, "http://[::1]:8080");
        assert.equal(ipv6Catalog.models[0]?.baseUrl, "http://[::1]:8080/v1");
    });

    it("cancels codex fetch if /v1/models fails", async () => {
        let codexSignal: AbortSignal | undefined;
        const fetchMock: typeof fetch = async (input, init) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                codexSignal = init?.signal ?? undefined;
                return new Promise<Response>((_, reject) => {
                    codexSignal?.addEventListener("abort", () => {
                        reject(codexSignal?.reason ?? new Error("aborted"));
                    });
                });
            }
            return new Response("boom", { status: 500 });
        };

        await assert.rejects(
            fetchCatalog("https://gateway.example.test", "test-key", { fetch: fetchMock }),
            MagpieCatalogError,
        );
        assert.equal(codexSignal?.aborted, true);
    });

    it("rethrows abort errors from response.json() instead of wrapping as invalid JSON", async () => {
        const controller = new AbortController();
        const abortReason = new DOMException("aborted during body", "AbortError");
        const fetchMock: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            return {
                ok: true,
                status: 200,
                json: async () => {
                    controller.abort(abortReason);
                    throw abortReason;
                },
            } as unknown as Response;
        };

        await assert.rejects(
            fetchCatalog("https://gateway.example.test", "test-key", {
                signal: controller.signal,
                fetch: fetchMock,
            }),
            (error) => error === abortReason,
        );
    });

    it("rejects empty primary catalog and honors pre-aborted signals", async () => {
        let calls = 0;
        const emptyFetch: typeof fetch = async () => {
            calls += 1;
            return new Response(JSON.stringify({ data: [] }), { status: 200 });
        };
        await assert.rejects(
            fetchCatalog("https://gateway.example.test", "test-key", { fetch: emptyFetch }),
            MagpieCatalogError,
        );

        calls = 0;
        const controller = new AbortController();
        controller.abort();
        await assert.rejects(
            fetchCatalog("https://gateway.example.test", "test-key", {
                signal: controller.signal,
                fetch: emptyFetch,
            }),
        );
        assert.equal(calls, 0);
    });

    it("treats mainModel.reasoning: false as authoritative and omits effectiveContextWindow when floored to 0", async () => {
        const fetchMock: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response(
                    JSON.stringify({
                        models: [
                            {
                                slug: "provider/no-reasoning",
                                default_reasoning_level: "high",
                                supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
                                effective_context_window_percent: 5,
                            },
                        ],
                    }),
                    { status: 200 },
                );
            }
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: "provider/no-reasoning",
                            context_window: 10,
                            max_output_tokens: 5,
                            reasoning: false,
                            tool_call: true,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const catalog = await fetchCatalog("https://gateway.example.test", "test-key", {
            fetch: fetchMock,
        });
        const model = catalog.models[0];
        assert.ok(model);
        assert.equal(model.reasoning, false);
        assert.equal("thinkingLevelMap" in model, false);
        assert.equal("defaultReasoningLevel" in model, false);
        assert.equal("effectiveContextWindow" in model, false);
    });

    it("ignores removed /v1/models field aliases and string reasoning levels", async () => {
        const fetchMock: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: "provider/alias-only",
                            name: "Ignored Alias Name",
                            context_window: 16_000,
                            context_length: 32_000,
                            max_input_tokens: 64_000,
                            max_output_tokens: 2_000,
                            reasoning_levels: ["low", "high"],
                            supported_reasoning_levels: ["medium", { effort: "high" }],
                            tool_call: true,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const catalog = await fetchCatalog("https://gateway.example.test", "test-key", {
            fetch: fetchMock,
        });
        const model = catalog.models[0];
        assert.ok(model);
        assert.equal(model.name, "provider/alias-only");
        assert.equal(model.contextWindow, 16_000);
        assert.deepEqual(model.thinkingLevelMap, {
            off: null,
            minimal: null,
            low: null,
            medium: null,
            high: "high",
            xhigh: null,
            max: null,
        });

        const contextAliasOnly: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: "provider/no-canonical-context",
                            context_length: 32_000,
                            max_input_tokens: 64_000,
                            max_output_tokens: 2_000,
                            tool_call: true,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };
        await assert.rejects(
            fetchCatalog("https://gateway.example.test", "test-key", { fetch: contextAliasOnly }),
            MagpieCatalogError,
        );
    });

    it("skips individual invalid or duplicate models and throws only if zero valid models remain", async () => {
        const mixedFetch: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        null,
                        "not-an-object",
                        { id: "   ", context_window: 1000, max_output_tokens: 100 },
                        { id: "missing-context", max_output_tokens: 100 },
                        { id: "zero-context", context_window: 0, max_output_tokens: 100 },
                        { id: "missing-output", context_window: 1000 },
                        { id: "negative-output", context_window: 1000, max_output_tokens: -5 },
                        {
                            id: "valid/first",
                            display_name: "First Valid",
                            context_window: 8_000,
                            max_output_tokens: 1_000,
                            tool_call: true,
                        },
                        {
                            id: "valid/first",
                            display_name: "Duplicate Ignored",
                            context_window: 16_000,
                            max_output_tokens: 2_000,
                        },
                        {
                            id: "valid/no-tool-call",
                            context_window: 4_000,
                            max_output_tokens: 512,
                        },
                        {
                            id: "valid/tool-call-false",
                            context_window: 4_000,
                            max_output_tokens: 512,
                            tool_call: false,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const catalog = await fetchCatalog("https://gateway.example.test", "test-key", {
            fetch: mixedFetch,
        });
        assert.deepEqual(
            catalog.models.map((model) => model.id),
            ["valid/first", "valid/no-tool-call", "valid/tool-call-false"],
        );
        assert.equal(catalog.models[0]?.name, "First Valid");
        assert.equal(catalog.models[0]?.tools, true);
        assert.equal("tools" in (catalog.models[1] ?? {}), false);
        assert.equal(catalog.models[2]?.tools, false);

        const allInvalidFetch: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        null,
                        { id: "" },
                        { id: "bad", context_window: 0, max_output_tokens: 100 },
                    ]),
                ),
                { status: 200 },
            );
        };
        await assert.rejects(
            fetchCatalog("https://gateway.example.test", "test-key", { fetch: allInvalidFetch }),
            MagpieCatalogError,
        );
    });
});

describe("Magpie runtime catalog cache", () => {
    it("returns root endpoint consistently on fresh, cached, and stale results and isolates by API key hash", async () => {
        const agentDir = await temporaryDirectory();
        let now = 1_000;
        let fail = false;
        const authsSeen: string[] = [];
        const fetchMock: typeof fetch = async (input, init) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            authsSeen.push(String(new Headers(init?.headers).get("Authorization")));
            if (fail) {
                return new Response("down", { status: 503 });
            }
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: `model-${authsSeen.length}`,
                            context_window: 1000,
                            max_output_tokens: 100,
                            reasoning: false,
                            tool_call: false,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const sourceA = createRuntimeCatalogSource(
            agentDir,
            "https://runtime.example.test/v1/",
            "key-a",
            { now: () => now, fetch: fetchMock },
        );
        const fresh = await sourceA.get();
        assert.equal(fresh.endpoint, "https://runtime.example.test");
        assert.equal(fresh.refreshed, true);
        assert.equal(fresh.stale, false);

        now += MAGPIE_CATALOG_TTL_MS - 1;
        const cached = await sourceA.get();
        assert.equal(cached.endpoint, "https://runtime.example.test");
        assert.equal(cached.refreshed, false);
        assert.equal(cached.stale, false);
        assert.equal(authsSeen.length, 1);

        // Rotating key must not reuse previous key's cache entry.
        const sourceB = createRuntimeCatalogSource(
            agentDir,
            "https://runtime.example.test",
            "key-b",
            { now: () => now, fetch: fetchMock },
        );
        const rotated = await sourceB.get();
        assert.equal(rotated.refreshed, true);
        assert.equal(rotated.models[0]?.id, "model-2");
        assert.deepEqual(authsSeen, ["Bearer key-a", "Bearer key-b"]);

        // Stale fallback keeps root endpoint.
        fail = true;
        now += MAGPIE_CATALOG_TTL_MS + 1;
        const stale = await sourceA.get();
        assert.equal(stale.endpoint, "https://runtime.example.test");
        assert.equal(stale.refreshed, false);
        assert.equal(stale.stale, true);
        assert.equal(stale.models[0]?.id, "model-1");
        assert.ok(stale.error instanceof Error);
    });

    it("isolates caller aborts during shared in-flight fetches and aborts upstream only when all waiters abort", async () => {
        const agentDir = await temporaryDirectory();
        let releaseFetch!: () => void;
        let fetchSignal: AbortSignal | undefined;
        let fetchCount = 0;

        const fetchMock: typeof fetch = async (input, init) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            fetchCount += 1;
            fetchSignal = init?.signal ?? undefined;
            await new Promise<void>((resolve, reject) => {
                releaseFetch = resolve;
                fetchSignal?.addEventListener("abort", () => {
                    reject(fetchSignal?.reason ?? new Error("aborted"));
                });
            });
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: "shared/model",
                            context_window: 1000,
                            max_output_tokens: 100,
                            reasoning: false,
                            tool_call: false,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const source = createRuntimeCatalogSource(agentDir, "https://inflight.example.test", "k", {
            fetch: fetchMock,
        });
        const firstController = new AbortController();
        const secondController = new AbortController();

        const firstPromise = source.get({ signal: firstController.signal });
        const secondPromise = source.get({ signal: secondController.signal });
        assert.equal(fetchCount, 1);

        firstController.abort(new Error("caller-1-abort"));
        await assert.rejects(firstPromise, /caller-1-abort/);
        assert.equal(fetchSignal?.aborted, false);

        releaseFetch();
        const secondResult = await secondPromise;
        assert.equal(secondResult.endpoint, "https://inflight.example.test");
        assert.equal(secondResult.models[0]?.id, "shared/model");

        // Now abort the only waiter and confirm upstream gets aborted.
        const soloController = new AbortController();
        const soloPromise = source.get({ force: true, signal: soloController.signal });
        assert.equal(fetchCount, 2);
        soloController.abort(new Error("solo-abort"));
        await assert.rejects(soloPromise, /solo-abort/);
        assert.equal(fetchSignal?.aborted, true);
    });

    it("rejects blank apiKey and clones results across concurrent waiters", async () => {
        const agentDir = await temporaryDirectory();
        assert.throws(
            () => createRuntimeCatalogSource(agentDir, "https://blank.example.test", "   "),
            MagpieCatalogError,
        );

        let releaseFetch!: () => void;
        const fetchMock: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            await new Promise<void>((resolve) => {
                releaseFetch = resolve;
            });
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: "shared/model",
                            context_window: 1000,
                            max_output_tokens: 100,
                            reasoning: false,
                            tool_call: false,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const source = createRuntimeCatalogSource(agentDir, "https://clone.example.test", "k", {
            fetch: fetchMock,
        });
        const firstPromise = source.get();
        const secondPromise = source.get({ signal: new AbortController().signal });
        releaseFetch();

        const [first, second] = await Promise.all([firstPromise, secondPromise]);
        assert.notEqual(first, second);
        assert.notEqual(first.models, second.models);
        assert.ok(first.models[0]);
        first.models[0].name = "mutated";
        assert.notEqual(second.models[0]?.name, "mutated");

        const cached = await source.get();
        assert.notEqual(cached.models[0]?.name, "mutated");
    });

    it("preserves active in-flight entries when evicting over the cache limit", async () => {
        const agentDir = await temporaryDirectory();
        let releaseFetch!: () => void;
        let fetchCount = 0;

        const fetchMock: typeof fetch = async (input) => {
            const url = new URL(input instanceof URL ? input.toString() : String(input));
            if (url.pathname === "/v1/codex/models") {
                return new Response("", { status: 404 });
            }
            fetchCount += 1;
            await new Promise<void>((resolve) => {
                releaseFetch = resolve;
            });
            return new Response(
                JSON.stringify(
                    makeMainCatalog([
                        {
                            id: "inflight/preserved",
                            context_window: 1000,
                            max_output_tokens: 100,
                            reasoning: false,
                            tool_call: false,
                        },
                    ]),
                ),
                { status: 200 },
            );
        };

        const activeSource = createRuntimeCatalogSource(
            agentDir,
            "https://preserved.example.test",
            "k",
            { fetch: fetchMock },
        );
        const firstPromise = activeSource.get();
        assert.equal(fetchCount, 1);

        // Insert more than MAX_RUNTIME_CATALOG_ENTRIES (16) idle entries.
        for (let i = 0; i < 20; i += 1) {
            createRuntimeCatalogSource(agentDir, `https://evict-${i}.example.test`, "k", {
                fetch: fetchMock,
            });
        }

        const coalescedSource = createRuntimeCatalogSource(
            agentDir,
            "https://preserved.example.test",
            "k",
            { fetch: fetchMock },
        );
        const secondPromise = coalescedSource.get();
        assert.equal(fetchCount, 1);

        releaseFetch();
        const [first, second] = await Promise.all([firstPromise, secondPromise]);
        assert.equal(first.models[0]?.id, "inflight/preserved");
        assert.equal(second.models[0]?.id, "inflight/preserved");
    });
});

describe("syncModelsJson", () => {
    it("merges atomically, preserves unrelated fields, skips unchanged writes, and emits $MAGPIE_GATEWAY_API_KEY", async () => {
        const agentDir = await temporaryDirectory();
        const modelsPath = join(agentDir, "models.json");
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            modelsPath,
            JSON.stringify({
                customRoot: "keep",
                providers: {
                    other: { name: "Other", models: [{ id: "other/model" }] },
                    magpie: {
                        customProviderField: "keep",
                        models: [{ id: "provider/example", customModelField: "keep" }],
                    },
                },
            }),
            "utf8",
        );

        const wrote = await syncModelsJson(agentDir, "https://gateway.example.test/v1/", [
            sampleModel(),
        ]);
        assert.equal(wrote, true);

        const raw = await readFile(modelsPath, "utf8");
        const parsed = JSON.parse(raw) as {
            customRoot: string;
            providers: {
                other: unknown;
                magpie: {
                    customProviderField: string;
                    baseUrl: string;
                    api: string;
                    apiKey: string;
                    authHeader: boolean;
                    models: Array<{ customModelField?: unknown } & Record<string, unknown>>;
                };
            };
        };
        assert.equal(parsed.customRoot, "keep");
        assert.deepEqual(parsed.providers.other, {
            name: "Other",
            models: [{ id: "other/model" }],
        });
        assert.equal(parsed.providers.magpie.customProviderField, "keep");
        assert.equal(parsed.providers.magpie.baseUrl, "https://gateway.example.test/v1");
        assert.equal(parsed.providers.magpie.api, "openai-responses");
        assert.equal(parsed.providers.magpie.apiKey, `$${MAGPIE_GATEWAY_API_KEY_ENV}`);
        assert.equal(parsed.providers.magpie.authHeader, true);
        assert.equal(parsed.providers.magpie.models[0]?.customModelField, "keep");
        assert.equal("provider" in (parsed.providers.magpie.models[0] ?? {}), false);

        const mode = (await stat(modelsPath)).mode & 0o777;
        assert.equal(mode, 0o600);

        const skipped = await syncModelsJson(agentDir, "https://gateway.example.test", [
            sampleModel(),
        ]);
        assert.equal(skipped, false);

        const files = await readdir(agentDir);
        assert.deepEqual(files, ["models.json"]);
    });

    it("serializes concurrent writers with lock file and cleans up on error", async () => {
        const agentDir = await temporaryDirectory();
        const results = await Promise.all([
            syncModelsJson(agentDir, "https://gateway.example.test", [
                sampleModel({ id: "m/one" }),
            ]),
            syncModelsJson(agentDir, "https://gateway.example.test", [
                sampleModel({ id: "m/two" }),
            ]),
        ]);
        assert.deepEqual(results, [true, true]);
        assert.deepEqual(await readdir(agentDir), ["models.json"]);

        await assert.rejects(
            syncModelsJson(agentDir, "https://gateway.example.test", []),
            MagpieCatalogError,
        );
        assert.deepEqual(await readdir(agentDir), ["models.json"]);
    });

    it("clears stale optional catalog fields on re-sync while preserving custom user fields", async () => {
        const agentDir = await temporaryDirectory();
        const modelsPath = join(agentDir, "models.json");
        await syncModelsJson(agentDir, "https://gateway.example.test", [
            sampleModel({
                reasoning: true,
                thinkingLevelMap: { low: "low", high: "high" },
                defaultReasoningLevel: "high",
                supportsParallelToolCalls: true,
                supportsSearchTool: true,
                effectiveContextWindow: 100_000,
            }),
        ]);

        const withCustom = JSON.parse(await readFile(modelsPath, "utf8")) as {
            providers: { magpie: { models: Record<string, unknown>[] } };
        };
        assert.ok(withCustom.providers.magpie.models[0]);
        withCustom.providers.magpie.models[0]["customUserField"] = "preserve-me";
        await writeFile(modelsPath, JSON.stringify(withCustom), "utf8");

        const wrote = await syncModelsJson(agentDir, "https://gateway.example.test", [
            sampleModel({ reasoning: false }),
        ]);
        assert.equal(wrote, true);

        const updated = JSON.parse(await readFile(modelsPath, "utf8")) as {
            providers: { magpie: { models: Record<string, unknown>[] } };
        };
        const model = updated.providers.magpie.models[0];
        assert.ok(model);
        assert.equal(model["customUserField"], "preserve-me");
        assert.equal(model["reasoning"], false);
        for (const key of [
            "thinkingLevelMap",
            "defaultReasoningLevel",
            "supportsParallelToolCalls",
            "supportsSearchTool",
            "effectiveContextWindow",
        ]) {
            assert.equal(key in model, false, `expected stale key ${key} to be removed`);
        }
    });

    it("recovers stale locks and rethrows non-ENOENT stat errors immediately", async () => {
        const agentDir = await temporaryDirectory();
        const modelsPath = join(agentDir, "models.json");
        const lockPath = `${modelsPath}.magpie.lock`;

        await writeFile(lockPath, "stale-owner\n", "utf8");
        const oldTime = new Date(Date.now() - 10_000);
        await utimes(lockPath, oldTime, oldTime);
        const recovered = await syncModelsJson(
            agentDir,
            "https://gateway.example.test",
            [sampleModel()],
            { lockStaleMs: 1_000, lockTimeoutMs: 5_000 },
        );
        assert.equal(recovered, true);
        assert.deepEqual(await readdir(agentDir), ["models.json"]);

        // Self-referential symlink causes open(wx) -> EEXIST and stat() -> ELOOP.
        await symlink(lockPath, lockPath);
        await assert.rejects(
            syncModelsJson(agentDir, "https://gateway.example.test", [sampleModel()], {
                lockTimeoutMs: 5_000,
            }),
            (error: unknown) =>
                error instanceof Error && (error as NodeJS.ErrnoException).code === "ELOOP",
        );
    });

    it("rethrows non-ENOENT errors when unlinking a stale lock", async () => {
        const agentDir = await temporaryDirectory();
        const modelsPath = join(agentDir, "models.json");
        const lockPath = `${modelsPath}.magpie.lock`;

        // A stale directory causes open(wx) -> EEXIST, stat() -> dir, and unlink() -> EISDIR.
        await mkdir(lockPath);
        const oldTime = new Date(Date.now() - 10_000);
        await utimes(lockPath, oldTime, oldTime);
        await assert.rejects(
            syncModelsJson(agentDir, "https://gateway.example.test", [sampleModel()], {
                lockStaleMs: 1_000,
                lockTimeoutMs: 5_000,
            }),
            (error: unknown) =>
                error instanceof Error && (error as NodeJS.ErrnoException).code === "EISDIR",
        );
    });
});
