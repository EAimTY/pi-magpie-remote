import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
    type Model,
    normalizeContext,
    type Provider,
    type Tool,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAGPIE_CATALOG_TTL_MS, MAGPIE_PROVIDER_ID } from "../src/config.ts";
import magpieRemoteExtension from "../src/index.ts";

type RegisteredProvider = Provider<"openai-responses">;
type CapturedRefreshOptions = {
    force?: boolean;
    providers?: readonly string[];
    signal?: AbortSignal;
};

const agentDirectoryEnvironment = "PI_CODING_AGENT_DIR";
const apiKeyEnvironment = "MAGPIE_GATEWAY_API_KEY";
const endpointEnvironment = "MAGPIE_GATEWAY_URL";

const incompatibleCheckpointDetails = {
    format: "magpie-remote-compaction",
    checkpoint: { type: "compaction", encrypted_content: "opaque-old" },
    endpoint: "https://gateway.example.test",
    model: "codex/gpt-6-luna",
    sessionId: "session-1",
    historyBoundaryEntryId: "kept",
    tokensBefore: 10,
};

function userMessage(text: string, timestamp: number): AgentMessage {
    return { role: "user", content: text, timestamp };
}

function messageEntry(id: string, message: AgentMessage): SessionEntry {
    return {
        id,
        parentId: null,
        timestamp: new Date(0).toISOString(),
        type: "message",
        message,
    };
}

function deferred(): {
    promise: Promise<void>;
    resolve: () => void;
} {
    let resolve!: () => void;
    const promise = new Promise<void>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

async function readJson(path: string): Promise<unknown> {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
}

function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}

function webSearchToolDeclaration(): Tool {
    return {
        name: "web_search",
        description: "Search the web",
        parameters: Type.Object({
            query: Type.String(),
        }),
    };
}

function readToolDeclaration(): Tool {
    return {
        name: "read",
        description: "Read a file",
        parameters: Type.Object({
            path: Type.String(),
        }),
    };
}

function makeTranscriptContext(messages: AgentMessage[], tools?: Tool[]): TranscriptContext {
    return normalizeContext({
        messages: messages as Parameters<typeof normalizeContext>[0]["messages"],
        ...(tools === undefined ? {} : { tools }),
    });
}

function createHarness(options?: { existingTools?: Array<{ name: string }> }) {
    const providers: RegisteredProvider[] = [];
    const registeredTools: Array<{ name: string }> = [...(options?.existingTools ?? [])];
    const activeTools = ["bash"];
    const handlers = new Map<string, Array<(event: unknown, context: unknown) => unknown>>();
    const entryRenderers: Array<{ type: string }> = [];
    const appendedEntries: Array<{ type: string; data: unknown }> = [];
    const appendedUsage: unknown[] = [];
    const pi = {
        getAllTools: () => registeredTools.map((tool) => ({ name: tool.name })),
        getActiveTools: () => [...activeTools],
        setActiveTools: (names: string[]) => {
            activeTools.splice(0, activeTools.length, ...names);
        },
        on(event: string, handler: (event: unknown, context: unknown) => unknown) {
            const listeners = handlers.get(event) ?? [];
            listeners.push(handler);
            handlers.set(event, listeners);
            return () => undefined;
        },
        registerProvider: (provider: RegisteredProvider) => {
            providers.push(provider);
        },
        registerTool: (tool: { name: string }) => {
            registeredTools.push(tool);
        },
        registerEntryRenderer: (type: string) => {
            entryRenderers.push({ type });
        },
        appendEntry: (type: string, data: unknown) => {
            appendedEntries.push({ type, data });
        },
        appendUsage: (entry: unknown) => {
            appendedUsage.push(entry);
        },
    } as unknown as ExtensionAPI;

    magpieRemoteExtension(pi);
    return {
        providers,
        registeredTools,
        entryRenderers,
        appendedEntries,
        appendedUsage,
        handlers,
        getActiveTools: () => [...activeTools],
        shutdown() {
            for (const handler of handlers.get("session_shutdown") ?? []) {
                handler({}, {});
            }
        },
    };
}

