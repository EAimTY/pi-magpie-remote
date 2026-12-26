import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { MAGPIE_GATEWAY_URL_ENV } from "../src/config.ts";
import { runWebSearch, WEB_SEARCH_TOOL_NAME } from "../src/search.ts";
import {
    createWebSearchRpcBridge,
    createWebSearchRuntime,
    defaultFindSearchModel,
    type MagpieConfig,
    registerSearchTool,
    syncWebSearchAvailability,
    type WebSearchSourcesEntry,
    webSearchAvailability,
} from "../src/search-extension.ts";

type EventMap = Map<string, Array<(event: unknown, ctx: unknown) => void | Promise<void>>>;
type AppendEntryCall = {
    customType: string;
    data: WebSearchSourcesEntry | undefined;
};
type RegisteredEntryRenderer = (
    entry: { type: "custom"; customType: string; data?: WebSearchSourcesEntry },
    options: { expanded: boolean },
    theme: {
        fg: (color: string, text: string) => string;
        bg: (color: string, text: string) => string;
    },
) => { render: (width: number) => readonly string[] } | undefined;
type RegisteredToolRecord = {
    name: string;
    execute?: (
        toolCallId: string,
        params: { query: string },
        signal: AbortSignal | undefined,
        onUpdate:
            | ((partial: {
                  content: Array<{ type: string; text: string }>;
                  details: unknown;
              }) => void)
            | undefined,
        ctx: ExtensionContext,
    ) => Promise<{
        content: Array<{ type: string; text: string }>;
        details: unknown;
        isError?: boolean;
        usage?: unknown;
    }>;
} & Record<string, unknown>;
type TestContext = ExtensionContext & {
    statuses: Map<string, string | undefined>;
    widgets: Map<string, string[] | undefined>;
    statusUpdates: Array<string | undefined>;
    widgetUpdates: Array<string[] | undefined>;
};
type TestPi = {
    getAllTools(): Array<{ name: string }>;
    registerTool(tool: RegisteredToolRecord): void;
    registerEntryRenderer(customType: string, renderer: RegisteredEntryRenderer): void;
    on(event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>): () => void;
    getActiveTools(): string[];
    setActiveTools(names: string[]): void;
    appendEntry(customType: string, data?: WebSearchSourcesEntry): void;
    appendUsage(record: UsageRecord): void;
    handlers: EventMap;
    registeredTools: RegisteredToolRecord[];
    entryRenderers: Map<string, RegisteredEntryRenderer>;
    appendedEntries: AppendEntryCall[];
    appendedUsages: UsageRecord[];
    emit(event: string, payload: unknown, ctx: unknown): Promise<void>;
};

const configuration = {
    webSearch: {
        enabled: true,
        mode: "tool" as const,
        model: "codex/gpt-6-luna",
    },
    remoteCompaction: {
        models: [],
    },
};

const binding = {
    endpoint: "https://gateway.example",
    baseUrl: "https://gateway.example/v1",
    apiKey: "secret",
    endpointSource: "stored" as const,
    apiKeySource: "stored" as const,
};

function createContext(overrides: Record<string, unknown> = {}) {
    const statuses = new Map<string, string | undefined>();
    const widgets = new Map<string, string[] | undefined>();
    const statusUpdates: Array<string | undefined> = [];
    const widgetUpdates: Array<string[] | undefined> = [];
    return {
        model: { provider: "openai" },
        hasUI: true,
        ui: {
            setStatus(key: string, value: string | undefined) {
                statuses.set(key, value);
                statusUpdates.push(value);
            },
            setWidget(key: string, value: string[] | undefined) {
                widgets.set(key, value);
                widgetUpdates.push(value);
            },
        },
        statuses,
        widgets,
        statusUpdates,
        widgetUpdates,
        ...overrides,
    } as TestContext;
}

function createRegistryContext(
    model: { supportsSearchTool?: boolean; tools: boolean } | undefined,
) {
    const findCalls: Array<{ modelId: string; provider: string }> = [];
    const baseContext = createContext({
        model: { provider: "magpie" },
        modelRegistry: {
            find(provider: string, modelId: string) {
                findCalls.push({ modelId, provider });
                return model;
            },
        },
    });
    return { findCalls, ctx: baseContext };
}

function createPi(
    options: {
        existingTool?: string;
        activeTools?: string[];
        throwOnGetAllTools?: () => boolean;
    } = {},
) {
    const handlers: EventMap = new Map();
    const registeredTools: RegisteredToolRecord[] = [];
    const entryRenderers = new Map<string, RegisteredEntryRenderer>();
    let activeTools = options.activeTools ?? ["bash", "edit"];
    const appendedEntries: AppendEntryCall[] = [];
    const appendedUsages: UsageRecord[] = [];
    const pi: TestPi = {
        getAllTools() {
            if (options.throwOnGetAllTools?.()) {
                throw new Error("getAllTools() is not available during extension load");
            }
            return registeredTools.map((tool) => ({ name: tool.name }));
        },
        registerTool(tool: RegisteredToolRecord) {
            registeredTools.push(tool);
        },
        registerEntryRenderer(customType: string, renderer: RegisteredEntryRenderer) {
            entryRenderers.set(customType, renderer);
        },
        on(event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>) {
            const listeners = handlers.get(event) ?? [];
            listeners.push(handler);
            handlers.set(event, listeners);
            return () => undefined;
        },
        getActiveTools: () => [...activeTools],
        setActiveTools(names: string[]) {
            activeTools = [...names];
        },
        appendEntry(customType: string, data?: WebSearchSourcesEntry) {
            appendedEntries.push({ customType, data });
        },
        appendUsage(record: UsageRecord) {
            appendedUsages.push(record);
        },
        handlers,
        registeredTools,
        entryRenderers,
        appendedEntries,
        appendedUsages,
        async emit(event: string, payload: unknown, ctx: unknown) {
            for (const handler of handlers.get(event) ?? []) {
                await handler(payload, ctx);
            }
        },
    };
    if (options.existingTool !== undefined) {
        registeredTools.push({ name: options.existingTool });
    }
    return pi;
}

