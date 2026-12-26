import {
    type AssistantMessageEventStream,
    createAssistantMessageEventStream,
    createProvider,
    type Model,
    normalizeContext,
    type Provider,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import {
    convertToLlm,
    type ExtensionAPI,
    type ExtensionContext,
    getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
    bindMagpieCredential,
    createMagpieAuth,
    readMagpieCredential,
    readStoredEndpoint,
} from "./auth.ts";
import {
    createRuntimeCatalogSource,
    fetchCatalog,
    type MagpieCatalogModel,
    syncModelsJson,
} from "./catalog.ts";
import {
    createRemoteCompactionHandler,
    latestRemoteCompactionDetails,
    type RemoteCompactionIdentity,
    type RemoteCompactionRequest,
    recoverRemoteContext,
    remoteCompactionDetailsOnBranch,
    restoredRemoteContext,
} from "./compaction.ts";
import { requestRemoteCompaction } from "./compaction-protocol.ts";
import {
    getConfig,
    MAGPIE_CATALOG_TTL_MS,
    MAGPIE_GATEWAY_URL_ENV,
    MAGPIE_PROVIDER_ID,
    normalizeMagpieEndpoint,
} from "./config.ts";
import {
    captureResponsesInput,
    streamMagpieResponses,
    streamMagpieResponsesSimple,
} from "./responses.ts";
import { selectWebSearchMode } from "./search.ts";
import registerSearchTool, { type WebSearchModel } from "./search-extension.ts";

const REFRESH_CHECK_INTERVAL_MS = 60 * 1000;
const REFRESH_TIMEOUT_MS = 15 * 1000;

type MagpieBinding = ReturnType<typeof bindMagpieCredential>;

type RefreshSchedule = {
    endpoint?: string;
    nextRefreshAt: number;
};

type CheckpointState =
    | {
          kind: "checkpoint";
          endpoint: string;
          modelId: string;
          checkpoint: Record<string, unknown>;
      }
    | {
          kind: "error";
          message: string;
      };

type RefreshOutcome = "ok" | "error" | "aborted";

function matchesEndpoint(baseUrl: string | undefined, endpoint: string): boolean {
    if (!baseUrl) return false;
    try {
        return normalizeMagpieEndpoint(baseUrl) === endpoint;
    } catch {
        return false;
    }
}

function supportsSearchTool(
    model: Model<"openai-responses">,
    catalogModel?: MagpieCatalogModel,
): boolean {
    const source = catalogModel ?? model;
    if ("tools" in source && source.tools === false) return false;
    if ("supportsSearchTool" in source && source.supportsSearchTool === false) return false;
    return true;
}

function erroredStream(
    model: Model<"openai-responses">,
    message: string,
): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const errorMessage = {
        role: "assistant" as const,
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error" as const,
        errorMessage: message,
        timestamp: Date.now(),
    };
    stream.push({ type: "error", reason: "error", error: errorMessage });
    stream.end(errorMessage);
    return stream;
}

function magpieBinding(agentDir: string): MagpieBinding {
    return bindMagpieCredential(readMagpieCredential(agentDir), process.env);
}