test("entry registers a provider and session start syncs a stored-credential catalog", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-entry-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalFetch = globalThis.fetch;
    const fetchPaths: string[] = [];
    const fetchEndpoints: string[] = [];
    const refreshCompleted = deferred();
    let registryRefreshOptions: CapturedRefreshOptions | undefined;

    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];
    globalThis.fetch = (async (input, init) => {
        const url = new URL(input instanceof URL ? input.toString() : String(input));
        fetchPaths.push(url.pathname);
        fetchEndpoints.push(url.origin);
        const isRuntimeEndpoint = url.hostname === "runtime-b.example.test";
        assert.equal(
            new Headers(init?.headers).get("Authorization"),
            isRuntimeEndpoint ? "Bearer runtime-catalog-key" : "Bearer stored-catalog-key",
        );

        const payload =
            url.pathname === "/v1/models"
                ? {
                      data: [
                          {
                              id: isRuntimeEndpoint ? "remote/runtime-b" : "remote/example",
                              display_name: isRuntimeEndpoint ? "Runtime Model B" : "Example Model",
                              context_window: 1_000,
                              max_output_tokens: 100,
                              modalities: { input: ["text"] },
                              pricing: {
                                  prompt: "0",
                                  completion: "0",
                                  input_cache_read: "0",
                              },
                              reasoning: false,
                              tool_call: true,
                          },
                      ],
                  }
                : {};
        return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-catalog-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );

        const provider = harness.providers.find((candidate) => candidate.id === MAGPIE_PROVIDER_ID);
        assert.ok(provider, "entry did not register the Magpie provider");
        assert.equal(provider.chatApis?.includes("openai-responses"), true);
        const refreshStoredModels = provider.refreshModels;
        assert.ok(refreshStoredModels, "provider did not expose model refresh");

        let persistedCheckedAt: number | undefined;
        const context = {
            hasUI: false,
            sessionManager: { getSessionId: () => "session-1" },
            modelRegistry: {
                find: () => undefined,
                async refresh(options: CapturedRefreshOptions) {
                    registryRefreshOptions = options;
                    assert.deepEqual(options.providers, [MAGPIE_PROVIDER_ID]);
                    assert.equal(options.force, undefined);
                    let publication: unknown;
                    await refreshStoredModels({
                        allowNetwork: true,
                        signal: new AbortController().signal,
                        credential: {
                            type: "api_key",
                            key: "stored-catalog-key",
                            env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test/v1" },
                        },
                        publish: async (value) => {
                            publication = value;
                            value.update?.();
                            return true;
                        },
                    });
                    const persisted = publication as
                        | { persist?: { source?: string; checkedAt?: number } }
                        | undefined;
                    assert.equal(persisted?.persist?.source, "https://gateway.example.test");
                    assert.equal(typeof persisted?.persist?.checkedAt, "number");
                    persistedCheckedAt = persisted?.persist?.checkedAt;
                    refreshCompleted.resolve();
                    return { aborted: false, errors: new Map() };
                },
            },
        } as unknown as ExtensionContext;

        for (const handler of harness.handlers.get("session_start") ?? []) {
            handler({}, context);
        }
        await refreshCompleted.promise;

        assert.deepEqual(
            harness.registeredTools.map((tool) => tool.name),
            ["web_search"],
        );
        assert.deepEqual([...fetchPaths].sort(), ["/v1/codex/models", "/v1/models"]);
        assert.equal(provider.getModels().length, 1);
        assert.equal(provider.getModels()[0]?.id, "remote/example");
        assert.equal(provider.getModels()[0]?.provider, MAGPIE_PROVIDER_ID);

        const modelsJson = (await readJson(join(agentDir, "models.json"))) as {
            providers?: {
                magpie?: {
                    apiKey?: string;
                    baseUrl?: string;
                    models?: Array<{ id?: string; provider?: string }>;
                };
            };
        };
        assert.equal(modelsJson.providers?.magpie?.apiKey, "$MAGPIE_GATEWAY_API_KEY");
        assert.equal(modelsJson.providers?.magpie?.baseUrl, "https://gateway.example.test/v1");
        assert.equal(modelsJson.providers?.magpie?.models?.[0]?.id, "remote/example");
        assert.equal("provider" in (modelsJson.providers?.magpie?.models?.[0] ?? {}), false);
        assert.ok(registryRefreshOptions?.signal instanceof AbortSignal);

        const storedModels = provider.getModels();
        assert.ok(storedModels.length > 0);
        fetchPaths.splice(0, fetchPaths.length);
        const refreshStoredSnapshot = async (force: boolean, checkedAt: number | undefined) => {
            await refreshStoredModels({
                allowNetwork: true,
                signal: new AbortController().signal,
                credential: {
                    type: "api_key",
                    key: "stored-catalog-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test/v1" },
                },
                stored: {
                    models: storedModels,
                    source: "https://gateway.example.test",
                    ...(checkedAt === undefined ? {} : { checkedAt }),
                },
                ...(force ? { force: true } : {}),
                publish: async (value) => {
                    value.update?.();
                    return true;
                },
            });
        };

        // Fresh snapshot within TTL skips network fetch when force is false.
        await refreshStoredSnapshot(false, persistedCheckedAt);
        assert.equal(provider.getModels().length, 1);
        assert.deepEqual(fetchPaths, []);

        // Forced refresh hits network even when fresh.
        await refreshStoredSnapshot(true, persistedCheckedAt);
        assert.equal(provider.getModels().length, 1);
        assert.deepEqual([...fetchPaths].sort(), ["/v1/codex/models", "/v1/models"]);

        // Runtime override uses in-memory source and does not persist or touch models.json.
        process.env[endpointEnvironment] = "https://runtime-b.example.test";
        process.env[apiKeyEnvironment] = "runtime-catalog-key";
        try {
            let runtimePublication: unknown;
            await refreshStoredModels({
                allowNetwork: true,
                signal: new AbortController().signal,
                credential: {
                    type: "api_key",
                    key: "stored-catalog-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test/v1" },
                },
                stored: { models: provider.getModels() },
                force: true,
                publish: async (value) => {
                    runtimePublication = value;
                    value.update?.();
                    return true;
                },
            });

            assert.deepEqual([...fetchPaths.slice(-2)].sort(), ["/v1/codex/models", "/v1/models"]);
            assert.deepEqual(fetchEndpoints.slice(-2), [
                "https://runtime-b.example.test",
                "https://runtime-b.example.test",
            ]);
            assert.equal(provider.getModels().length, 1);
            assert.equal(provider.getModels()[0]?.id, "remote/runtime-b");
            assert.equal(provider.getModels()[0]?.baseUrl, "https://runtime-b.example.test/v1");
            assert.ok(runtimePublication, "runtime refresh did not publish");
            assert.ok(typeof runtimePublication === "object" && runtimePublication !== null);
            assert.equal("persist" in runtimePublication, false);

            const diskModels = (await readJson(join(agentDir, "models.json"))) as {
                providers?: {
                    magpie?: {
                        baseUrl?: string;
                        models?: Array<{ id?: string }>;
                    };
                };
            };
            assert.equal(diskModels.providers?.magpie?.baseUrl, "https://gateway.example.test/v1");
            assert.equal(diskModels.providers?.magpie?.models?.[0]?.id, "remote/example");
        } finally {
            restoreEnv(endpointEnvironment, originalEndpoint);
            restoreEnv(apiKeyEnvironment, originalApiKey);
        }

        const payloads: unknown[] = [];
        const stream = provider.streamSimple(
            provider.getModels()[0] as Model<"openai-responses">,
            makeTranscriptContext(
                [
                    {
                        role: "user",
                        content: "hello",
                        timestamp: Date.now(),
                    },
                ],
                [webSearchToolDeclaration()],
            ),
            {
                apiKey: "stored-catalog-key",
                maxRetries: 0,
                fetch: async () => new Response("upstream unavailable", { status: 500 }),
                onPayload: (payload) => {
                    payloads.push(payload);
                    return undefined;
                },
            },
        );
        await stream.result();
        const payload = payloads[0] as { include?: unknown[]; tools?: unknown[] } | undefined;
        assert.ok(payload, "provider.streamSimple did not expose a request payload");
        assert.deepEqual(payload.tools, [{ type: "web_search" }]);
        assert.deepEqual(payload.include, [
            "web_search_call.results",
            "web_search_call.action.sources",
        ]);
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry scheduled refresh retries at check interval on failure and respects backoff on success", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-schedule-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;

    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );

        const calls: CapturedRefreshOptions[] = [];
        let shouldFail = true;
        const notifications: string[] = [];
        const ctx = {
            hasUI: true,
            ui: {
                notify: (message: string) => notifications.push(message),
                setStatus: () => undefined,
                setWidget: () => undefined,
            },
            sessionManager: { getSessionId: () => "session-1" },
            modelRegistry: {
                find: () => undefined,
                async refresh(options: CapturedRefreshOptions) {
                    calls.push(options);
                    if (shouldFail) {
                        return {
                            aborted: false,
                            errors: new Map([[MAGPIE_PROVIDER_ID, new Error("network down")]]),
                        };
                    }
                    return { aborted: false, errors: new Map() };
                },
            },
        } as unknown as ExtensionContext;

        const fireStart = async () => {
            for (const handler of harness.handlers.get("session_start") ?? []) {
                handler({}, ctx);
            }
            await new Promise((resolve) => setImmediate(resolve));
        };

        // Initial session_start: no force flag; failure schedules 60s retry, not 5m TTL.
        await fireStart();
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.force, undefined);
        assert.equal(notifications.length, 1);

        // Before 60s retry interval: skipped.
        now += 30_000;
        await fireStart();
        assert.equal(calls.length, 1);

        // At 60s retry interval: retried and succeeds (no force because endpoint was not recorded yet).
        shouldFail = false;
        now += 30_000;
        await fireStart();
        assert.equal(calls.length, 2);
        assert.equal(calls[1]?.force, undefined);

        // Within 5m TTL after success: skipped.
        now += 60_000;
        await fireStart();
        assert.equal(calls.length, 2);

        // After 5m TTL: refreshes again.
        now += MAGPIE_CATALOG_TTL_MS;
        await fireStart();
        assert.equal(calls.length, 3);
        assert.equal(calls[2]?.force, undefined);

        // Endpoint change from previously recorded endpoint triggers force refresh immediately.
        process.env[endpointEnvironment] = "https://other.example.test";
        process.env[apiKeyEnvironment] = "other-key";
        await fireStart();
        assert.equal(calls.length, 4);
        assert.equal(calls[3]?.force, true);
    } finally {
        harness.shutdown();
        Date.now = originalNow;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry session_shutdown aborts in-flight refresh", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-shutdown-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );

        let capturedSignal: AbortSignal | undefined;
        const started = deferred();
        const ctx = {
            hasUI: true,
            ui: {
                notify: () => assert.fail("aborted refresh must not notify"),
                setStatus: () => undefined,
                setWidget: () => undefined,
            },
            sessionManager: { getSessionId: () => "session-1" },
            modelRegistry: {
                find: () => undefined,
                refresh(options: CapturedRefreshOptions) {
                    capturedSignal = options.signal;
                    started.resolve();
                    return new Promise(() => undefined);
                },
            },
        } as unknown as ExtensionContext;

        for (const handler of harness.handlers.get("session_start") ?? []) {
            handler({}, ctx);
        }
        await started.promise;
        assert.ok(capturedSignal instanceof AbortSignal);
        assert.equal(capturedSignal.aborted, false);

        harness.shutdown();
        assert.equal(capturedSignal.aborted, true);
    } finally {
        harness.shutdown();
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry ignores corrupt stored model baseUrl and filters overridden gateway models", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-corrupt-url-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const harness = createHarness();
    try {
        const provider = harness.providers.find((candidate) => candidate.id === MAGPIE_PROVIDER_ID);
        assert.ok(provider?.refreshModels);

        const validModel = {
            type: "chat" as const,
            id: "remote/valid",
            name: "Valid",
            api: "openai-responses" as const,
            provider: MAGPIE_PROVIDER_ID,
            baseUrl: "https://gateway-a.example.test/v1",
            input: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: false,
            contextWindow: 1_000,
            maxTokens: 100,
            tools: true,
        };
        const corruptModel = { ...validModel, id: "remote/corrupt", baseUrl: "not-a-valid-url" };

        await provider.refreshModels({
            allowNetwork: false,
            signal: new AbortController().signal,
            credential: {
                type: "api_key",
                key: "stored-key",
                env: { MAGPIE_GATEWAY_URL: "https://gateway-a.example.test" },
            },
            stored: { models: [corruptModel, validModel] },
            publish: async (value) => {
                value.update?.();
                return true;
            },
        });
        assert.deepEqual(
            provider.getModels().map((m) => m.id),
            ["remote/valid"],
        );

        // On a fresh provider with no in-memory models, overriding MAGPIE_GATEWAY_URL to gateway B
        // without an API key does not restore gateway A models and skips publishing.
        const freshHarness = createHarness();
        const freshProvider = freshHarness.providers.find(
            (candidate) => candidate.id === MAGPIE_PROVIDER_ID,
        );
        assert.ok(freshProvider?.refreshModels);
        process.env[endpointEnvironment] = "https://gateway-b.example.test";
        let published = false;
        try {
            await freshProvider.refreshModels({
                allowNetwork: false,
                signal: new AbortController().signal,
                credential: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway-a.example.test" },
                },
                stored: { models: [validModel] },
                publish: async () => {
                    published = true;
                    return true;
                },
            });
            assert.equal(published, false);
        } finally {
            freshHarness.shutdown();
        }
    } finally {
        harness.shutdown();
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry compaction sends built-in summary before history and rebuilds incompatible V2", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-compaction-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    let captured:
        | {
              url: URL;
              body: {
                  model: string;
                  input: Array<{ role: string; content: string }>;
              };
              authorization: string;
          }
        | undefined;

    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];
    globalThis.fetch = (async (input, init) => {
        fetchCount += 1;
        const url = new URL(input instanceof URL ? input.toString() : String(input));
        captured = {
            url,
            body: JSON.parse(String(init?.body)) as {
                model: string;
                input: Array<{ role: string; content: string }>;
            },
            authorization: String(new Headers(init?.headers).get("Authorization")),
        };
        return new Response(
            JSON.stringify({
                output: [
                    {
                        type: "compaction",
                        encrypted_content: "opaque-new",
                        summary: "Remote compaction summary",
                    },
                ],
                usage: {
                    input_tokens: 10,
                    output_tokens: 2,
                    total_tokens: 12,
                },
            }),
            { status: 200 },
        );
    }) as typeof fetch;

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-compaction-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({ remoteCompaction: { models: ["codex/*"] } }),
        );

        const compact = harness.handlers.get("session_before_compact")?.[0];
        assert.ok(compact, "entry did not register session_before_compact");

        const model = {
            id: "codex/gpt-6-luna",
            name: "GPT 6 Luna",
            provider: MAGPIE_PROVIDER_ID,
            api: "openai-responses",
            baseUrl: "https://gateway.example.test/v1",
            input: ["text"],
            reasoning: false,
            tools: true,
            contextWindow: 1_000,
            maxTokens: 100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        } as unknown as Model<"openai-responses">;
        const context = {
            model,
            sessionManager: { getSessionId: () => "session-1" },
        } as unknown as ExtensionContext;
        const user = (text: string) => ({ role: "user", content: text, timestamp: 1 });
        const firstEvent = {
            type: "session_before_compact",
            preparation: {
                firstKeptEntryId: "kept",
                messagesToSummarize: [user("history fact")],
                turnPrefixMessages: [],
                isSplitTurn: false,
                tokensBefore: 100,
                fileOps: { read: new Set(), edited: new Set(), written: new Set() },
                settings: { enabled: true, reserveTokens: 10, keepRecentTokens: 20 },
            },
            branchEntries: [
                {
                    id: "root",
                    parentId: null,
                    timestamp: new Date(0).toISOString(),
                    type: "message",
                    message: user("older fact"),
                },
                {
                    id: "kept",
                    parentId: null,
                    timestamp: new Date(0).toISOString(),
                    type: "message",
                    message: user("history fact"),
                },
                {
                    id: "old",
                    parentId: null,
                    timestamp: new Date(0).toISOString(),
                    type: "compaction",
                    summary: "Pi built-in facts",
                    firstKeptEntryId: "kept",
                    tokensBefore: 50,
                },
            ],
            customInstructions: "focus on facts",
            reason: "manual",
            willRetry: false,
            signal: new AbortController().signal,
        };

        const accepted = (await compact(firstEvent, context)) as {
            compaction?: { details?: { checkpoint?: { encrypted_content?: string } } };
        };
        assert.equal(fetchCount, 1);
        assert.equal(captured?.url.pathname, "/v1/responses");
        assert.equal(captured?.authorization, "Bearer stored-compaction-key");
        assert.equal(captured?.body.model, "codex/gpt-6-luna");
        const input = captured?.body.input;
        assert.equal(input[0]?.role, "user");
        assert.equal(
            input[0]?.content,
            [
                "The conversation history before this point was compacted into the following summary:",
                "",
                "<summary>",
                "Pi built-in facts",
                "</summary>",
            ].join("\n"),
        );
        assert.equal(JSON.stringify(input[1]).includes("history fact"), true);
        assert.deepEqual(input.at(-1), { type: "compaction_trigger" });
        assert.equal(accepted?.compaction?.details?.checkpoint?.encrypted_content, "opaque-new");

        const changedModel = {
            ...model,
            baseUrl: "https://changed.example.test/v1",
        };
        const changedContext = {
            model: changedModel,
            sessionManager: { getSessionId: () => "session-1" },
        } as unknown as ExtensionContext;
        const oldDetails = {
            format: "magpie-remote-compaction",
            checkpoint: { type: "compaction", encrypted_content: "opaque-old" },
            endpoint: "https://gateway.example.test",
            model: "codex/gpt-6-luna",
            sessionId: "session-1",
            historyBoundaryEntryId: "early",
            tokensBefore: 10,
        };
        const early = user("early fact");
        const current = user("current fact");
        const recoveryEvent = {
            type: "session_before_compact",
            preparation: {
                firstKeptEntryId: "cut",
                messagesToSummarize: [current],
                turnPrefixMessages: [],
                isSplitTurn: false,
                tokensBefore: 100,
                fileOps: { read: new Set(), edited: new Set(), written: new Set() },
                settings: { enabled: true, reserveTokens: 10, keepRecentTokens: 20 },
                previousSummary: "Remote compaction completed",
            },
            branchEntries: [
                {
                    id: "early",
                    parentId: null,
                    timestamp: new Date(0).toISOString(),
                    type: "message",
                    message: early,
                },
                {
                    id: "old",
                    parentId: null,
                    timestamp: new Date(0).toISOString(),
                    type: "compaction",
                    summary: "Remote compaction completed",
                    firstKeptEntryId: "current",
                    tokensBefore: 50,
                    details: oldDetails,
                },
                {
                    id: "current",
                    parentId: null,
                    timestamp: new Date(0).toISOString(),
                    type: "message",
                    message: current,
                },
                {
                    id: "cut",
                    parentId: null,
                    timestamp: new Date(0).toISOString(),
                    type: "message",
                    message: user("retained fact"),
                },
            ],
            reason: "manual",
            willRetry: false,
            signal: new AbortController().signal,
        };

        assert.equal(await compact(recoveryEvent, changedContext), undefined);
        assert.equal(fetchCount, 1);
        assert.deepEqual(recoveryEvent.preparation.messagesToSummarize, [early, current]);
        assert.equal(recoveryEvent.preparation.previousSummary, undefined);

        // Switching off magpie to another provider still triggers fallback recovery.
        const otherProviderEvent = structuredClone(recoveryEvent);
        otherProviderEvent.preparation.messagesToSummarize = [current];
        otherProviderEvent.preparation.previousSummary = "Remote compaction completed";
        const otherProviderContext = {
            model: {
                id: "other/model",
                provider: "other",
                baseUrl: "https://other.example.test/v1",
            },
            sessionManager: { getSessionId: () => "session-1" },
        } as unknown as ExtensionContext;
        assert.equal(await compact(otherProviderEvent, otherProviderContext), undefined);
        assert.equal(fetchCount, 1);
        assert.deepEqual(otherProviderEvent.preparation.messagesToSummarize, [early, current]);
        assert.equal(otherProviderEvent.preparation.previousSummary, undefined);
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry rebuilds raw context when an incompatible V2 checkpoint exists", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-context-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
        throw new Error("context restoration must not make network requests");
    }) as typeof fetch;

    const harness = createHarness();
    try {
        process.env[agentDirectoryEnvironment] = agentDir;
        const restore = harness.handlers.get("context_with_system")?.[0];
        assert.ok(restore, "entry did not register context_with_system");

        const early = userMessage("early fact", 1);
        const retained = userMessage("retained fact", 2);
        const current = userMessage("current fact", 3);
        const context = {
            model: {
                id: "other/model",
                provider: "other",
                baseUrl: "https://other.example.test/v1",
            },
            sessionManager: {
                getSessionId: () => "session-1",
                getBranch: () => branchEntries(retained, current),
            },
        } as unknown as ExtensionContext;
        const event = {
            type: "context_with_system",
            messages: [
                { role: "system", content: "system", timestamp: 0 },
                {
                    role: "compactionSummary",
                    summary: "Remote compaction completed",
                    tokensBefore: 10,
                    timestamp: 1,
                },
                retained,
                current,
            ],
        };
        const originalMessages = structuredClone(event.messages);

        const restored = (await restore(event, context)) as
            | { messages?: AgentMessage[] }
            | undefined;
        assert.deepEqual(restored?.messages, [
            { role: "system", content: "system", timestamp: 0 },
            early,
            {
                role: "assistant",
                content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
                timestamp: 2,
            },
            {
                role: "toolResult",
                content: [{ type: "text", text: "result" }],
                toolCallId: "call",
                toolName: "read",
                isError: false,
                timestamp: 3,
            },
            retained,
            current,
        ]);
        assert.deepEqual(event.messages, originalMessages);
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }

    function branchEntries(retained: AgentMessage, current: AgentMessage): SessionEntry[] {
        const assistant = {
            role: "assistant",
            content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
            timestamp: 2,
        } as AgentMessage;
        const result = {
            role: "toolResult",
            content: [{ type: "text", text: "result" }],
            toolCallId: "call",
            toolName: "read",
            isError: false,
            timestamp: 3,
        } as AgentMessage;
        return [
            messageEntry("early", userMessage("early fact", 1)),
            messageEntry("call", assistant),
            messageEntry("result", result),
            messageEntry("kept", retained),
            {
                id: "old",
                parentId: null,
                timestamp: new Date(0).toISOString(),
                type: "compaction",
                summary: "Remote compaction completed",
                firstKeptEntryId: "kept",
                tokensBefore: 50,
                details: structuredClone(incompatibleCheckpointDetails),
            },
            messageEntry("current", current),
        ];
    }
});