test("search availability gates in order on configuration, enabled, kind, mainModel, binding, webSearch.model, and searchModel", () => {
    assert.deepEqual(
        webSearchAvailability({
            configuration,
            provider: "openai",
            binding,
            searchModel: { tools: true },
        }),
        { kind: "tool", available: true },
    );

    assert.equal(
        webSearchAvailability({
            configuration: {
                ...configuration,
                webSearch: { ...configuration.webSearch, enabled: false },
            },
            provider: "openai",
            binding,
            searchModel: { tools: true },
        }).available,
        false,
    );

    const mainModelNoTools = webSearchAvailability({
        configuration,
        provider: "openai",
        mainModel: { tools: false },
        binding,
        searchModel: { tools: true },
    });
    assert.equal(mainModelNoTools.available, false);
    assert.match(mainModelNoTools.reason ?? "", /Current model does not support tools/);

    const missingModelConfig = webSearchAvailability({
        configuration: {
            ...configuration,
            webSearch: { enabled: true, mode: "tool" },
        },
        provider: "openai",
        binding,
        searchModel: undefined,
    });
    assert.equal(missingModelConfig.available, false);
    assert.equal(missingModelConfig.reason, "webSearch.model is required");

    const missingSearchModel = webSearchAvailability({
        configuration,
        provider: "openai",
        binding,
        searchModel: undefined,
    });
    assert.equal(missingSearchModel.available, false);
    assert.match(missingSearchModel.reason ?? "", /is not available/);

    const unsupportedSearchModel = webSearchAvailability({
        configuration,
        provider: "openai",
        binding,
        searchModel: { tools: false },
    });
    assert.equal(unsupportedSearchModel.available, false);
    assert.match(unsupportedSearchModel.reason ?? "", /does not support tools/);

    // Native mode on Magpie keeps web_search active as the unified control plane.
    assert.deepEqual(
        webSearchAvailability({
            configuration: {
                ...configuration,
                webSearch: { enabled: true, mode: "auto" },
            },
            provider: "magpie",
            mainModel: { tools: true, supportsSearchTool: true },
        }),
        { kind: "native", available: true },
    );

    // Auto mode on Magpie with supportsSearchTool: false falls back to tool mode when configured.
    assert.deepEqual(
        webSearchAvailability({
            configuration: {
                ...configuration,
                webSearch: { enabled: true, mode: "auto", model: "codex/gpt-6-luna" },
            },
            provider: "magpie",
            mainModel: { id: "codex/no-search", tools: true, supportsSearchTool: false },
            binding,
            searchModel: { tools: true, supportsSearchTool: true },
        }),
        { kind: "tool", available: true },
    );

    // Tool mode on Magpie with webSearch.model omitted defaults to ctx.model.id.
    assert.deepEqual(
        webSearchAvailability({
            configuration: {
                ...configuration,
                webSearch: { enabled: true, mode: "tool" },
            },
            provider: "magpie",
            mainModel: { id: "codex/gpt-6-luna", tools: true },
            binding,
            searchModel: { tools: true },
        }),
        { kind: "tool", available: true },
    );
});

test("sync availability preserves every other active tool", () => {
    const pi = createPi({ activeTools: ["bash", "edit"] });
    assert.equal(syncWebSearchAvailability(pi, { available: true }), true);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);

    assert.equal(syncWebSearchAvailability(pi, { available: false }), false);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit"]);
});