function createMagpieProvider(
    agentDir: string,
    checkpointStateFor: (
        model: Model<"openai-responses">,
        sessionId: string | undefined,
    ) => CheckpointState | undefined,
    isSearchToolOwned: () => boolean,
    onModelsSyncWarning: (message: string) => void = (message) => console.warn(message),
): {
    provider: Provider<"openai-responses">;
    findCatalogModel: (modelId: string, baseUrl?: string) => MagpieCatalogModel | undefined;
} {
    const magpieAuth = createMagpieAuth({
        credentialLoader: () => readMagpieCredential(agentDir),
    });
    const base = createProvider<"openai-responses">({
        id: MAGPIE_PROVIDER_ID,
        name: "Magpie",
        auth: { apiKey: magpieAuth },
        models: [],
        api: openAIResponsesApi(),
    });
    let models: MagpieCatalogModel[] = [];
    const findCatalogModel = (
        modelId: string,
        baseUrl?: string,
    ): MagpieCatalogModel | undefined => {
        let endpoint: string | undefined;
        if (baseUrl) {
            try {
                endpoint = normalizeMagpieEndpoint(baseUrl);
            } catch {
                return undefined;
            }
        }
        return models.find(
            (candidate) =>
                candidate.id === modelId &&
                (endpoint === undefined || matchesEndpoint(candidate.baseUrl, endpoint)),
        );
    };
    const streamDispatchOptions = (
        model: Model<"openai-responses">,
        sessionId: string | undefined,
    ) => {
        const state = checkpointStateFor(model, sessionId);
        if (state?.kind === "error") {
            return state;
        }

        let translateWebSearchTool = false;
        if (isSearchToolOwned()) {
            try {
                const config = getConfig(agentDir);
                const canNativeSearch = supportsSearchTool(
                    model,
                    findCatalogModel(model.id, model.baseUrl),
                );
                const mode = selectWebSearchMode({
                    enabled: config.webSearch.enabled,
                    mode: config.webSearch.mode,
                    provider: model.provider,
                    supportsNativeSearch: canNativeSearch,
                });
                translateWebSearchTool = mode === "native";
            } catch {
                translateWebSearchTool = false;
            }
        }

        return {
            kind: "stream" as const,
            ...(translateWebSearchTool ? { translateWebSearchTool: true } : {}),
            ...(state?.kind === "checkpoint" ? { checkpoint: state.checkpoint } : {}),
        };
    };
    const provider: Provider<"openai-responses"> = {
        ...base,
        chatApis: ["openai-responses"],
        getModels: () => models,
        getAllModels: () => models,
        async refreshModels(context) {
            const credential =
                context.credential?.type === "api_key" ? context.credential : undefined;
            const binding = bindMagpieCredential(credential, process.env);
            const runtimeEndpoint = process.env[MAGPIE_GATEWAY_URL_ENV]?.trim();
            const filterEndpoint =
                binding?.endpoint ??
                (runtimeEndpoint ? normalizeMagpieEndpoint(runtimeEndpoint) : undefined);
            const restored = (context.stored?.models ?? []).filter(
                (model): model is MagpieCatalogModel => {
                    return (
                        model.provider === MAGPIE_PROVIDER_ID &&
                        (!filterEndpoint || matchesEndpoint(model.baseUrl, filterEndpoint))
                    );
                },
            );
            const shouldEvictStale =
                filterEndpoint !== undefined &&
                models.some((model) => !matchesEndpoint(model.baseUrl, filterEndpoint));
            if (restored.length > 0 || shouldEvictStale) {
                await context.publish({
                    update: () => {
                        models = restored;
                    },
                });
            }

            if (!context.allowNetwork || context.signal.aborted) return;
            context.signal.throwIfAborted();
            if (!binding) throw new Error("Magpie endpoint and API key are required");

            let canPersist = binding.endpointSource === "stored";
            if (!canPersist) {
                try {
                    canPersist = readStoredEndpoint(agentDir) === binding.endpoint;
                } catch {
                    canPersist = false;
                }
            }

            if (!canPersist) {
                const source = createRuntimeCatalogSource(
                    agentDir,
                    binding.endpoint,
                    binding.apiKey,
                );
                const result = await source.get({
                    ...(context.force ? { force: true } : {}),
                    signal: context.signal,
                });
                await context.publish({
                    update: () => {
                        models = result.models;
                    },
                });
                return;
            }

            const isFresh =
                !context.force &&
                context.stored?.source === binding.endpoint &&
                context.stored.checkedAt !== undefined &&
                Date.now() - context.stored.checkedAt < MAGPIE_CATALOG_TTL_MS &&
                restored.length > 0;
            if (isFresh) return;

            let catalog: Awaited<ReturnType<typeof fetchCatalog>>;
            try {
                catalog = await fetchCatalog(binding.endpoint, binding.apiKey, {
                    signal: context.signal,
                });
            } catch (error) {
                if (context.signal.aborted || restored.length === 0) {
                    throw error;
                }
                return;
            }

            const checkedAt = Date.now();
            const published = await context.publish({
                persist: {
                    models: catalog.models,
                    checkedAt,
                    source: binding.endpoint,
                },
                update: () => {
                    models = catalog.models;
                },
            });
            if (published && !context.signal.aborted) {
                try {
                    await syncModelsJson(agentDir, binding.endpoint, catalog.models, {
                        signal: context.signal,
                    });
                } catch (error) {
                    if (!context.signal.aborted) {
                        const detail = error instanceof Error ? error.message : String(error);
                        onModelsSyncWarning(`Could not sync Magpie models.json: ${detail}`);
                    }
                }
            }
        },
        stream(model, context, options) {
            const dispatch = streamDispatchOptions(model, options?.sessionId);
            if (dispatch.kind === "error") {
                return erroredStream(model, dispatch.message);
            }

            return streamMagpieResponses(model, context, {
                ...options,
                ...(dispatch.translateWebSearchTool ? { translateWebSearchTool: true } : {}),
                ...(dispatch.checkpoint === undefined ? {} : { checkpoint: dispatch.checkpoint }),
            });
        },
        streamSimple(model, context, options) {
            const dispatch = streamDispatchOptions(model, options?.sessionId);
            if (dispatch.kind === "error") {
                return erroredStream(model, dispatch.message);
            }

            return streamMagpieResponsesSimple(model, context, {
                ...options,
                ...(dispatch.translateWebSearchTool ? { translateWebSearchTool: true } : {}),
                ...(dispatch.checkpoint === undefined ? {} : { checkpoint: dispatch.checkpoint }),
            });
        },
    };
    return { provider, findCatalogModel };
}

