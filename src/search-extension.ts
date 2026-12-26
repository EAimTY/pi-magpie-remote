import { calculateCost, type JsonValue, type TextContent, type Usage } from "@earendil-works/pi-ai";
import {
    type ExtensionAPI,
    type ExtensionContext,
    getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
    bindMagpieCredential,
    type MagpieBinding,
    type MagpieCredential,
    readMagpieCredential,
} from "./auth.ts";
import { getConfig, MAGPIE_PROVIDER_ID, type MagpieConfig } from "./config.ts";
import {
    createWebSearchCollector,
    formatWebSearchSourceLinks,
    renderWebSearchResult,
    runWebSearch,
    selectWebSearchMode,
    WEB_SEARCH_TOOL_NAME,
    type WebSearchModeOptions,
    type WebSearchResult,
} from "./search.ts";

export type { MagpieBinding, MagpieConfig, WebSearchModeOptions, WebSearchResult };

export type WebSearchModel = {
    supportsSearchTool?: unknown;
    tools?: unknown;
    cost?: unknown;
};

export interface WebSearchSourcesEntry {
    status: WebSearchResult["status"];
    queries: string[];
    sources: WebSearchResult["sources"];
    citations: WebSearchResult["citations"];
    links: string[];
}

export interface WebSearchExtensionDependencies {
    agentDir?: string;
    getConfiguration?: (agentDir: string) => MagpieConfig;
    readCredential?: (agentDir: string) => MagpieCredential | undefined;
    findSearchModel?: (ctx: ExtensionContext, modelId: string) => WebSearchModel | undefined;
    runWebSearch?: typeof runWebSearch;
}

export interface WebSearchAvailabilityOptions {
    provider?: string | undefined;
    mainModel?: (WebSearchModel & { id?: unknown }) | undefined;
    configuration?: MagpieConfig | undefined;
    binding?: MagpieBinding | undefined;
    searchModel?: WebSearchModel | undefined;
    searchModelId?: string | undefined;
}

export interface WebSearchAvailability {
    kind: ReturnType<typeof selectWebSearchMode>;
    available: boolean;
    reason?: string;
}

export interface WebSearchRpcBridge {
    observeProviderStreamEvent: (
        event: unknown,
        ctx: ExtensionContext,
    ) => WebSearchResult | undefined;
    reportProgress: (result: WebSearchResult, ctx: ExtensionContext) => void;
    clearProgress: (ctx: ExtensionContext) => void;
    settle: (ctx: ExtensionContext) => void;
    reset: (ctx?: ExtensionContext) => void;
}

export interface RegisteredSearchTool {
    name: string;
    readonly owned: boolean;
    execute: (
        query: string,
        ctx: ExtensionContext,
        signal?: AbortSignal,
    ) => Promise<{
        content: TextContent[];
        details: WebSearchResult | Record<string, string>;
        isError?: boolean;
        structuredContent?: JsonValue;
    }>;
    syncAvailability: (ctx: ExtensionContext) => boolean;
}

const SOURCE_STATUS_KEY = "magpie-web-search";
const SOURCE_WIDGET_KEY = "magpie-web-search";
const SOURCE_MESSAGE_TYPE = "magpie.web_search.sources";
const TOOL_PARAMETERS = Type.Object({
    query: Type.String({
        description: "The search query",
        minLength: 1,
    }),
});

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function supportsTools(model: WebSearchModel | undefined): boolean {
    return model?.tools !== false;
}

function supportsNativeSearch(model: WebSearchModel | undefined): boolean {
    return model?.tools !== false && model?.supportsSearchTool !== false;
}