test("native RPC bridge reports singular/plural source count, ignores summary-only deltas, and appends custom entry", () => {
    const pi = createPi();
    const bridge = createWebSearchRpcBridge(pi as unknown as ExtensionAPI);
    const ctx = createContext();

    const added = bridge.observeProviderStreamEvent(
        {
            type: "response.output_item.added",
            item: {
                id: "ws_1",
                type: "web_search_call",
                status: "in_progress",
                action: { queries: ["responses search"] },
            },
        },
        ctx,
    );
    assert.equal(added?.status, "searching");
    assert.equal(added?.query, "responses search");
    assert.match(ctx.statuses.get("magpie-web-search") ?? "", /searching.*responses search/s);
    assert.deepEqual(ctx.widgets.get("magpie-web-search"), [
        "Web search: searching",
        "Query: responses search",
        "Sources: 0",
    ]);

    const updatesBeforeDeltas = ctx.statusUpdates.length;
    bridge.observeProviderStreamEvent(
        { type: "response.output_text.delta", item_id: "msg_1", delta: "hello" },
        ctx,
    );
    bridge.observeProviderStreamEvent(
        { type: "response.output_text.delta", item_id: "msg_1", delta: " world" },
        ctx,
    );
    assert.equal(ctx.statusUpdates.length, updatesBeforeDeltas);
    assert.equal(ctx.widgetUpdates.length, updatesBeforeDeltas);

    const completed = bridge.observeProviderStreamEvent(
        {
            type: "response.completed",
            response: {
                status: "completed",
                output: [
                    {
                        id: "ws_1",
                        type: "web_search_call",
                        action: {
                            type: "search",
                            queries: ["responses search"],
                            sources: [{ type: "url", url: "https://example.com/source" }],
                        },
                    },
                    {
                        id: "msg_1",
                        type: "message",
                        content: [
                            {
                                type: "output_text",
                                text: "Answer",
                                annotations: [
                                    {
                                        type: "url_citation",
                                        url: "https://example.com/cited",
                                        title: "Example",
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        },
        ctx,
    );
    assert.equal(completed?.status, "completed");
    assert.match(ctx.statuses.get("magpie-web-search") ?? "", /\(2 sources\)$/);
    bridge.settle(ctx);
    bridge.settle(ctx);

    assert.equal(pi.appendedEntries.length, 1);
    const entry = pi.appendedEntries[0];
    if (!entry) throw new Error("RPC bridge did not append final sources");
    assert.equal(entry.customType, "magpie.web_search.sources");
    assert.ok(entry.data);
    assert.equal(entry.data.status, "completed");
    assert.deepEqual(entry.data.queries, ["responses search"]);
    assert.ok(
        entry.data.links.some((line) => /\[Example\]\(https:\/\/example\.com\/cited\)/.test(line)),
    );
    assert.ok(
        entry.data.links.some((line) =>
            /\[example\.com\]\(https:\/\/example\.com\/source\)/.test(line),
        ),
    );
    assert.equal(ctx.widgets.get("magpie-web-search"), undefined);

    bridge.reset(ctx);
    bridge.reportProgress(
        {
            status: "completed",
            query: "one",
            queries: ["one"],
            sources: [{ url: "https://example.com/one" }],
            citations: [],
            summary: "",
            searchCallCount: 1,
        },
        ctx,
    );
    assert.match(ctx.statuses.get("magpie-web-search") ?? "", /\(1 source\)$/);
});

test("registerSearchTool does not call getAllTools during load and checks lazily on session_start", async () => {
    let loading = true;
    const pi = createPi({
        throwOnGetAllTools: () => loading,
    });
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true }),
    });
    assert.equal(pi.registeredTools.length, 0);

    loading = false;
    await pi.emit("session_start", {}, createContext());
    assert.equal(registered.owned, true);
    assert.equal(pi.registeredTools.length, 1);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);
});

test("registerSearchTool refuses to replace an existing tool name on lazy registration", async () => {
    const pi = createPi({ existingTool: WEB_SEARCH_TOOL_NAME });
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
    });
    await pi.emit("session_start", {}, createContext());
    assert.equal(registered.owned, false);
    assert.equal(pi.registeredTools.length, 1);
    await assert.rejects(registered.execute("query", createContext()));
});

test("entry renderer renders collapsed and expanded views for magpie.web_search.sources", () => {
    const pi = createPi();
    registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
    });
    const renderer = pi.entryRenderers.get("magpie.web_search.sources");
    if (!renderer) throw new Error("Entry renderer was not registered");

    const theme = {
        fg: (_color: string, text: string) => text,
        bg: (_color: string, text: string) => text,
    };
    const entry = {
        type: "custom" as const,
        customType: "magpie.web_search.sources",
        data: {
            status: "completed" as const,
            queries: ["pi"],
            sources: [{ url: "https://example.com/a", title: "Alpha" }],
            citations: [],
            links: ["- [Alpha](https://example.com/a)"],
        },
    };
    const collapsed = renderer(entry, { expanded: false }, theme);
    if (!collapsed) throw new Error("Expected collapsed component");
    const collapsedText = collapsed.render(80).join("\n");
    assert.match(collapsedText, /Web search sources \(1 source\)/);
    assert.doesNotMatch(collapsedText, /https:\/\/example\.com\/a/);

    const expanded = renderer(entry, { expanded: true }, theme);
    if (!expanded) throw new Error("Expected expanded component");
    const expandedText = expanded.render(80).join("\n");
    assert.match(expandedText, /Web search sources \(1 source\)/);
    assert.match(expandedText, /https:\/\/example\.com\/a/);
});