function remoteCompactionIdentity(
    model: Model<"openai-responses">,
): RemoteCompactionIdentity | undefined {
    try {
        return {
            endpoint: normalizeMagpieEndpoint(model.baseUrl),
            model: model.id,
        };
    } catch {
        return undefined;
    }
}

function compactionRequestInput(
    request: RemoteCompactionRequest,
    history: readonly unknown[],
): readonly unknown[] {
    if (request.previousSummary === undefined) return history;
    const previousSummary = [
        "The conversation history before this point was compacted into the following summary:",
        "",
        "<summary>",
        request.previousSummary,
        "</summary>",
    ].join("\n");
    return [{ role: "user", content: previousSummary }, ...history];
}

function readRemoteCompactionPatterns(agentDir: string): string[] {
    try {
        return getConfig(agentDir).remoteCompaction.models;
    } catch {
        return [];
    }
}

export default function magpieRemoteExtension(pi: ExtensionAPI): void {
    const agentDir = getAgentDir();
    let refreshTimer: ReturnType<typeof setInterval> | undefined;
    let activeRefreshController: AbortController | undefined;
    let activeWarningSink: ((message: string) => void) | undefined;
    let sessionEpoch = 0;
    const refreshSchedule: RefreshSchedule = {
        nextRefreshAt: 0,
    };
    const checkpointStates = new Map<string, CheckpointState>();

    const reportModelsSyncWarning = (message: string): void => {
        if (activeWarningSink) {
            activeWarningSink(message);
        } else {
            console.warn(message);
        }
    };

    const checkpointStateFor = (
        model: Model<"openai-responses">,
        sessionId: string | undefined,
    ): CheckpointState | undefined => {
        if (sessionId === undefined) return undefined;
        const state = checkpointStates.get(sessionId);
        if (!state) return undefined;
        if (state.kind === "error") return state;
        if (state.modelId !== model.id || !matchesEndpoint(model.baseUrl, state.endpoint)) {
            return undefined;
        }
        return state;
    };

    const refreshMagpie = async (
        ctx: ExtensionContext,
        force: boolean,
    ): Promise<RefreshOutcome> => {
        activeRefreshController?.abort();
        const controller = new AbortController();
        activeRefreshController = controller;
        activeWarningSink = ctx.hasUI ? (message) => ctx.ui.notify(message, "warning") : undefined;
        const timeoutController = new AbortController();
        const timeout = setTimeout(() => timeoutController.abort(), REFRESH_TIMEOUT_MS);
        timeout.unref?.();
        const signal = AbortSignal.any([controller.signal, timeoutController.signal]);
        try {
            const result = await ctx.modelRegistry.refresh({
                providers: [MAGPIE_PROVIDER_ID],
                ...(force ? { force: true } : {}),
                signal,
            });
            if (controller.signal.aborted) {
                return "aborted";
            }
            if (timeoutController.signal.aborted || result.aborted) {
                if (ctx.hasUI) {
                    const reason = timeoutController.signal.aborted
                        ? "request timed out"
                        : "refresh was aborted";
                    ctx.ui.notify(`Could not refresh Magpie models: ${reason}`, "warning");
                }
                return "error";
            }
            const refreshError =
                result.errors.get(MAGPIE_PROVIDER_ID) ?? result.errors.values().next().value;
            if (refreshError) {
                if (ctx.hasUI) {
                    ctx.ui.notify(
                        `Could not refresh Magpie models: ${refreshError.message}`,
                        "warning",
                    );
                }
                return "error";
            }
            return "ok";
        } catch (error) {
            if (controller.signal.aborted) {
                return "aborted";
            }
            if (ctx.hasUI) {
                const detail = timeoutController.signal.aborted
                    ? "request timed out"
                    : error instanceof Error
                      ? error.message
                      : String(error);
                ctx.ui.notify(`Could not refresh Magpie models: ${detail}`, "warning");
            }
            return "error";
        } finally {
            clearTimeout(timeout);
            if (activeRefreshController === controller) {
                activeRefreshController = undefined;
                activeWarningSink = undefined;
            }
        }
    };

    const scheduledRefresh = async (ctx: ExtensionContext, epoch: number): Promise<void> => {
        if (epoch !== sessionEpoch) return;
        let binding: MagpieBinding;
        try {
            binding = magpieBinding(agentDir);
        } catch (error) {
            refreshSchedule.nextRefreshAt = Date.now() + REFRESH_CHECK_INTERVAL_MS;
            if (ctx.hasUI) {
                ctx.ui.notify(
                    `Could not read Magpie credentials: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    "warning",
                );
            }
            return;
        }
        if (!binding || epoch !== sessionEpoch) return;

        const endpointChanged =
            refreshSchedule.endpoint !== undefined && refreshSchedule.endpoint !== binding.endpoint;
        if (!endpointChanged && Date.now() < refreshSchedule.nextRefreshAt) return;

        const outcome = await refreshMagpie(ctx, endpointChanged);
        if (epoch !== sessionEpoch || outcome === "aborted") return;
        if (outcome === "ok") {
            refreshSchedule.endpoint = binding.endpoint;
            refreshSchedule.nextRefreshAt = Date.now() + MAGPIE_CATALOG_TTL_MS;
        } else {
            refreshSchedule.nextRefreshAt = Date.now() + REFRESH_CHECK_INTERVAL_MS;
        }
    };

    let isSearchToolOwned = () => false;
    const { provider, findCatalogModel } = createMagpieProvider(
        agentDir,
        checkpointStateFor,
        () => isSearchToolOwned(),
        reportModelsSyncWarning,
    );
    pi.registerProvider(provider);
    const searchTool = registerSearchTool(pi, {
        agentDir,
        findSearchModel: (ctx, modelId) => {
            const raw = ctx.modelRegistry.find(MAGPIE_PROVIDER_ID, modelId);
            if (raw === undefined) return undefined;
            return findCatalogModel(modelId, raw.baseUrl) ?? (raw as unknown as WebSearchModel);
        },
    });
    isSearchToolOwned = () => searchTool.owned;

    pi.on("session_start", (_event, ctx) => {
        sessionEpoch += 1;
        const epoch = sessionEpoch;
        checkpointStates.clear();
        void scheduledRefresh(ctx, epoch);
        if (refreshTimer) clearInterval(refreshTimer);
        refreshTimer = setInterval(() => {
            void scheduledRefresh(ctx, epoch);
        }, REFRESH_CHECK_INTERVAL_MS);
        refreshTimer.unref?.();
    });
    pi.on("model_select", (_event, ctx) => {
        const sessionId = ctx?.sessionManager?.getSessionId?.();
        if (sessionId !== undefined) {
            checkpointStates.delete(sessionId);
        } else {
            checkpointStates.clear();
        }
    });
    pi.on("session_shutdown", () => {
        sessionEpoch += 1;
        if (refreshTimer) {
            clearInterval(refreshTimer);
            refreshTimer = undefined;
        }
        activeRefreshController?.abort();
        activeRefreshController = undefined;
        activeWarningSink = undefined;
        checkpointStates.clear();
    });
    pi.on("context_with_system", async (event, ctx) => {
        const sessionId = ctx.sessionManager.getSessionId();
        checkpointStates.delete(sessionId);
        const branch = ctx.sessionManager.getBranch();
        const details = latestRemoteCompactionDetails(branch);
        if (!details) return;

        const model = ctx.model;
        let identity: RemoteCompactionIdentity | undefined;
        if (model?.provider === MAGPIE_PROVIDER_ID) {
            try {
                const candidate = {
                    endpoint: normalizeMagpieEndpoint(model.baseUrl),
                    model: model.id,
                };
                const binding = magpieBinding(agentDir);
                if (
                    binding &&
                    candidate.endpoint === binding.endpoint &&
                    details.endpoint === candidate.endpoint &&
                    details.model === candidate.model &&
                    details.sessionId === sessionId
                ) {
                    identity = candidate;
                }
            } catch {
                identity = undefined;
            }
        }

        if (identity) {
            const branchDetails = remoteCompactionDetailsOnBranch(
                details,
                identity,
                sessionId,
                branch,
            );
            const restored = branchDetails
                ? restoredRemoteContext(branchDetails, event.messages, identity, sessionId)
                : undefined;
            if (restored) {
                checkpointStates.set(sessionId, {
                    kind: "checkpoint",
                    endpoint: identity.endpoint,
                    modelId: identity.model,
                    checkpoint: restored.checkpoint,
                });
                return { messages: [...restored.retained] };
            }
        }

        const recovery = recoverRemoteContext(branch, event.messages);
        if (recovery?.kind === "raw") {
            return { messages: recovery.messages };
        }
        if (recovery?.kind === "summary") return;
        const message =
            "Remote V2 context cannot be safely recovered; the current agent operation was aborted";
        checkpointStates.set(sessionId, { kind: "error", message });
        ctx.abort();
        throw new Error(message);
    });
    pi.on("session_before_compact", async (event, ctx) => {
        const model = ctx.model;
        const identity =
            model?.provider === MAGPIE_PROVIDER_ID && model.api === "openai-responses"
                ? remoteCompactionIdentity(model as Model<"openai-responses">)
                : undefined;

        const result = await createRemoteCompactionHandler({
            identity: () => identity,
            transport: async (request: RemoteCompactionRequest) => {
                const binding = magpieBinding(agentDir);
                if (!binding) {
                    throw new Error("Magpie credentials are required for remote compaction");
                }
                if (normalizeMagpieEndpoint(request.identity.endpoint) !== binding.endpoint) {
                    throw new Error(
                        "Stored compaction endpoint does not match the effective Magpie endpoint",
                    );
                }
                const activeModel = ctx.model;
                if (
                    !activeModel ||
                    activeModel.provider !== MAGPIE_PROVIDER_ID ||
                    activeModel.api !== "openai-responses"
                ) {
                    throw new Error("A Magpie model is required for remote compaction");
                }

                const historyInput = await captureResponsesInput(
                    activeModel as Model<"openai-responses">,
                    normalizeContext({ messages: convertToLlm([...request.history]) }),
                );

                return await requestRemoteCompaction({
                    endpoint: binding.endpoint,
                    apiKey: binding.apiKey,
                    model: request.identity.model,
                    input: compactionRequestInput(request, historyInput),
                    ...(request.checkpoint ? { checkpoint: request.checkpoint } : {}),
                    signal: request.signal,
                });
            },
            modelPatterns: readRemoteCompactionPatterns(agentDir),
        })(event, ctx);
        if (result?.compaction) {
            checkpointStates.delete(ctx.sessionManager.getSessionId());
        }
        return result;
    });
}