interface ModelCost {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

function hasModelCost(value: unknown): value is ModelCost {
    const record = asRecord(value) as Partial<ModelCost> | undefined;
    return (
        record !== undefined &&
        typeof record.input === "number" &&
        typeof record.output === "number" &&
        typeof record.cacheRead === "number" &&
        typeof record.cacheWrite === "number"
    );
}

function formatProgressText(result: WebSearchResult): string {
    const sourceCount = result.sources.length;
    const sourceLabel = sourceCount === 1 ? "source" : "sources";
    const query = result.query ? `: ${result.query}` : "";
    const count = sourceCount > 0 ? ` (${sourceCount} ${sourceLabel})` : "";
    return `Web search ${result.status}${query}${count}`;
}

export function defaultFindSearchModel(
    ctx: ExtensionContext,
    modelId: string,
): WebSearchModel | undefined {
    const model = ctx.modelRegistry.find(MAGPIE_PROVIDER_ID, modelId);
    if (model === undefined) return undefined;
    const searchModel = model as unknown as WebSearchModel;
    return {
        ...(searchModel.supportsSearchTool === undefined
            ? {}
            : { supportsSearchTool: searchModel.supportsSearchTool }),
        ...(searchModel.cost === undefined ? {} : { cost: searchModel.cost }),
        tools: searchModel.tools,
    };
}

export function webSearchAvailability(
    options: WebSearchAvailabilityOptions,
): WebSearchAvailability {
    const configuration = options.configuration;
    if (configuration === undefined) {
        return { kind: "none", available: false, reason: "Magpie configuration unavailable" };
    }
    if (configuration.webSearch.enabled === false) {
        return { kind: "none", available: false, reason: "Web search is disabled" };
    }

    const mainModelId =
        typeof options.mainModel?.id === "string" && options.mainModel.id.trim().length > 0
            ? options.mainModel.id
            : undefined;
    const effectiveSearchModelId =
        options.searchModelId ??
        configuration.webSearch.model ??
        (options.provider === MAGPIE_PROVIDER_ID ? mainModelId : undefined);
    const nativeCapable = supportsNativeSearch(options.mainModel);
    const hasToolSearchModel =
        options.mainModel?.tools !== false &&
        options.binding !== undefined &&
        effectiveSearchModelId !== undefined &&
        options.searchModel !== undefined &&
        supportsTools(options.searchModel) &&
        options.searchModel.supportsSearchTool !== false;

    const modeOptions: WebSearchModeOptions = {
        enabled: configuration.webSearch.enabled,
        mode: configuration.webSearch.mode,
        supportsNativeSearch: nativeCapable,
        hasToolSearchModel,
    };
    if (options.provider !== undefined) modeOptions.provider = options.provider;
    const kind = selectWebSearchMode(modeOptions);

    if (kind === "none") {
        if (options.mainModel?.tools === false) {
            return {
                kind: "none",
                available: false,
                reason: "Current model does not support tools",
            };
        }
        return { kind: "none", available: false };
    }
    if (kind === "native") {
        return { kind: "native", available: true };
    }
    if (options.mainModel?.tools === false) {
        return {
            kind: "tool",
            available: false,
            reason: "Current model does not support tools",
        };
    }
    if (options.binding === undefined) {
        return {
            kind: "tool",
            available: false,
            reason: "Magpie is not configured for web search",
        };
    }
    if (!effectiveSearchModelId) {
        return { kind: "tool", available: false, reason: "webSearch.model is required" };
    }
    if (options.searchModel === undefined) {
        return {
            kind: "tool",
            available: false,
            reason: `Web search model "${effectiveSearchModelId}" is not available`,
        };
    }
    if (!supportsTools(options.searchModel)) {
        return {
            kind: "tool",
            available: false,
            reason: `Web search model "${effectiveSearchModelId}" does not support tools`,
        };
    }
    if (options.searchModel.supportsSearchTool === false) {
        return {
            kind: "tool",
            available: false,
            reason: `Web search model "${effectiveSearchModelId}" does not support web search`,
        };
    }

    return { kind: "tool", available: true };
}

export function syncWebSearchAvailability(
    pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">,
    availability: { available: boolean },
): boolean {
    const activeTools = pi.getActiveTools();
    if (!availability.available) {
        if (!activeTools.includes(WEB_SEARCH_TOOL_NAME)) return false;
        pi.setActiveTools(activeTools.filter((name) => name !== WEB_SEARCH_TOOL_NAME));
        return false;
    }

    if (activeTools.includes(WEB_SEARCH_TOOL_NAME)) return true;
    pi.setActiveTools([...activeTools, WEB_SEARCH_TOOL_NAME]);
    return true;
}

export function createWebSearchRpcBridge(pi: ExtensionAPI): WebSearchRpcBridge {
    let collector = createWebSearchCollector();
    let lastProgressKey: string | undefined;
    let finalResult: WebSearchResult | undefined;
    const emittedSourceUrls = new Set<string>();

    const progressKey = (result: WebSearchResult): string =>
        `${result.status}\0${result.query ?? ""}\0${result.sources.length}`;

    const clearStatus = (ctx: ExtensionContext | undefined): void => {
        if (!ctx?.hasUI) return;
        ctx.ui.setStatus(SOURCE_STATUS_KEY, undefined);
        ctx.ui.setWidget(SOURCE_WIDGET_KEY, undefined);
    };

    const reportProgress = (result: WebSearchResult, ctx: ExtensionContext): void => {
        const key = progressKey(result);
        if (key === lastProgressKey) return;
        lastProgressKey = key;

        if (!ctx.hasUI) return;
        const query = result.query;
        const status = result.status;
        const sourceCount = result.sources.length;
        ctx.ui.setStatus(SOURCE_STATUS_KEY, formatProgressText(result));
        const lines = [`Web search: ${status}`];
        if (query) lines.push(`Query: ${query}`);
        lines.push(`Sources: ${sourceCount}`);
        ctx.ui.setWidget(SOURCE_WIDGET_KEY, lines);
    };

    const showFinalSources = (result: WebSearchResult): void => {
        finalResult = result;
        const freshCitations = result.citations.filter((c) => !emittedSourceUrls.has(c.url));
        const freshSources = result.sources.filter((s) => !emittedSourceUrls.has(s.url));
        const links = formatWebSearchSourceLinks({
            citations: freshCitations,
            sources: freshSources,
        });
        if (links.length === 0) return;
        for (const entry of [...freshCitations, ...freshSources]) {
            emittedSourceUrls.add(entry.url);
        }
        const data: WebSearchSourcesEntry = {
            status: result.status,
            queries: [...result.queries],
            sources: result.sources.map((source) => ({ ...source })),
            citations: result.citations.map((citation) => ({ ...citation })),
            links,
        };
        pi.appendEntry(SOURCE_MESSAGE_TYPE, data);
    };

    return {
        observeProviderStreamEvent(event, ctx) {
            const record = asRecord(event) ?? {};
            if ((record as { type?: unknown }).type === "response.created") {
                if (finalResult) showFinalSources(finalResult);
                collector = createWebSearchCollector();
                lastProgressKey = undefined;
                finalResult = undefined;
                return undefined;
            }
            const parsed = collector.add(record);
            const hasSearchActivity =
                parsed.searchCallCount > 0 ||
                parsed.queries.length > 0 ||
                parsed.sources.length > 0 ||
                parsed.citations.length > 0;
            if (!hasSearchActivity) return undefined;

            reportProgress(parsed, ctx);
            if (parsed.status !== "searching") finalResult = parsed;
            return parsed;
        },
        reportProgress,
        clearProgress(ctx) {
            lastProgressKey = undefined;
            clearStatus(ctx);
        },
        settle(ctx) {
            if (finalResult) showFinalSources(finalResult);
            clearStatus(ctx);
        },
        reset(ctx) {
            collector = createWebSearchCollector();
            lastProgressKey = undefined;
            finalResult = undefined;
            emittedSourceUrls.clear();
            if (ctx) clearStatus(ctx);
        },
    };
}

export function createWebSearchRuntime(
    agentDir: string,
    dependencies: WebSearchExtensionDependencies = {},
) {
    const findSearchModel = dependencies.findSearchModel ?? defaultFindSearchModel;
    const getConfiguration = dependencies.getConfiguration ?? getConfig;
    const readCredential = dependencies.readCredential ?? readMagpieCredential;
    const runSearch = dependencies.runWebSearch ?? runWebSearch;

    const configuration = (): MagpieConfig => getConfiguration(agentDir);
    const binding = (): MagpieBinding | undefined =>
        bindMagpieCredential(readCredential(agentDir), process.env);

    const resolveState = (
        ctx: ExtensionContext,
        config: MagpieConfig,
        getBinding: () => MagpieBinding | undefined,
    ): {
        availability: WebSearchAvailability;
        modelId: string | undefined;
        searchModel: WebSearchModel | undefined;
    } => {
        if (config.webSearch.enabled === false) {
            return {
                availability: { kind: "none", available: false, reason: "Web search is disabled" },
                modelId: undefined,
                searchModel: undefined,
            };
        }

        const provider = ctx.model?.provider;
        const isMagpie = provider === MAGPIE_PROVIDER_ID;
        const mainModelId =
            isMagpie && typeof ctx.model?.id === "string" && ctx.model.id.trim().length > 0
                ? ctx.model.id
                : undefined;
        const lookedUpMain =
            mainModelId !== undefined ? findSearchModel(ctx, mainModelId) : undefined;
        const mainModel =
            lookedUpMain ?? (ctx.model as (WebSearchModel & { id?: unknown }) | undefined);
        const nativeCapable = supportsNativeSearch(mainModel);
        const needsSearchModel =
            config.webSearch.mode === "tool" ||
            (config.webSearch.mode === "auto" && (!isMagpie || !nativeCapable));
        const modelId = config.webSearch.model ?? (isMagpie ? mainModelId : undefined);
        const magpieBinding =
            needsSearchModel && mainModel?.tools !== false ? getBinding() : undefined;
        const searchModel =
            magpieBinding !== undefined && modelId !== undefined
                ? mainModelId === modelId
                    ? (lookedUpMain ?? mainModel)
                    : findSearchModel(ctx, modelId)
                : undefined;

        const options: WebSearchAvailabilityOptions = {
            configuration: config,
            mainModel: mainModelId === undefined ? mainModel : { ...mainModel, id: mainModelId },
            binding: magpieBinding,
            ...(provider !== undefined ? { provider } : {}),
            ...(modelId !== undefined ? { searchModelId: modelId } : {}),
            ...(searchModel !== undefined ? { searchModel } : {}),
        };
        return {
            availability: webSearchAvailability(options),
            modelId,
            searchModel,
        };
    };

    const availability = (ctx: ExtensionContext): WebSearchAvailability => {
        let config: MagpieConfig;
        try {
            config = configuration();
        } catch (error) {
            return {
                kind: "none",
                available: false,
                reason: errorText(error),
            };
        }

        let bindingError: string | undefined;
        const safeBinding = (): MagpieBinding | undefined => {
            try {
                return binding();
            } catch (error) {
                bindingError = errorText(error);
                return undefined;
            }
        };
        const state = resolveState(ctx, config, safeBinding);
        if (bindingError !== undefined) {
            return {
                kind: "none",
                available: false,
                reason: bindingError,
            };
        }
        return state.availability;
    };

    const execute = async (
        query: string,
        ctx: ExtensionContext,
        signal?: AbortSignal,
        onProgress?: (result: WebSearchResult) => void,
    ): Promise<{
        result: WebSearchResult;
        modelId: string;
        searchModel: WebSearchModel | undefined;
    }> => {
        const config = configuration();
        const magpieBinding = binding();
        const state = resolveState(ctx, config, () => magpieBinding);
        const canRunStandalone =
            state.availability.available &&
            (state.availability.kind === "tool" ||
                (state.availability.kind === "native" &&
                    ctx.model?.provider === MAGPIE_PROVIDER_ID));
        if (!canRunStandalone) {
            throw new Error(state.availability.reason ?? "Independent web search is disabled");
        }
        if (!magpieBinding) throw new Error("Magpie is not configured for web search");
        if (!state.modelId) throw new Error("webSearch.model is required");

        const runOptions: Parameters<typeof runSearch>[0] = {
            apiKey: magpieBinding.apiKey,
            endpoint: magpieBinding.baseUrl,
            model: state.modelId,
            query,
        };
        if (onProgress !== undefined) runOptions.onProgress = onProgress;
        if (signal !== undefined) runOptions.signal = signal;
        const result = await runSearch(runOptions);
        const searchModel =
            result.usage !== undefined
                ? (state.searchModel ?? findSearchModel(ctx, state.modelId))
                : state.searchModel;
        return { result, modelId: state.modelId, searchModel };
    };

    return { availability, binding, configuration, execute };
}

function recordSearchUsage(
    pi: ExtensionAPI,
    modelId: string,
    searchModel: WebSearchModel | undefined,
    rawUsage: Usage | undefined,
): void {
    if (rawUsage === undefined) return;
    const usage: Usage = { ...rawUsage, cost: { ...rawUsage.cost } };
    if (hasModelCost(searchModel?.cost)) {
        calculateCost(
            { cost: searchModel.cost } as unknown as Parameters<typeof calculateCost>[0],
            usage,
        );
    }
    pi.appendUsage({
        kind: "web_search",
        provider: MAGPIE_PROVIDER_ID,
        model: modelId,
        usage,
    });
}

export function registerSearchTool(
    pi: ExtensionAPI,
    dependencies: WebSearchExtensionDependencies = {},
): RegisteredSearchTool {
    const agentDir = dependencies.agentDir ?? getAgentDir();
    const runtime = createWebSearchRuntime(agentDir, dependencies);
    const bridge = createWebSearchRpcBridge(pi);

    let registrationChecked = false;
    let owned = false;
    let lastAvailable: boolean | undefined;

    pi.registerEntryRenderer<WebSearchSourcesEntry>(
        SOURCE_MESSAGE_TYPE,
        (entry, options, theme) => {
            const data = entry.data;
            if (!data) return undefined;
            const links =
                Array.isArray(data.links) && data.links.length > 0
                    ? data.links
                    : formatWebSearchSourceLinks({
                          citations: data.citations ?? [],
                          sources: data.sources ?? [],
                      });
            if (links.length === 0) return undefined;
            const count = links.length;
            const label = count === 1 ? "source" : "sources";
            const header = theme.fg("accent", `Web search sources (${count} ${label})`);
            const body = options.expanded ? `${header}\n${links.join("\n")}` : header;
            const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
            box.addChild(new Text(body, 0, 0));
            return box;
        },
    );

    const runToolSearch = async (
        query: string,
        ctx: ExtensionContext,
        signal?: AbortSignal,
        onUpdate?: (partial: { content: TextContent[]; details: WebSearchResult }) => void,
    ) => {
        try {
            const { result, modelId, searchModel } = await runtime.execute(
                query,
                ctx,
                signal,
                (progress) => {
                    bridge.reportProgress(progress, ctx);
                    onUpdate?.({
                        content: [{ type: "text", text: formatProgressText(progress) }],
                        details: progress,
                    });
                },
            );
            recordSearchUsage(pi, modelId, searchModel, result.usage);
            const text: TextContent = {
                type: "text",
                text: renderWebSearchResult(result),
            };
            return {
                content: [text],
                details: result,
                ...(result.status === "failed" ? { isError: true } : {}),
                structuredContent: result as unknown as JsonValue,
            };
        } catch (error) {
            bridge.clearProgress(ctx);
            const message = errorText(error);
            const text: TextContent = {
                type: "text",
                text: message,
            };
            return {
                content: [text],
                details: {
                    error: message,
                },
                isError: true,
            };
        }
    };

    const ensureRegistered = (): boolean => {
        if (registrationChecked) return owned;
        registrationChecked = true;
        const alreadyRegistered = pi
            .getAllTools()
            .some((tool) => tool.name === WEB_SEARCH_TOOL_NAME);
        if (alreadyRegistered) {
            owned = false;
            return false;
        }

        pi.registerTool({
            annotations: {
                openWorldHint: true,
                readOnlyHint: true,
            },
            defaultActive: false,
            description: "Search the web through Magpie and return a summary with sources",
            label: "Web Search",
            name: WEB_SEARCH_TOOL_NAME,
            parameters: TOOL_PARAMETERS,
            async execute(_toolCallId, params, signal, onUpdate, ctx) {
                return await runToolSearch(params.query, ctx, signal, onUpdate);
            },
        });
        owned = true;
        return true;
    };

    const syncIfChanged = (ctx: ExtensionContext): void => {
        const next = runtime.availability(ctx);
        if (next.available !== lastAvailable) {
            lastAvailable = syncWebSearchAvailability(pi, next);
        }
    };

    pi.on("before_agent_start", (_event, ctx) => {
        if (!ensureRegistered()) return;
        bridge.reset(ctx);
        syncIfChanged(ctx);
    });
    pi.on("session_start", (_event, ctx) => {
        if (!ensureRegistered()) return;
        lastAvailable = undefined;
        bridge.reset(ctx);
        lastAvailable = syncWebSearchAvailability(pi, runtime.availability(ctx));
    });
    pi.on("provider_stream_event", (event, ctx) => {
        if (registrationChecked && !owned) return;
        if (event.provider !== MAGPIE_PROVIDER_ID || event.api !== "openai-responses") return;
        bridge.observeProviderStreamEvent(event.data, ctx);
    });
    pi.on("agent_before_settle", (_event, ctx) => {
        if (registrationChecked && !owned) return;
        bridge.settle(ctx);
    });
    pi.on("model_select", (_event, ctx) => {
        if (!ensureRegistered()) return;
        syncIfChanged(ctx);
    });
    pi.on("session_shutdown", (_event, ctx) => {
        lastAvailable = undefined;
        bridge.reset(ctx);
    });

    return {
        name: WEB_SEARCH_TOOL_NAME,
        get owned() {
            return owned;
        },
        async execute(query, ctx, signal) {
            if (!ensureRegistered()) {
                throw new Error(
                    `Tool "${WEB_SEARCH_TOOL_NAME}" belongs to another extension and was not overwritten`,
                );
            }
            return await runToolSearch(query, ctx, signal);
        },
        syncAvailability(ctx) {
            if (!ensureRegistered()) return false;
            const availability = runtime.availability(ctx);
            lastAvailable = syncWebSearchAvailability(pi, availability);
            return lastAvailable;
        },
    };
}

export default registerSearchTool;