test("tool mode skips appendEntry, streams onUpdate progress, appends calculated usage without result.usage, and reads binding once per execute", async () => {
    const pi = createPi();
    let credentialReads = 0;
    const progressUpdates: string[] = [];
    const results = [
        {
            status: "completed" as const,
            query: "first query",
            queries: ["first query"],
            sources: [{ url: "https://example.com/first", title: "First" }],
            citations: [],
            summary: "First answer",
            searchCallCount: 1,
            usage: {
                input: 1_000_000,
                output: 500_000,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 1_500_000,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
        },
        {
            status: "completed" as const,
            query: "second query",
            queries: ["second query"],
            sources: [{ url: "https://example.com/second", title: "Second" }],
            citations: [],
            summary: "Second answer",
            searchCallCount: 1,
        },
    ];
    let callIndex = 0;
    registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => {
            credentialReads += 1;
            return {
                type: "api_key",
                key: "secret",
                env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
            };
        },
        findSearchModel: () => ({
            tools: true,
            cost: { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 },
        }),
        async runWebSearch(options) {
            options.onProgress?.({
                status: "searching",
                query: options.query,
                queries: [options.query],
                sources: [],
                citations: [],
                summary: "",
                searchCallCount: 1,
            });
            const next = results[callIndex];
            callIndex += 1;
            if (!next) throw new Error("Unexpected extra search call");
            return next;
        },
    });

    const ctx = createContext();
    await pi.emit("session_start", {}, ctx);
    const tool = pi.registeredTools[0];
    if (!tool?.execute) throw new Error("Tool execute handler not registered");

    credentialReads = 0;
    await pi.emit("before_agent_start", {}, ctx);
    credentialReads = 0;

    const first = await tool.execute(
        "call_1",
        { query: "first query" },
        undefined,
        (partial) => progressUpdates.push(partial.content[0]?.text ?? ""),
        ctx,
    );
    assert.equal(credentialReads, 1);
    assert.equal(first.isError, undefined);
    assert.equal("usage" in first, false);
    assert.deepEqual(progressUpdates, ["Web search searching: first query"]);
    assert.equal(pi.appendedEntries.length, 0);
    assert.equal(pi.appendedUsages.length, 1);
    assert.deepEqual(pi.appendedUsages[0], {
        kind: "web_search",
        provider: "magpie",
        model: "codex/gpt-6-luna",
        usage: {
            input: 1_000_000,
            output: 500_000,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1_500_000,
            cost: {
                input: 2,
                output: 2,
                cacheRead: 0,
                cacheWrite: 0,
                total: 4,
                totalFromProvider: false,
            },
        },
    });

    const second = await tool.execute(
        "call_2",
        { query: "second query" },
        undefined,
        undefined,
        ctx,
    );
    assert.equal(credentialReads, 2);
    assert.equal(second.isError, undefined);
    assert.equal(pi.appendedEntries.length, 0);
    assert.equal(pi.appendedUsages.length, 1);
});

test("manual deactivation before before_agent_start is preserved until availability flips", async () => {
    const pi = createPi({ activeTools: ["bash", "edit"] });
    let activeConfig: MagpieConfig = {
        ...configuration,
        webSearch: { enabled: true, mode: "auto" },
    };
    registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => activeConfig,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true, supportsSearchTool: true }),
    });

    const magpieCtx = createContext({ model: { provider: "magpie", id: "codex/gpt-6-luna" } });
    await pi.emit("session_start", {}, magpieCtx);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);

    // Simulate user disabling web_search via setActiveTools / --exclude-tools.
    pi.setActiveTools(["bash", "edit"]);
    await pi.emit("before_agent_start", {}, magpieCtx);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit"]);

    // Flip availability to false, then back to true: activeTools updates on flips.
    activeConfig = { ...activeConfig, webSearch: { enabled: false, mode: "auto" } };
    await pi.emit("model_select", {}, magpieCtx);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit"]);

    activeConfig = { ...activeConfig, webSearch: { enabled: true, mode: "auto" } };
    await pi.emit("model_select", {}, magpieCtx);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);
});

test("auto mode on magpie allows direct execute using webSearch.model or ctx.model.id", async () => {
    const pi = createPi();
    const calls: Parameters<typeof runWebSearch>[0][] = [];
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => ({
            webSearch: { enabled: true, mode: "auto" },
            remoteCompaction: { models: [] },
        }),
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({
            tools: true,
            supportsSearchTool: true,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        }),
        async runWebSearch(options) {
            calls.push(options);
            return {
                status: "completed",
                query: options.query,
                queries: [options.query],
                sources: [],
                citations: [],
                summary: "Auto execute answer",
                searchCallCount: 1,
                usage: {
                    input: 1_000_000,
                    output: 1_000_000,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2_000_000,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
            };
        },
    });

    const ctx = createContext({ model: { provider: "magpie", id: "codex/auto-model" } });
    assert.equal(registered.syncAvailability(ctx), true);
    const result = await registered.execute("auto q", ctx, undefined);
    assert.equal(result.isError, undefined);
    assert.equal("usage" in result, false);
    assert.equal(calls[0]?.model, "codex/auto-model");
    assert.equal(pi.appendedUsages.length, 1);
    assert.equal(pi.appendedUsages[0]?.model, "codex/auto-model");
    assert.equal(pi.appendedUsages[0]?.usage.cost.total, 3);
});

test("mode tool on magpie without webSearch.model defaults to ctx.model.id", async () => {
    const pi = createPi();
    const calls: Parameters<typeof runWebSearch>[0][] = [];
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => ({
            webSearch: { enabled: true, mode: "tool" },
            remoteCompaction: { models: [] },
        }),
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true }),
        async runWebSearch(options) {
            calls.push(options);
            return {
                status: "completed",
                query: options.query,
                queries: [options.query],
                sources: [],
                citations: [],
                summary: "Default model answer",
                searchCallCount: 1,
            };
        },
    });

    const ctx = createContext({ model: { provider: "magpie", id: "codex/main-model" } });
    assert.equal(registered.syncAvailability(ctx), true);
    const result = await registered.execute("q", ctx, undefined);
    assert.equal(result.isError, undefined);
    assert.equal(calls[0]?.model, "codex/main-model");
});