test("entry reports unsafe V2 restoration and short-circuits stream and streamSimple", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-unsafe-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error("unsafe context restoration must not make network requests");
    }) as typeof fetch;

    const harness = createHarness();
    try {
        process.env[agentDirectoryEnvironment] = agentDir;
        const restore = harness.handlers.get("context_with_system")?.[0];
        assert.ok(restore, "entry did not register context_with_system");
        const provider = harness.providers[0];
        assert.ok(provider);

        const agentAbort = new AbortController();
        let abortCalls = 0;
        const model = {
            id: "codex/gpt-6-luna",
            name: "GPT 6 Luna",
            provider: MAGPIE_PROVIDER_ID,
            api: "openai-responses",
            baseUrl: "https://changed.example.test/v1",
            input: ["text"],
            reasoning: false,
            tools: true,
            contextWindow: 1_000,
            maxTokens: 100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        } as unknown as Model<"openai-responses">;
        const context = {
            model,
            sessionManager: {
                getSessionId: () => "session-1",
                getBranch: () => [
                    messageEntry("early", {
                        role: "assistant",
                        content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
                        timestamp: 1,
                    } as AgentMessage),
                    {
                        id: "old",
                        parentId: null,
                        timestamp: new Date(0).toISOString(),
                        type: "compaction",
                        summary: "Remote compaction completed",
                        firstKeptEntryId: "kept",
                        tokensBefore: 50,
                        details: structuredClone(incompatibleCheckpointDetails),
                    },
                    messageEntry("kept", userMessage("retained fact", 2)),
                ],
            },
            signal: agentAbort.signal,
            abort: () => {
                abortCalls += 1;
                agentAbort.abort();
            },
        } as unknown as ExtensionContext;

        await assert.rejects(async () => {
            await restore(
                {
                    type: "context_with_system",
                    messages: [userMessage("retained fact", 2)],
                },
                context,
            );
        }, /cannot be safely recovered/);
        assert.equal(agentAbort.signal.aborted, true);
        assert.equal(abortCalls, 1);

        // Even if the runtime swallows the throw, stream and streamSimple must return an error stream.
        const streamRes = await provider
            .stream(model, { messages: [userMessage("hi", 3)] } as TranscriptContext, {
                apiKey: "unused",
                sessionId: "session-1",
            })
            .result();
        assert.equal(streamRes.stopReason, "error");
        assert.match(streamRes.errorMessage ?? "", /cannot be safely recovered/);

        const simpleRes = await provider
            .streamSimple(model, { messages: [userMessage("hi", 3)] } as TranscriptContext, {
                apiKey: "unused",
                sessionId: "session-1",
            })
            .result();
        assert.equal(simpleRes.stopReason, "error");
        assert.match(simpleRes.errorMessage ?? "", /cannot be safely recovered/);
        assert.equal(fetchCalls, 0);
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry preserves checkpoint replay when magpie.json is invalid and omits it for other sessions", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-session-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalFetch = globalThis.fetch;
    const payloads: Array<{ input?: unknown; tools?: unknown }> = [];

    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];
    globalThis.fetch = (async () =>
        new Response("unrelated session", { status: 500 })) as typeof fetch;

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "session-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({ remoteCompaction: { models: ["codex/*"] } }),
        );
        const restore = harness.handlers.get("context_with_system")?.[0];
        assert.ok(restore, "entry did not register context_with_system");

        const retained = userMessage("retained fact", 2);
        const details = structuredClone(incompatibleCheckpointDetails);
        const model = {
            id: "codex/gpt-6-luna",
            name: "GPT 6 Luna",
            provider: MAGPIE_PROVIDER_ID,
            api: "openai-responses",
            baseUrl: "https://gateway.example.test/v1",
            input: ["text"],
            reasoning: false,
            tools: true,
            contextWindow: 1_000,
            maxTokens: 100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        } as unknown as Model<"openai-responses">;
        const context = {
            model,
            sessionManager: {
                getSessionId: () => "session-1",
                getBranch: () => [
                    messageEntry("kept", retained),
                    {
                        id: "old",
                        parentId: null,
                        timestamp: new Date(0).toISOString(),
                        type: "compaction",
                        summary: "Remote compaction completed",
                        firstKeptEntryId: "kept",
                        tokensBefore: 50,
                        details,
                    },
                ],
            },
        } as unknown as ExtensionContext;
        const restored = (await restore(
            {
                type: "context_with_system",
                messages: [
                    { role: "system", content: "system", timestamp: 0 },
                    {
                        role: "compactionSummary",
                        summary: "Remote compaction completed",
                        tokensBefore: 50,
                        timestamp: 1,
                    },
                    retained,
                ],
            },
            context,
        )) as { messages?: AgentMessage[] } | undefined;
        assert.deepEqual(restored?.messages, [
            { role: "system", content: "system", timestamp: 0 },
            retained,
        ]);

        const provider = harness.providers[0];
        assert.ok(provider, "entry did not register provider");

        // Different session omits checkpoint.
        await provider
            .streamSimple(model, { messages: [retained] } as TranscriptContext, {
                apiKey: "session-key",
                sessionId: "other-session",
                fetch: async () => new Response("unrelated session", { status: 500 }),
                onPayload: (payload) => {
                    payloads.push(payload as { input?: unknown; tools?: unknown });
                    return undefined;
                },
            })
            .result();
        assert.equal(JSON.stringify(payloads[0]?.input).includes("opaque-old"), false);
        assert.equal(JSON.stringify(payloads[0]?.input).includes("retained fact"), true);

        // Corrupt magpie.json disables translateWebSearchTool WITHOUT dropping checkpoint replay.
        await writeFile(join(agentDir, "magpie.json"), "{invalid json");
        await provider
            .streamSimple(model, makeTranscriptContext([retained], [webSearchToolDeclaration()]), {
                apiKey: "session-key",
                sessionId: "session-1",
                fetch: async () => new Response("same session", { status: 500 }),
                onPayload: (payload) => {
                    payloads.push(payload as { input?: unknown; tools?: unknown });
                    return undefined;
                },
            })
            .result();
        assert.equal(JSON.stringify(payloads[1]?.input).includes("opaque-old"), true);
        assert.equal(JSON.stringify(payloads[1]?.input).includes("retained fact"), true);
        const corruptTools = payloads[1]?.tools as Array<{ type?: string; name?: string }>;
        assert.equal(corruptTools.length, 1);
        assert.equal(corruptTools[0]?.type, "function");
        assert.equal(corruptTools[0]?.name, "web_search");

        // Replaying an existing checkpoint in context_with_system works even when magpie.json is
        // invalid JSON or no longer matches remoteCompaction.models.
        for (const configContents of [
            "{invalid json",
            JSON.stringify({ remoteCompaction: { models: ["other/*"] } }),
        ]) {
            await writeFile(join(agentDir, "magpie.json"), configContents);
            const replayed = (await restore(
                {
                    type: "context_with_system",
                    messages: [
                        { role: "system", content: "system", timestamp: 0 },
                        {
                            role: "compactionSummary",
                            summary: "Remote compaction completed",
                            tokensBefore: 50,
                            timestamp: 1,
                        },
                        retained,
                    ],
                },
                context,
            )) as { messages?: AgentMessage[] } | undefined;
            assert.deepEqual(replayed?.messages, [
                { role: "system", content: "system", timestamp: 0 },
                retained,
            ]);
            const replayPayloads: Array<{ input?: unknown }> = [];
            await provider
                .streamSimple(model, makeTranscriptContext([retained]), {
                    apiKey: "session-key",
                    sessionId: "session-1",
                    fetch: async () => new Response("same session", { status: 500 }),
                    onPayload: (payload) => {
                        replayPayloads.push(payload as { input?: unknown });
                        return undefined;
                    },
                })
                .result();
            assert.equal(JSON.stringify(replayPayloads[0]?.input).includes("opaque-old"), true);
        }
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry refresh timeout notifies warning and backs off by retry interval", async (t) => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-timeout-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalNow = Date.now;
    let now = 2_000_000;
    Date.now = () => now;
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );

        t.mock.timers.enable({ apis: ["setTimeout"] });
        const calls: CapturedRefreshOptions[] = [];
        const notifications: string[] = [];
        const ctx = {
            hasUI: true,
            ui: {
                notify: (message: string) => notifications.push(message),
                setStatus: () => undefined,
                setWidget: () => undefined,
            },
            sessionManager: { getSessionId: () => "session-1" },
            modelRegistry: {
                find: () => undefined,
                refresh(options: CapturedRefreshOptions) {
                    calls.push(options);
                    if (calls.length === 1) {
                        return new Promise((resolve) => {
                            options.signal?.addEventListener("abort", () => {
                                resolve({ aborted: true, errors: new Map() });
                            });
                        });
                    }
                    return Promise.resolve({ aborted: false, errors: new Map() });
                },
            },
        } as unknown as ExtensionContext;

        const fireStart = async () => {
            for (const handler of harness.handlers.get("session_start") ?? []) {
                handler({}, ctx);
            }
            await new Promise((resolve) => setImmediate(resolve));
        };

        for (const handler of harness.handlers.get("session_start") ?? []) {
            handler({}, ctx);
        }
        assert.equal(calls.length, 1);
        t.mock.timers.tick(15_000);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(notifications.length, 1);
        assert.match(notifications[0] ?? "", /timed out/i);

        // Before 60s retry interval: skipped (proves backoff was scheduled, not silent "aborted").
        now += 30_000;
        await fireStart();
        assert.equal(calls.length, 1);

        // At 60s retry interval: retried and succeeds.
        now += 30_000;
        await fireStart();
        assert.equal(calls.length, 2);
    } finally {
        harness.shutdown();
        Date.now = originalNow;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry session_start followed synchronously by session_shutdown does not notify or mutate schedule", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-sync-shutdown-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalNow = Date.now;
    let now = 3_000_000;
    Date.now = () => now;
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );

        const calls: CapturedRefreshOptions[] = [];
        const notifications: string[] = [];
        let resolveFirst!: () => void;
        const ctx = {
            hasUI: true,
            ui: {
                notify: (message: string) => notifications.push(message),
                setStatus: () => undefined,
                setWidget: () => undefined,
            },
            sessionManager: { getSessionId: () => "session-1" },
            modelRegistry: {
                find: () => undefined,
                refresh(options: CapturedRefreshOptions) {
                    calls.push(options);
                    if (calls.length === 1) {
                        return new Promise((resolve) => {
                            resolveFirst = () => resolve({ aborted: false, errors: new Map() });
                        });
                    }
                    return Promise.resolve({ aborted: false, errors: new Map() });
                },
            },
        } as unknown as ExtensionContext;

        // Start and immediately shut down synchronously.
        for (const handler of harness.handlers.get("session_start") ?? []) {
            handler({}, ctx);
        }
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.signal?.aborted, false);
        harness.shutdown();
        assert.equal(calls[0]?.signal?.aborted, true);

        // Even if the aborted refresh resolves as "ok", it must not notify or record endpoint/schedule.
        resolveFirst();
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(notifications.length, 0);

        // Next session_start runs immediately without force (schedule was not mutated).
        now += 1_000;
        for (const handler of harness.handlers.get("session_start") ?? []) {
            handler({}, ctx);
        }
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(calls.length, 2);
        assert.equal(calls[1]?.force, undefined);
    } finally {
        harness.shutdown();
        Date.now = originalNow;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry evicts stale in-memory models when MAGPIE_GATEWAY_URL switches without API key", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-evict-stale-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const harness = createHarness();
    try {
        const provider = harness.providers.find((candidate) => candidate.id === MAGPIE_PROVIDER_ID);
        assert.ok(provider?.refreshModels);

        const gatewayAModel = {
            type: "chat" as const,
            id: "remote/gateway-a",
            name: "Gateway A",
            api: "openai-responses" as const,
            provider: MAGPIE_PROVIDER_ID,
            baseUrl: "https://gateway-a.example.test/v1",
            input: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: false,
            contextWindow: 1_000,
            maxTokens: 100,
            tools: true,
        };

        // Populate in-memory models for gateway A.
        await provider.refreshModels({
            allowNetwork: false,
            signal: new AbortController().signal,
            credential: {
                type: "api_key",
                key: "stored-key",
                env: { MAGPIE_GATEWAY_URL: "https://gateway-a.example.test" },
            },
            stored: { models: [gatewayAModel] },
            publish: async (value) => {
                value.update?.();
                return true;
            },
        });
        assert.deepEqual(
            provider.getModels().map((m) => m.id),
            ["remote/gateway-a"],
        );

        // Switch MAGPIE_GATEWAY_URL to gateway B without API key: stale gateway A models are evicted.
        process.env[endpointEnvironment] = "https://gateway-b.example.test";
        let published = false;
        await provider.refreshModels({
            allowNetwork: false,
            signal: new AbortController().signal,
            credential: {
                type: "api_key",
                key: "stored-key",
                env: { MAGPIE_GATEWAY_URL: "https://gateway-a.example.test" },
            },
            stored: { models: [gatewayAModel] },
            publish: async (value) => {
                published = true;
                value.update?.();
                return true;
            },
        });
        assert.equal(published, true);
        assert.deepEqual(provider.getModels(), []);
    } finally {
        harness.shutdown();
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry keeps canPersist true when MAGPIE_GATEWAY_URL matches stored normalized endpoint", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-norm-persist-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalFetch = globalThis.fetch;
    process.env[agentDirectoryEnvironment] = agentDir;
    process.env[endpointEnvironment] = "https://gateway.example.test/v1/";
    delete process.env[apiKeyEnvironment];
    globalThis.fetch = (async (input) => {
        const url = new URL(input instanceof URL ? input.toString() : String(input));
        const payload =
            url.pathname === "/v1/models"
                ? {
                      data: [
                          {
                              id: "remote/norm",
                              display_name: "Normalized",
                              context_window: 1_000,
                              max_output_tokens: 100,
                              modalities: { input: ["text"] },
                              pricing: { prompt: "0", completion: "0", input_cache_read: "0" },
                              reasoning: false,
                              tool_call: true,
                          },
                      ],
                  }
                : {};
        return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );

        const provider = harness.providers.find((candidate) => candidate.id === MAGPIE_PROVIDER_ID);
        assert.ok(provider?.refreshModels);

        let publication: { persist?: { source?: string } } | undefined;
        await provider.refreshModels({
            allowNetwork: true,
            signal: new AbortController().signal,
            credential: {
                type: "api_key",
                key: "stored-key",
                env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
            },
            publish: async (value) => {
                publication = value as { persist?: { source?: string } };
                value.update?.();
                return true;
            },
        });
        assert.equal(publication?.persist?.source, "https://gateway.example.test");
        const modelsJson = (await readJson(join(agentDir, "models.json"))) as {
            providers?: { magpie?: { models?: Array<{ id?: string }> } };
        };
        assert.equal(modelsJson.providers?.magpie?.models?.[0]?.id, "remote/norm");
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry model_select clears checkpointStates for the active session", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-model-select-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalFetch = globalThis.fetch;
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];
    globalThis.fetch = (async () => new Response("no network", { status: 500 })) as typeof fetch;

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "session-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({ remoteCompaction: { models: ["codex/*"] } }),
        );
        const restore = harness.handlers.get("context_with_system")?.[0];
        const modelSelectHandlers = harness.handlers.get("model_select") ?? [];
        assert.ok(restore);
        assert.ok(modelSelectHandlers.length > 0);
        const provider = harness.providers[0];
        assert.ok(provider);

        const retained = userMessage("retained fact", 2);
        const model = {
            id: "codex/gpt-6-luna",
            name: "GPT 6 Luna",
            provider: MAGPIE_PROVIDER_ID,
            api: "openai-responses",
            baseUrl: "https://gateway.example.test/v1",
            input: ["text"],
            reasoning: false,
            tools: true,
            contextWindow: 1_000,
            maxTokens: 100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        } as unknown as Model<"openai-responses">;
        const ctx = {
            model,
            modelRegistry: {
                find: () => undefined,
            },
            sessionManager: {
                getSessionId: () => "session-1",
                getBranch: () => [
                    messageEntry("kept", retained),
                    {
                        id: "old",
                        parentId: null,
                        timestamp: new Date(0).toISOString(),
                        type: "compaction",
                        summary: "Remote compaction completed",
                        firstKeptEntryId: "kept",
                        tokensBefore: 50,
                        details: structuredClone(incompatibleCheckpointDetails),
                    },
                ],
            },
        } as unknown as ExtensionContext;

        await restore(
            {
                type: "context_with_system",
                messages: [
                    { role: "system", content: "system", timestamp: 0 },
                    {
                        role: "compactionSummary",
                        summary: "Remote compaction completed",
                        tokensBefore: 50,
                        timestamp: 1,
                    },
                    retained,
                ],
            },
            ctx,
        );

        for (const handler of modelSelectHandlers) {
            handler({}, ctx);
        }

        const payloads: Array<{ input?: unknown }> = [];
        await provider
            .streamSimple(model, { messages: [retained] } as TranscriptContext, {
                apiKey: "session-key",
                sessionId: "session-1",
                fetch: async () => new Response("after select", { status: 500 }),
                onPayload: (payload) => {
                    payloads.push(payload as { input?: unknown });
                    return undefined;
                },
            })
            .result();
        assert.equal(JSON.stringify(payloads[0]?.input).includes("opaque-old"), false);
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry surfaces syncModelsJson failure as warning and preserves published catalog", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-sync-warn-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalFetch = globalThis.fetch;
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];
    globalThis.fetch = (async (input) => {
        const url = new URL(input instanceof URL ? input.toString() : String(input));
        const payload =
            url.pathname === "/v1/models"
                ? {
                      data: [
                          {
                              id: "remote/kept",
                              display_name: "Kept",
                              context_window: 1_000,
                              max_output_tokens: 100,
                              modalities: { input: ["text"] },
                              pricing: { prompt: "0", completion: "0", input_cache_read: "0" },
                              reasoning: false,
                              tool_call: false,
                          },
                      ],
                  }
                : {};
        return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );
        // Make models.json invalid JSON so syncModelsJson fails cleanly without aborting.
        await writeFile(join(agentDir, "models.json"), "{invalid json");

        const provider = harness.providers.find((candidate) => candidate.id === MAGPIE_PROVIDER_ID);
        assert.ok(provider?.refreshModels);

        const notifications: string[] = [];
        const refreshCompleted = deferred();
        const ctx = {
            hasUI: true,
            ui: {
                notify: (message: string) => notifications.push(message),
                setStatus: () => undefined,
                setWidget: () => undefined,
            },
            sessionManager: { getSessionId: () => "session-1" },
            modelRegistry: {
                find: () => undefined,
                async refresh() {
                    try {
                        await provider.refreshModels?.({
                            allowNetwork: true,
                            signal: new AbortController().signal,
                            credential: {
                                type: "api_key",
                                key: "stored-key",
                                env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                            },
                            publish: async (value) => {
                                value.update?.();
                                return true;
                            },
                        });
                        return { aborted: false, errors: new Map() };
                    } finally {
                        refreshCompleted.resolve();
                    }
                },
            },
        } as unknown as ExtensionContext;

        for (const handler of harness.handlers.get("session_start") ?? []) {
            handler({}, ctx);
        }
        await refreshCompleted.promise;

        assert.deepEqual(
            provider.getModels().map((m) => m.id),
            ["remote/kept"],
        );
        assert.equal(notifications.length, 1);
        assert.match(notifications[0] ?? "", /Could not sync Magpie models\.json:/);

        // Also verify tools: false suppresses native web_search translation.
        const payloads: Array<{ tools?: unknown }> = [];
        await provider
            .streamSimple(
                provider.getModels()[0] as Model<"openai-responses">,
                makeTranscriptContext([userMessage("hello", 1)], [webSearchToolDeclaration()]),
                {
                    apiKey: "stored-key",
                    maxRetries: 0,
                    fetch: async () => new Response("no network", { status: 500 }),
                    onPayload: (payload) => {
                        payloads.push(payload as { tools?: unknown });
                        return undefined;
                    },
                },
            )
            .result();
        const noToolsPayload = payloads[0]?.tools as Array<{ type?: string; name?: string }>;
        assert.equal(noToolsPayload.length, 1);
        assert.equal(noToolsPayload[0]?.type, "function");
        assert.equal(noToolsPayload[0]?.name, "web_search");
    } finally {
        harness.shutdown();
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry refreshModels succeeds in-memory with env overrides when auth.json is corrupt", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-corrupt-auth-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    const originalFetch = globalThis.fetch;

    process.env[agentDirectoryEnvironment] = agentDir;
    process.env[endpointEnvironment] = "https://runtime.example.test";
    process.env[apiKeyEnvironment] = "runtime-key";
    globalThis.fetch = (async (input, init) => {
        const url = new URL(input instanceof URL ? input.toString() : String(input));
        assert.equal(url.origin, "https://runtime.example.test");
        assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer runtime-key");
        const payload =
            url.pathname === "/v1/models"
                ? {
                      data: [
                          {
                              id: "remote/runtime",
                              display_name: "Runtime Model",
                              context_window: 1_000,
                              max_output_tokens: 100,
                              modalities: { input: ["text"] },
                              pricing: {
                                  prompt: "0",
                                  completion: "0",
                                  input_cache_read: "0",
                              },
                              reasoning: false,
                              tool_call: true,
                          },
                      ],
                  }
                : {};
        return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;

    const corruptCases = [
        "{invalid json",
        JSON.stringify({
            [MAGPIE_PROVIDER_ID]: {
                type: "api_key",
                key: "stored-key",
                env: { MAGPIE_GATEWAY_URL: "ftp://invalid.example.test" },
            },
        }),
    ];

    try {
        await mkdir(agentDir, { recursive: true });
        for (const contents of corruptCases) {
            await writeFile(join(agentDir, "auth.json"), contents);
            const harness = createHarness();
            try {
                const provider = harness.providers.find(
                    (candidate) => candidate.id === MAGPIE_PROVIDER_ID,
                );
                assert.ok(provider?.refreshModels);

                let publication: unknown;
                await provider.refreshModels({
                    allowNetwork: true,
                    signal: new AbortController().signal,
                    force: true,
                    publish: async (value) => {
                        publication = value;
                        value.update?.();
                        return true;
                    },
                });

                assert.deepEqual(
                    provider.getModels().map((m) => m.id),
                    ["remote/runtime"],
                );
                assert.ok(typeof publication === "object" && publication !== null);
                assert.equal("persist" in publication, false);
                await assert.rejects(readFile(join(agentDir, "models.json"), "utf8"), {
                    code: "ENOENT",
                });
            } finally {
                harness.shutdown();
            }
        }
    } finally {
        globalThis.fetch = originalFetch;
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry preserves catalog tools and supportsSearchTool when Pi strips Model objects", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-stripped-caps-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const harness = createHarness();
    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );

        const baseModel = {
            type: "chat" as const,
            api: "openai-responses" as const,
            provider: MAGPIE_PROVIDER_ID,
            baseUrl: "https://gateway.example.test/v1",
            input: ["text" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: false,
            contextWindow: 1_000,
            maxTokens: 100,
        };
        const catalogModels = [
            {
                ...baseModel,
                id: "codex/search-ok",
                name: "Search OK",
                tools: true,
                supportsSearchTool: true,
            },
            {
                ...baseModel,
                id: "codex/no-tools",
                name: "No Tools",
                tools: false,
            },
            {
                ...baseModel,
                id: "codex/no-search",
                name: "No Search",
                tools: true,
                supportsSearchTool: false,
            },
        ];

        // Simulate Pi 1.12.0 constructing stripped Model objects from models.json.
        const strippedById = new Map<string, Model<"openai-responses">>(
            catalogModels.map((model) => [
                model.id,
                { ...baseModel, id: model.id, name: model.name },
            ]),
        );

        const provider = harness.providers.find((candidate) => candidate.id === MAGPIE_PROVIDER_ID);
        assert.ok(provider?.refreshModels);

        // Restore full capabilities from models-store.json (context.stored.models).
        await provider.refreshModels({
            allowNetwork: false,
            signal: new AbortController().signal,
            credential: {
                type: "api_key",
                key: "stored-key",
                env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
            },
            stored: { models: catalogModels },
            publish: async (value) => {
                value.update?.();
                return true;
            },
        });

        const makeContext = (modelId: string) =>
            ({
                hasUI: false,
                model: strippedById.get(modelId),
                sessionManager: { getSessionId: () => "session-1" },
                modelRegistry: {
                    find: (providerId: string, id: string) =>
                        providerId === MAGPIE_PROVIDER_ID ? strippedById.get(id) : undefined,
                    refresh: async () => ({ aborted: false, errors: new Map() }),
                },
            }) as unknown as ExtensionContext;

        const syncTools = (modelId: string) => {
            const ctx = makeContext(modelId);
            for (const handler of harness.handlers.get("before_agent_start") ?? []) {
                handler({}, ctx);
            }
        };

        // mode: "tool" activates web_search when catalog has tools: true & supportsSearchTool: true
        // even though ctx.model and ctx.modelRegistry.find return stripped Models.
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({
                webSearch: { enabled: true, mode: "tool", model: "codex/search-ok" },
            }),
        );
        syncTools("codex/search-ok");
        assert.deepEqual(harness.getActiveTools(), ["bash", "web_search"]);

        // mode: "tool" disables web_search when main model has tools: false in catalog.
        syncTools("codex/no-tools");
        assert.deepEqual(harness.getActiveTools(), ["bash"]);

        // mode: "tool" disables web_search when search model has supportsSearchTool: false in catalog.
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({
                webSearch: { enabled: true, mode: "tool", model: "codex/no-search" },
            }),
        );
        syncTools("codex/search-ok");
        assert.deepEqual(harness.getActiveTools(), ["bash"]);

        // mode: "tool" disables web_search when search model has tools: false in catalog.
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({
                webSearch: { enabled: true, mode: "tool", model: "codex/no-tools" },
            }),
        );
        syncTools("codex/search-ok");
        assert.deepEqual(harness.getActiveTools(), ["bash"]);

        // mode: "auto" falls back to tool mode when main model has supportsSearchTool: false
        // and a valid webSearch.model is configured.
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({
                webSearch: { enabled: true, mode: "auto", model: "codex/search-ok" },
            }),
        );
        syncTools("codex/no-search");
        assert.deepEqual(harness.getActiveTools(), ["bash", "web_search"]);

        // Native web_search translation obeys catalog capabilities even when streamSimple
        // receives stripped Models.
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({ webSearch: { enabled: true, mode: "auto" } }),
        );
        const capturedTools = async (modelId: string) => {
            const stripped = strippedById.get(modelId);
            assert.ok(stripped);
            const payloads: Array<{ tools?: unknown; include?: unknown }> = [];
            await provider
                .streamSimple(
                    stripped,
                    makeTranscriptContext([userMessage("hi", 1)], [webSearchToolDeclaration()]),
                    {
                        apiKey: "stored-key",
                        maxRetries: 0,
                        fetch: async () => new Response("no network", { status: 500 }),
                        onPayload: (payload) => {
                            payloads.push(payload as { tools?: unknown; include?: unknown });
                            return undefined;
                        },
                    },
                )
                .result();
            return payloads[0];
        };

        const searchOkPayload = await capturedTools("codex/search-ok");
        assert.deepEqual(searchOkPayload?.tools, [{ type: "web_search" }]);
        assert.deepEqual(searchOkPayload?.include, [
            "web_search_call.results",
            "web_search_call.action.sources",
        ]);

        const noToolsPayload = await capturedTools("codex/no-tools");
        assert.equal(
            (noToolsPayload?.tools as Array<{ type?: string }> | undefined)?.[0]?.type,
            "function",
        );
        assert.equal(noToolsPayload?.include, undefined);

        const noSearchPayload = await capturedTools("codex/no-search");
        assert.equal(
            (noSearchPayload?.tools as Array<{ type?: string }> | undefined)?.[0]?.type,
            "function",
        );
        assert.equal(noSearchPayload?.include, undefined);
    } finally {
        harness.shutdown();
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});

test("entry translates web_search only when owned and declared in request tools", async () => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-magpie-remote-tool-gate-"));
    const agentDir = join(temporaryDirectory, "agent");
    const originalAgentDirectory = process.env[agentDirectoryEnvironment];
    const originalApiKey = process.env[apiKeyEnvironment];
    const originalEndpoint = process.env[endpointEnvironment];
    process.env[agentDirectoryEnvironment] = agentDir;
    delete process.env[apiKeyEnvironment];
    delete process.env[endpointEnvironment];

    const model: Model<"openai-responses"> = {
        id: "codex/search-ok",
        name: "Search OK",
        api: "openai-responses",
        provider: MAGPIE_PROVIDER_ID,
        baseUrl: "https://gateway.example.test/v1",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: 1_000,
        maxTokens: 100,
    };

    const catalogModel = {
        ...model,
        type: "chat" as const,
        tools: true,
        supportsSearchTool: true,
    };

    const seedProvider = async (harness: ReturnType<typeof createHarness>) => {
        const provider = harness.providers.find((candidate) => candidate.id === MAGPIE_PROVIDER_ID);
        assert.ok(provider?.refreshModels);
        await provider.refreshModels({
            allowNetwork: false,
            signal: new AbortController().signal,
            credential: {
                type: "api_key",
                key: "stored-key",
                env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
            },
            stored: { models: [catalogModel] },
            publish: async (value) => {
                value.update?.();
                return true;
            },
        });
        const ctx = {
            hasUI: false,
            model,
            sessionManager: { getSessionId: () => "session-1" },
            modelRegistry: {
                find: () => model,
                refresh: async () => ({ aborted: false, errors: new Map() }),
            },
        } as unknown as ExtensionContext;
        for (const handler of harness.handlers.get("session_start") ?? []) {
            handler({}, ctx);
        }
        return provider;
    };

    const capturePayload = async (provider: RegisteredProvider, tools?: Tool[]) => {
        const payloads: Array<{ tools?: unknown; include?: unknown }> = [];
        await provider
            .streamSimple(model, makeTranscriptContext([userMessage("hi", 1)], tools), {
                apiKey: "stored-key",
                maxRetries: 0,
                fetch: async () => new Response("no network", { status: 500 }),
                onPayload: (payload) => {
                    payloads.push(payload as { tools?: unknown; include?: unknown });
                    return undefined;
                },
            })
            .result();
        return payloads[0];
    };

    try {
        await mkdir(agentDir, { recursive: true });
        await writeFile(
            join(agentDir, "auth.json"),
            JSON.stringify({
                [MAGPIE_PROVIDER_ID]: {
                    type: "api_key",
                    key: "stored-key",
                    env: { MAGPIE_GATEWAY_URL: "https://gateway.example.test" },
                },
            }),
        );
        await writeFile(
            join(agentDir, "magpie.json"),
            JSON.stringify({ webSearch: { enabled: true, mode: "auto" } }),
        );

        const ownedHarness = createHarness();
        try {
            const ownedProvider = await seedProvider(ownedHarness);

            // Owned + mode: "auto" + web_search declared alongside read: translates only web_search.
            const withSearch = await capturePayload(ownedProvider, [
                readToolDeclaration(),
                webSearchToolDeclaration(),
            ]);
            const withSearchTools = withSearch?.tools as Array<{ type?: string; name?: string }>;
            assert.equal(withSearchTools.length, 2);
            assert.equal(withSearchTools[0]?.type, "function");
            assert.equal(withSearchTools[0]?.name, "read");
            assert.deepEqual(withSearchTools[1], { type: "web_search" });
            assert.deepEqual(withSearch?.include, [
                "web_search_call.results",
                "web_search_call.action.sources",
            ]);

            // Toolless requests (omitted or empty tools) are NOT injected with web_search.
            const omittedTools = await capturePayload(ownedProvider);
            assert.equal(omittedTools?.tools, undefined);
            assert.equal(omittedTools?.include, undefined);

            const emptyTools = await capturePayload(ownedProvider, []);
            assert.equal(emptyTools?.tools, undefined);
            assert.equal(emptyTools?.include, undefined);

            // Request with only non-search tools (e.g., read) is NOT injected with web_search.
            const readOnly = await capturePayload(ownedProvider, [readToolDeclaration()]);
            const readOnlyTools = readOnly?.tools as Array<{ type?: string; name?: string }>;
            assert.equal(readOnlyTools.length, 1);
            assert.equal(readOnlyTools[0]?.type, "function");
            assert.equal(readOnlyTools[0]?.name, "read");
            assert.equal(readOnly?.include, undefined);
        } finally {
            ownedHarness.shutdown();
        }

        // Third-party web_search extension (owned === false) prevents native translation.
        const foreignHarness = createHarness({ existingTools: [{ name: "web_search" }] });
        try {
            const foreignProvider = await seedProvider(foreignHarness);
            const foreignPayload = await capturePayload(foreignProvider, [
                webSearchToolDeclaration(),
            ]);
            const foreignTools = foreignPayload?.tools as Array<{ type?: string; name?: string }>;
            assert.equal(foreignTools.length, 1);
            assert.equal(foreignTools[0]?.type, "function");
            assert.equal(foreignTools[0]?.name, "web_search");
            assert.equal(foreignPayload?.include, undefined);
        } finally {
            foreignHarness.shutdown();
        }
    } finally {
        restoreEnv(agentDirectoryEnvironment, originalAgentDirectory);
        restoreEnv(apiKeyEnvironment, originalApiKey);
        restoreEnv(endpointEnvironment, originalEndpoint);
        await rm(temporaryDirectory, { recursive: true, force: true });
    }
});