test("provider_stream_event ignores non-magpie and non-openai-responses events and session_shutdown resets UI", async () => {
    const pi = createPi();
    registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true }),
    });
    const ctx = createContext();
    await pi.emit("session_start", {}, ctx);

    const eventData = {
        type: "response.output_item.added",
        item: {
            id: "ws_1",
            type: "web_search_call",
            action: { queries: ["ignored query"] },
        },
    };
    await pi.emit(
        "provider_stream_event",
        { provider: "openai", api: "openai-responses", model: "gpt", data: eventData },
        ctx,
    );
    await pi.emit(
        "provider_stream_event",
        { provider: "magpie", api: "anthropic-messages", model: "claude", data: eventData },
        ctx,
    );
    assert.equal(ctx.statuses.get("magpie-web-search"), undefined);

    await pi.emit(
        "provider_stream_event",
        { provider: "magpie", api: "openai-responses", model: "gpt", data: eventData },
        ctx,
    );
    assert.match(ctx.statuses.get("magpie-web-search") ?? "", /ignored query/);

    await pi.emit("session_shutdown", {}, ctx);
    assert.equal(ctx.statuses.get("magpie-web-search"), undefined);
    assert.equal(ctx.widgets.get("magpie-web-search"), undefined);
});

test("registered search tool runs through injected search dependencies", async () => {
    const pi = createPi();
    const searchCalls: Parameters<typeof runWebSearch>[0][] = [];
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true }),
        async runWebSearch(options) {
            searchCalls.push(options);
            options.onProgress?.({
                status: "searching",
                queries: [options.query],
                sources: [],
                citations: [],
                summary: "",
                searchCallCount: 1,
            });
            return {
                status: "completed",
                query: options.query,
                queries: [options.query],
                sources: [{ url: "https://example.com/source", title: "Source" }],
                citations: [],
                summary: "Useful answer",
                searchCallCount: 1,
            };
        },
    });

    const ctx = createContext();
    const result = await registered.execute("latest Responses search", ctx, undefined);
    assert.equal(result.isError, undefined);
    assert.match(result.content[0]?.text ?? "", /^Useful answer/);
    assert.match(result.content[0]?.text ?? "", /\[Source\]\(https:\/\/example\.com\/source\)/);
    assert.equal(searchCalls.length, 1);
    const searchCall = searchCalls[0];
    if (!searchCall) throw new Error("Injected search was not called");
    assert.equal(searchCall.endpoint, "https://gateway.example/v1");
    assert.equal(searchCall.model, "codex/gpt-6-luna");
    assert.equal(searchCall.query, "latest Responses search");
    assert.equal(pi.appendedEntries.length, 0);
});

test("default registry lookup enables default registration and execution", async () => {
    const pi = createPi();
    const { findCalls, ctx } = createRegistryContext({ supportsSearchTool: true, tools: true });
    const searchCalls: Parameters<typeof runWebSearch>[0][] = [];
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        async runWebSearch(options) {
            searchCalls.push(options);
            return {
                status: "completed",
                query: options.query,
                queries: [options.query],
                sources: [],
                citations: [],
                summary: "Registry answer",
                searchCallCount: 1,
            };
        },
    });

    assert.deepEqual(defaultFindSearchModel(ctx, "codex/gpt-6-luna"), {
        supportsSearchTool: true,
        tools: true,
    });
    assert.equal(registered.syncAvailability(ctx), true);
    assert.deepEqual(findCalls, [
        { modelId: "codex/gpt-6-luna", provider: "magpie" },
        { modelId: "codex/gpt-6-luna", provider: "magpie" },
    ]);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);

    const result = await registered.execute("registry search", ctx, undefined);
    assert.equal(result.isError, undefined);
    assert.match(result.content[0]?.text ?? "", /^Registry answer/);
    assert.equal(searchCalls.length, 1);
    const searchCall = searchCalls[0];
    if (!searchCall) throw new Error("Default registry search was not called");
    assert.equal(searchCall.endpoint, "https://gateway.example/v1");
    assert.equal(searchCall.model, "codex/gpt-6-luna");
    assert.equal(findCalls.length, 3);
});

test("default registry lookup gates unsupported search tools", () => {
    const { ctx } = createRegistryContext({ supportsSearchTool: false, tools: true });
    const pi = createPi();
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({ type: "api_key", key: "secret" }),
    });

    assert.equal(registered.syncAvailability(ctx), false);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit"]);
});

test("session_start clears stale bridge status, widget, and emitted sources", async () => {
    const pi = createPi();
    registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true }),
    });
    const ctx = createContext();
    await pi.emit("session_start", {}, ctx);

    await pi.emit(
        "provider_stream_event",
        {
            provider: "magpie",
            api: "openai-responses",
            model: "gpt",
            data: {
                type: "response.completed",
                response: {
                    output: [
                        {
                            id: "ws_1",
                            type: "web_search_call",
                            action: {
                                queries: ["stale"],
                                sources: [{ url: "https://example.com/stale", title: "Stale" }],
                            },
                        },
                    ],
                },
            },
        },
        ctx,
    );
    assert.ok(ctx.statuses.get("magpie-web-search"));

    // Starting a new session resets stale collector/status/widget/emittedSourceUrls.
    await pi.emit("session_start", {}, ctx);
    assert.equal(ctx.statuses.get("magpie-web-search"), undefined);
    assert.equal(ctx.widgets.get("magpie-web-search"), undefined);

    // Same URL from a fresh session is emitted again because emittedSourceUrls was reset.
    await pi.emit(
        "provider_stream_event",
        {
            provider: "magpie",
            api: "openai-responses",
            model: "gpt",
            data: {
                type: "response.completed",
                response: {
                    output: [
                        {
                            id: "ws_1",
                            type: "web_search_call",
                            action: {
                                queries: ["fresh"],
                                sources: [{ url: "https://example.com/stale", title: "Fresh" }],
                            },
                        },
                    ],
                },
            },
        },
        ctx,
    );
    await pi.emit("agent_before_settle", {}, ctx);
    assert.equal(pi.appendedEntries.length, 1);
    assert.ok(
        pi.appendedEntries[0]?.data?.links.some((line) =>
            /https:\/\/example\.com\/stale/.test(line),
        ),
    );
});

test("multi-response turn resets collector on response.created while deduplicating sources per turn", () => {
    const pi = createPi();
    const bridge = createWebSearchRpcBridge(pi as unknown as ExtensionAPI);
    const ctx = createContext();

    bridge.observeProviderStreamEvent(
        {
            type: "response.completed",
            response: {
                output: [
                    {
                        id: "ws_1",
                        type: "web_search_call",
                        action: {
                            queries: ["first"],
                            sources: [{ url: "https://example.com/one", title: "One" }],
                        },
                    },
                ],
            },
        },
        ctx,
    );

    // Second response in the same turn starts with response.created.
    bridge.observeProviderStreamEvent({ type: "response.created" }, ctx);
    assert.equal(pi.appendedEntries.length, 1);
    assert.ok(
        pi.appendedEntries[0]?.data?.links.some((line) => /https:\/\/example\.com\/one/.test(line)),
    );

    // Reusing item ID ws_1 must not collide with response 1, and status must reflect response 2.
    const second = bridge.observeProviderStreamEvent(
        {
            type: "response.incomplete",
            response: {
                output: [
                    {
                        id: "ws_1",
                        type: "web_search_call",
                        action: {
                            queries: ["second"],
                            sources: [
                                { url: "https://example.com/one", title: "One" },
                                { url: "https://example.com/two", title: "Two" },
                            ],
                        },
                    },
                ],
            },
        },
        ctx,
    );
    assert.equal(second?.status, "incomplete");
    assert.equal(second?.searchCallCount, 1);
    assert.deepEqual(second?.queries, ["second"]);

    bridge.settle(ctx);
    assert.equal(pi.appendedEntries.length, 2);
    assert.ok(
        !pi.appendedEntries[1]?.data?.links.some((line) =>
            /https:\/\/example\.com\/one/.test(line),
        ),
    );
    assert.ok(
        pi.appendedEntries[1]?.data?.links.some((line) => /https:\/\/example\.com\/two/.test(line)),
    );
});

test("runToolSearch sets isError when search result status is failed while preserving sources", async () => {
    const pi = createPi();
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true }),
        async runWebSearch() {
            return {
                status: "failed",
                query: "broken",
                queries: ["broken"],
                sources: [{ url: "https://example.com/partial", title: "Partial" }],
                citations: [],
                summary: "",
                searchCallCount: 1,
            };
        },
    });

    const result = await registered.execute("broken", createContext(), undefined);
    assert.equal(result.isError, true);
    assert.equal((result.details as { status?: string }).status, "failed");
    assert.match(result.content[0]?.text ?? "", /Web search failed\./);
    assert.match(result.content[0]?.text ?? "", /https:\/\/example\.com\/partial/);
});

test("findSearchModel is skipped when search is disabled or kind is not tool", () => {
    let findCalls = 0;
    const pi = createPi();
    let activeConfig: MagpieConfig = {
        ...configuration,
        webSearch: { ...configuration.webSearch, enabled: false },
    };
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => activeConfig,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => {
            findCalls += 1;
            return { tools: true };
        },
    });

    assert.equal(
        registered.syncAvailability(createContext({ model: { provider: "openai" } })),
        false,
    );
    assert.equal(findCalls, 0);

    activeConfig = {
        ...configuration,
        webSearch: { ...configuration.webSearch, enabled: true, mode: "auto" },
    };
    assert.equal(
        registered.syncAvailability(createContext({ model: { provider: "magpie" } })),
        true,
    );
    assert.equal(findCalls, 0);
});

test("tool mode resolves stripped Magpie mainModel capabilities via findSearchModel without duplicate lookup", () => {
    const lookedUpIds: string[] = [];
    const capabilities = new Map<string, { tools: boolean; supportsSearchTool?: boolean }>([
        ["codex/no-tools", { tools: false }],
        ["codex/gpt-6-luna", { tools: true, supportsSearchTool: true }],
    ]);
    const pi = createPi();
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: (_ctx, modelId) => {
            lookedUpIds.push(modelId);
            return capabilities.get(modelId);
        },
    });

    // Main model stripped of `tools`, catalog reports `tools: false`: disabled with a single lookup.
    assert.equal(
        registered.syncAvailability(
            createContext({ model: { provider: "magpie", id: "codex/no-tools" } }),
        ),
        false,
    );
    assert.deepEqual(lookedUpIds, ["codex/no-tools"]);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit"]);

    // Main model equals webSearch.model and is stripped: enabled with a single lookup.
    lookedUpIds.length = 0;
    assert.equal(
        registered.syncAvailability(
            createContext({ model: { provider: "magpie", id: "codex/gpt-6-luna" } }),
        ),
        true,
    );
    assert.deepEqual(lookedUpIds, ["codex/gpt-6-luna"]);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);
});

test("calculateCost with cached and cache-write tokens does not double-bill input", async () => {
    const pi = createPi();
    const ssePayload = [
        {
            type: "response.completed",
            response: {
                output: [],
                usage: {
                    input_tokens: 1_000_000,
                    output_tokens: 500_000,
                    total_tokens: 1_500_000,
                    input_tokens_details: {
                        cached_tokens: 250_000,
                        cache_write_tokens: 250_000,
                    },
                },
            },
        },
    ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({
            tools: true,
            cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 },
        }),
        runWebSearch: (options) =>
            runWebSearch({
                ...options,
                fetch: async () =>
                    new Response(ssePayload, {
                        status: 200,
                        headers: { "content-type": "text/event-stream" },
                    }),
            }),
    });

    const result = await registered.execute("cached query", createContext(), undefined);
    assert.equal(result.isError, undefined);
    assert.equal(pi.appendedUsages.length, 1);
    assert.deepEqual(pi.appendedUsages[0]?.usage, {
        input: 500_000,
        output: 500_000,
        cacheRead: 250_000,
        cacheWrite: 250_000,
        totalTokens: 1_500_000,
        cost: {
            input: 1,
            output: 2,
            cacheRead: 0.25,
            cacheWrite: 0.75,
            total: 4,
            totalFromProvider: false,
        },
    });
});

test("syncWebSearchAvailability skips setActiveTools when unavailable and tool is already absent", () => {
    const basePi = createPi({ activeTools: ["bash", "edit"] });
    const setCalls: string[][] = [];
    const pi = {
        getActiveTools: () => basePi.getActiveTools(),
        setActiveTools(names: string[]) {
            setCalls.push(names);
            basePi.setActiveTools(names);
        },
    };

    assert.equal(syncWebSearchAvailability(pi, { available: false }), false);
    assert.equal(setCalls.length, 0);
    assert.deepEqual(basePi.getActiveTools(), ["bash", "edit"]);

    assert.equal(syncWebSearchAvailability(pi, { available: true }), true);
    assert.equal(setCalls.length, 1);
    assert.deepEqual(basePi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);

    assert.equal(syncWebSearchAvailability(pi, { available: false }), false);
    assert.equal(setCalls.length, 2);
    assert.deepEqual(basePi.getActiveTools(), ["bash", "edit"]);
});

test("runToolSearch clears status and widget when runWebSearch throws without wiping turn emittedSourceUrls", async () => {
    const pi = createPi();
    const bridge = createWebSearchRpcBridge(pi as unknown as ExtensionAPI);
    const bridgeCtx = createContext();
    bridge.observeProviderStreamEvent(
        {
            type: "response.completed",
            response: {
                output: [
                    {
                        id: "ws_1",
                        type: "web_search_call",
                        action: {
                            queries: ["native"],
                            sources: [{ url: "https://example.com/native", title: "Native" }],
                        },
                    },
                ],
            },
        },
        bridgeCtx,
    );
    bridge.settle(bridgeCtx);
    assert.equal(pi.appendedEntries.length, 1);

    bridge.reportProgress(
        {
            status: "searching",
            query: "retry",
            queries: ["retry"],
            sources: [],
            citations: [],
            summary: "",
            searchCallCount: 1,
        },
        bridgeCtx,
    );
    assert.ok(bridgeCtx.statuses.get("magpie-web-search"));
    bridge.clearProgress(bridgeCtx);
    assert.equal(bridgeCtx.statuses.get("magpie-web-search"), undefined);
    assert.equal(bridgeCtx.widgets.get("magpie-web-search"), undefined);

    // Same source URL is still deduplicated after clearProgress.
    bridge.observeProviderStreamEvent(
        {
            type: "response.completed",
            response: {
                output: [
                    {
                        id: "ws_2",
                        type: "web_search_call",
                        action: {
                            queries: ["native"],
                            sources: [{ url: "https://example.com/native", title: "Native" }],
                        },
                    },
                ],
            },
        },
        bridgeCtx,
    );
    bridge.settle(bridgeCtx);
    assert.equal(pi.appendedEntries.length, 1);

    const registered = registerSearchTool(pi as unknown as ExtensionAPI, {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => ({ tools: true }),
        async runWebSearch(options) {
            options.onProgress?.({
                status: "searching",
                query: options.query,
                queries: [options.query],
                sources: [],
                citations: [],
                summary: "",
                searchCallCount: 1,
            });
            throw new Error("search request aborted");
        },
    });

    const ctx = createContext();
    const result = await registered.execute("failing query", ctx, undefined);
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /search request aborted/);
    assert.equal(ctx.statuses.get("magpie-web-search"), undefined);
    assert.equal(ctx.widgets.get("magpie-web-search"), undefined);
    assert.ok(ctx.statusUpdates.some((value) => typeof value === "string"));
    assert.equal(ctx.statusUpdates.at(-1), undefined);
    assert.equal(ctx.widgetUpdates.at(-1), undefined);
});

test("readCredential is not called when web search is disabled or in native auto mode", async () => {
    let credentialReads = 0;
    let activeConfig: MagpieConfig = {
        ...configuration,
        webSearch: { ...configuration.webSearch, enabled: false },
    };
    const deps = {
        agentDir: "/tmp/magpie",
        getConfiguration: () => activeConfig,
        readCredential: () => {
            credentialReads += 1;
            throw new Error("readCredential should not be called");
        },
        findSearchModel: () => ({ tools: true, supportsSearchTool: true }),
    };

    const runtime = createWebSearchRuntime("/tmp/magpie", deps);
    const disabledResult = runtime.availability(createContext({ model: { provider: "openai" } }));
    assert.deepEqual(disabledResult, {
        kind: "none",
        available: false,
        reason: "Web search is disabled",
    });
    assert.equal(credentialReads, 0);

    activeConfig = {
        ...configuration,
        webSearch: { enabled: true, mode: "auto" },
    };
    const magpieCtx = createContext({ model: { provider: "magpie", id: "codex/gpt-6-luna" } });
    assert.deepEqual(runtime.availability(magpieCtx), {
        kind: "native",
        available: true,
    });
    assert.equal(credentialReads, 0);

    const pi = createPi({ activeTools: ["bash", "edit"] });
    registerSearchTool(pi as unknown as ExtensionAPI, deps);
    await pi.emit("session_start", {}, magpieCtx);
    assert.deepEqual(pi.getActiveTools(), ["bash", "edit", WEB_SEARCH_TOOL_NAME]);
    assert.equal(credentialReads, 0);

    await pi.emit("model_select", {}, magpieCtx);
    assert.equal(credentialReads, 0);
});

test("throwing readCredential or invalid MAGPIE_GATEWAY_URL during availability, session_start, and model_select degrades cleanly to unavailable", async () => {
    const originalUrl = process.env[MAGPIE_GATEWAY_URL_ENV];
    let shouldThrowCredential = true;
    const deps = {
        agentDir: "/tmp/magpie",
        getConfiguration: () => configuration,
        readCredential: () => {
            if (shouldThrowCredential) {
                throw new Error("auth.json is invalid JSON");
            }
            return {
                type: "api_key" as const,
                key: "secret",
                env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
            };
        },
        findSearchModel: () => ({ tools: true }),
    };

    try {
        const runtime = createWebSearchRuntime("/tmp/magpie", deps);
        const toolCtx = createContext({ model: { provider: "openai" } });

        assert.deepEqual(runtime.availability(toolCtx), {
            kind: "none",
            available: false,
            reason: "auth.json is invalid JSON",
        });

        const pi = createPi({ activeTools: ["bash", "edit", WEB_SEARCH_TOOL_NAME] });
        registerSearchTool(pi as unknown as ExtensionAPI, deps);
        await pi.emit("session_start", {}, toolCtx);
        assert.deepEqual(pi.getActiveTools(), ["bash", "edit"]);

        // Now let readCredential succeed and fail inside bindMagpieCredential via MAGPIE_GATEWAY_URL.
        shouldThrowCredential = false;
        process.env[MAGPIE_GATEWAY_URL_ENV] = "ftp://remote.example";
        await pi.emit("model_select", {}, toolCtx);
        assert.deepEqual(pi.getActiveTools(), ["bash", "edit"]);
        const invalidUrlAvailability = runtime.availability(toolCtx);
        assert.equal(invalidUrlAvailability.kind, "none");
        assert.equal(invalidUrlAvailability.available, false);
        assert.match(invalidUrlAvailability.reason ?? "", /HTTP|HTTPS|MAGPIE_GATEWAY_URL/i);
    } finally {
        if (originalUrl === undefined) {
            delete process.env[MAGPIE_GATEWAY_URL_ENV];
        } else {
            process.env[MAGPIE_GATEWAY_URL_ENV] = originalUrl;
        }
    }
});

test("tool mode allows omitted tools metadata and rejects tools: false or supportsSearchTool: false with accurate reasons", () => {
    const omittedTools = webSearchAvailability({
        configuration,
        provider: "openai",
        binding,
        searchModel: {},
    });
    assert.deepEqual(omittedTools, { kind: "tool", available: true });

    const toolsDisabled = webSearchAvailability({
        configuration,
        provider: "openai",
        binding,
        searchModel: { tools: false },
    });
    assert.deepEqual(toolsDisabled, {
        kind: "tool",
        available: false,
        reason: 'Web search model "codex/gpt-6-luna" does not support tools',
    });

    const searchUnsupported = webSearchAvailability({
        configuration,
        provider: "openai",
        binding,
        searchModel: { supportsSearchTool: false },
    });
    assert.deepEqual(searchUnsupported, {
        kind: "tool",
        available: false,
        reason: 'Web search model "codex/gpt-6-luna" does not support web search',
    });

    // In auto mode, an incapable fallback search model does not switch away from none.
    const autoNoFallback = webSearchAvailability({
        configuration: {
            ...configuration,
            webSearch: { enabled: true, mode: "auto", model: "codex/no-search" },
        },
        provider: "magpie",
        mainModel: { id: "codex/main-no-search", supportsSearchTool: false },
        binding,
        searchModel: { supportsSearchTool: false },
    });
    assert.deepEqual(autoNoFallback, { kind: "none", available: false });

    // In resolveState, when mainModelId === modelId and findSearchModel returns undefined,
    // ctx.model is used as searchModel fallback instead of being dropped.
    const runtime = createWebSearchRuntime("/tmp/magpie", {
        agentDir: "/tmp/magpie",
        getConfiguration: () => ({
            ...configuration,
            webSearch: { enabled: true, mode: "tool" },
        }),
        readCredential: () => ({
            type: "api_key",
            key: "secret",
            env: { MAGPIE_GATEWAY_URL: "https://gateway.example" },
        }),
        findSearchModel: () => undefined,
    });
    assert.deepEqual(
        runtime.availability(createContext({ model: { provider: "magpie", id: "custom/model" } })),
        { kind: "tool", available: true },
    );
});
