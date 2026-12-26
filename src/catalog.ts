import { createHash, randomBytes } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
    isRecord,
    joinMagpieUrl,
    MAGPIE_CATALOG_TTL_MS,
    MAGPIE_GATEWAY_API_KEY_ENV,
    MAGPIE_PROVIDER_ID,
    normalizeMagpieEndpoint,
} from "./config.ts";

export type MagpieProviderValue = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PiProviderValue = Exclude<MagpieProviderValue, "none">;

export type MagpieInputModality = "text" | "image";

export interface MagpieModelCost {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

export interface MagpieModelThinkingLevelMap {
    off?: MagpieProviderValue | null;
    minimal?: MagpieProviderValue | null;
    low?: PiProviderValue | null;
    medium?: PiProviderValue | null;
    high?: PiProviderValue | null;
    xhigh?: PiProviderValue | null;
    max?: PiProviderValue | null;
}

export interface MagpieCatalogModel {
    type: "chat";
    id: string;
    name: string;
    api: "openai-responses";
    provider: "magpie";
    baseUrl: string;
    input: MagpieInputModality[];
    cost: MagpieModelCost;
    reasoning: boolean;
    thinkingLevelMap?: MagpieModelThinkingLevelMap;
    contextWindow: number;
    maxTokens: number;
    tools: boolean;
    supportsParallelToolCalls?: boolean;
    supportsSearchTool?: boolean;
    effectiveContextWindow?: number;
    defaultReasoningLevel?: MagpieProviderValue;
}

export interface MagpieCatalog {
    endpoint: string;
    models: MagpieCatalogModel[];
}

export interface FetchCatalogOptions {
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
}

export interface CatalogResult {
    endpoint: string;
    models: MagpieCatalogModel[];
    checkedAt: number;
    refreshed: boolean;
    stale: boolean;
    error?: unknown;
}

export interface CatalogGetOptions {
    force?: boolean;
    signal?: AbortSignal;
}

export interface RuntimeCatalogOptions {
    now?: () => number;
    fetch?: typeof globalThis.fetch;
    ttlMs?: number;
}

export interface RuntimeCatalogSource {
    get(options?: CatalogGetOptions): Promise<CatalogResult>;
}

export interface SyncModelsJsonOptions {
    lockTimeoutMs?: number;
    lockStaleMs?: number;
    signal?: AbortSignal;
    modelsJsonPath?: string;
}

export class MagpieCatalogError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "MagpieCatalogError";
    }
}

interface RemoteCatalogModel {
    id?: unknown;
    display_name?: unknown;
    context_window?: unknown;
    max_output_tokens?: unknown;
    modalities?: unknown;
    pricing?: unknown;
    reasoning?: unknown;
    supported_reasoning_levels?: unknown;
    tool_call?: unknown;
}

interface RemoteCodexModel {
    slug?: unknown;
    display_name?: unknown;
    default_reasoning_level?: unknown;
    supported_reasoning_levels?: unknown;
    input_modalities?: unknown;
    context_window?: unknown;
    effective_context_window_percent?: unknown;
    supports_parallel_tool_calls?: unknown;
    supports_search_tool?: unknown;
}

function errorCode(error: unknown): string | undefined {
    return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

export async function fetchCatalog(
    endpoint: string,
    apiKey: string,
    options: FetchCatalogOptions = {},
): Promise<MagpieCatalog> {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
        throw new MagpieCatalogError("API key is required");
    }
    const signal = options.signal;
    signal?.throwIfAborted();

    const normalizedEndpoint = normalizeMagpieEndpoint(endpoint);
    const baseUrl = joinMagpieUrl(normalizedEndpoint, "/v1");
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const headers = {
        Accept: "application/json",
        Authorization: `Bearer ${apiKey}`,
    };

    const codexController = new AbortController();
    const codexSignal = signal
        ? AbortSignal.any([signal, codexController.signal])
        : codexController.signal;

    const codexPromise = requestJson(
        fetchImpl,
        joinMagpieUrl(normalizedEndpoint, "/v1/codex/models"),
        { headers, signal: codexSignal },
    ).catch(() => undefined);

    let mainPayload: unknown;
    try {
        mainPayload = await requestJson(
            fetchImpl,
            joinMagpieUrl(normalizedEndpoint, "/v1/models"),
            { headers, ...(signal ? { signal } : {}) },
        );
    } catch (error) {
        codexController.abort();
        throw error;
    }
    signal?.throwIfAborted();
    const codexPayload = await codexPromise;
    signal?.throwIfAborted();

    const mainModels = modelsArray(mainPayload, "data");
    if (mainModels.length === 0) {
        throw new MagpieCatalogError("Catalog is empty");
    }

    let codexModels: unknown[] = [];
    if (codexPayload !== undefined) {
        try {
            codexModels = modelsArray(codexPayload, "models");
        } catch {
            codexModels = [];
        }
    }

    const codexBySlug = codexBySlugIndex(codexModels);
    const models: MagpieCatalogModel[] = [];
    const modelIds = new Set<string>();
    for (const mainModel of mainModels) {
        if (!isRecord(mainModel)) {
            throw new MagpieCatalogError("Catalog contains a non-object model");
        }
        const slugValue = mainModel["id"];
        const slug = typeof slugValue === "string" ? slugValue : "";
        const model = mapCatalogModel(mainModel, codexBySlug.get(slug), baseUrl);
        if (modelIds.has(model.id)) {
            throw new MagpieCatalogError(`Catalog contains duplicate model ID: ${model.id}`);
        }
        modelIds.add(model.id);
        models.push(model);
    }

    return {
        endpoint: normalizedEndpoint,
        models,
    };
}

function codexBySlugIndex(codexModels: unknown[]): Map<string, RemoteCodexModel> {
    const bySlug = new Map<string, RemoteCodexModel>();
    for (const codexModel of codexModels) {
        if (!isRecord(codexModel)) {
            continue;
        }
        const slug = codexModel["slug"];
        if (typeof slug === "string" && slug !== "") {
            bySlug.set(slug, codexModel);
        }
    }
    return bySlug;
}

function mapCatalogModel(
    mainModel: RemoteCatalogModel,
    codexModel: RemoteCodexModel | undefined,
    baseUrl: string,
): MagpieCatalogModel {
    const id = typeof mainModel.id === "string" ? mainModel.id : "";
    if (id.trim() === "") {
        throw new MagpieCatalogError("Catalog model is missing id");
    }

    const contextWindow = firstPositiveInteger(
        mainModel.context_window,
        codexModel?.context_window,
    );
    const maxTokens = firstPositiveInteger(mainModel.max_output_tokens);
    if (contextWindow === undefined) {
        throw new MagpieCatalogError(`Catalog model has no valid context window: ${id}`);
    }
    if (maxTokens === undefined) {
        throw new MagpieCatalogError(`Catalog model has no valid output limit: ${id}`);
    }

    const remoteLevels =
        mainModel.reasoning === false ? [] : reasoningLevels(mainModel, codexModel);
    const reasoning =
        mainModel.reasoning === false
            ? false
            : mainModel.reasoning === true || remoteLevels.length > 0;
    const supportedProviderLevels = new Set(remoteLevels);
    const thinkingLevelMap: MagpieModelThinkingLevelMap | undefined = reasoning
        ? {
              off: supportedProviderLevels.has("none") ? "none" : null,
              minimal: supportedProviderLevels.has("minimal") ? "minimal" : null,
              low: supportedProviderLevels.has("low") ? "low" : null,
              medium: supportedProviderLevels.has("medium") ? "medium" : null,
              high: supportedProviderLevels.has("high") ? "high" : null,
              xhigh: supportedProviderLevels.has("xhigh") ? "xhigh" : null,
              max: supportedProviderLevels.has("max") ? "max" : null,
          }
        : undefined;

    const defaultReasoningLevel =
        typeof codexModel?.default_reasoning_level === "string" &&
        isProviderReasoningLevel(codexModel.default_reasoning_level) &&
        supportedProviderLevels.has(codexModel.default_reasoning_level)
            ? codexModel.default_reasoning_level
            : undefined;

    return {
        type: "chat",
        id,
        name: firstString(mainModel.display_name, codexModel?.display_name, id),
        api: "openai-responses",
        provider: MAGPIE_PROVIDER_ID,
        baseUrl,
        input: inputModalities(mainModel.modalities, codexModel?.input_modalities),
        cost: catalogCost(mainModel.pricing),
        reasoning,
        ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
        contextWindow,
        maxTokens,
        tools: mainModel.tool_call === true,
        ...(typeof codexModel?.supports_parallel_tool_calls === "boolean"
            ? { supportsParallelToolCalls: codexModel.supports_parallel_tool_calls }
            : {}),
        ...(typeof codexModel?.supports_search_tool === "boolean"
            ? { supportsSearchTool: codexModel.supports_search_tool }
            : {}),
        ...effectiveContextWindow(codexModel?.effective_context_window_percent, contextWindow),
        ...(defaultReasoningLevel === undefined ? {} : { defaultReasoningLevel }),
    };
}

function reasoningLevels(
    mainModel: RemoteCatalogModel,
    codexModel: RemoteCodexModel | undefined,
): MagpieProviderValue[] {
    const supported = arrayReasoningLevels(mainModel.supported_reasoning_levels);
    if (supported.length > 0) {
        return supported;
    }
    return arrayReasoningLevels(codexModel?.supported_reasoning_levels);
}

function arrayReasoningLevels(value: unknown): MagpieProviderValue[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const levels: MagpieProviderValue[] = [];
    for (const entry of value) {
        const level =
            isRecord(entry) && typeof entry["effort"] === "string" ? entry["effort"] : undefined;
        if (isProviderReasoningLevel(level) && !levels.includes(level)) {
            levels.push(level);
        }
    }
    return levels;
}

function inputModalities(main: unknown, codex: unknown): MagpieInputModality[] {
    const mainValues = arrayInputModalities(isRecord(main) ? main["input"] : undefined);
    const values = mainValues.length > 0 ? mainValues : arrayInputModalities(codex);
    const deduped = values.filter((value, index) => values.indexOf(value) === index);
    return deduped.length > 0 ? deduped : ["text"];
}

function arrayInputModalities(value: unknown): MagpieInputModality[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((item): item is MagpieInputModality => item === "text" || item === "image");
}

function catalogCost(pricing: unknown): MagpieModelCost {
    if (!isRecord(pricing)) {
        return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    }
    return {
        input: costPerMillionTokens(pricing["prompt"]),
        output: costPerMillionTokens(pricing["completion"]),
        cacheRead: costPerMillionTokens(pricing["input_cache_read"]),
        cacheWrite: costPerMillionTokens(pricing["input_cache_write"]),
    };
}

function costPerMillionTokens(value: unknown): number {
    if (typeof value === "number") {
        return Number.isFinite(value) && value >= 0 ? value * 1_000_000 : 0;
    }
    if (typeof value !== "string") {
        return 0;
    }
    const trimmed = value.trim();
    const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(trimmed);
    if (match === null) {
        return 0;
    }
    const integerPart = match[1] ?? "";
    const fractionPart = match[2] ?? "";
    const exponent = match[3] ? Number.parseInt(match[3], 10) : 0;
    if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 300) {
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed * 1_000_000 : 0;
    }
    const digits = BigInt(integerPart + fractionPart);
    if (digits === 0n) {
        return 0;
    }
    const power = exponent + 6 - fractionPart.length;
    if (power >= 0) {
        return Number(digits * 10n ** BigInt(power));
    }
    const denominator = 10n ** BigInt(-power);
    const divisor = gcd(digits, denominator);
    return Number(digits / divisor) / Number(denominator / divisor);
}

function gcd(left: bigint, right: bigint): bigint {
    let a = left;
    let b = right;
    while (b !== 0n) {
        [a, b] = [b, a % b];
    }
    return a;
}

function effectiveContextWindow(percent: unknown, contextWindow: number) {
    if (
        typeof percent !== "number" ||
        !Number.isFinite(percent) ||
        percent <= 0 ||
        percent >= 100
    ) {
        return {};
    }
    const value = Math.floor((contextWindow * percent) / 100);
    return value > 0 ? { effectiveContextWindow: value } : {};
}

async function requestJson(
    fetchImpl: typeof globalThis.fetch,
    url: string,
    requestInit: RequestInit,
): Promise<unknown> {
    let response: Response;
    try {
        response = await fetchImpl(url, requestInit);
    } catch (error) {
        if (requestInit.signal?.aborted) {
            throw error;
        }
        throw new MagpieCatalogError("Catalog request failed", { cause: error });
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new MagpieCatalogError(`Catalog request failed with HTTP ${response.status}`);
    }
    try {
        return await response.json();
    } catch (error) {
        if (requestInit.signal?.aborted) {
            throw error;
        }
        throw new MagpieCatalogError("Catalog response is not valid JSON", { cause: error });
    }
}

function modelsArray(payload: unknown, property: string): unknown[] {
    if (!isRecord(payload) || !Array.isArray(payload[property])) {
        throw new MagpieCatalogError("Catalog response has an invalid model list");
    }
    return payload[property];
}

function isProviderReasoningLevel(value: unknown): value is MagpieProviderValue {
    return (
        value === "none" ||
        value === "minimal" ||
        value === "low" ||
        value === "medium" ||
        value === "high" ||
        value === "xhigh" ||
        value === "max"
    );
}

function firstString(...values: readonly unknown[]): string {
    for (const value of values) {
        if (typeof value === "string" && value !== "") {
            return value;
        }
    }
    return "";
}

function firstPositiveInteger(...values: readonly unknown[]): number | undefined {
    for (const value of values) {
        if (typeof value === "number" && Number.isInteger(value) && value > 0) {
            return value;
        }
    }
    return undefined;
}

// --- Runtime-only override cache ---

type InFlightRefresh = {
    controller: AbortController;
    waiters: number;
    promise: Promise<CatalogResult>;
};

type RuntimeCatalogEntry = {
    endpoint: string;
    models?: MagpieCatalogModel[];
    checkedAt?: number;
    inFlight?: InFlightRefresh | undefined;
};

const MAX_RUNTIME_CATALOG_ENTRIES = 16;

const runtimeCatalogs = new Map<string, RuntimeCatalogEntry>();

function runtimeCacheKey(agentDir: string, endpoint: string, apiKey: string): string {
    const keyHash = createHash("sha256").update(apiKey).digest("hex");
    return `${agentDir}\0${endpoint}\0${keyHash}`;
}

function cloneCatalogResult(result: CatalogResult): CatalogResult {
    return {
        ...result,
        models: structuredClone(result.models),
    };
}

export function createRuntimeCatalogSource(
    agentDir: string,
    endpoint: string,
    apiKey: string,
    options: RuntimeCatalogOptions = {},
): RuntimeCatalogSource {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
        throw new MagpieCatalogError("API key is required");
    }
    const normalizedEndpoint = normalizeMagpieEndpoint(endpoint);
    const cacheKey = runtimeCacheKey(agentDir, normalizedEndpoint, apiKey);
    let entry = runtimeCatalogs.get(cacheKey);
    if (!entry) {
        entry = { endpoint: normalizedEndpoint };
        runtimeCatalogs.set(cacheKey, entry);
        for (const [candidateKey, candidate] of runtimeCatalogs) {
            if (runtimeCatalogs.size <= MAX_RUNTIME_CATALOG_ENTRIES) {
                break;
            }
            if (candidateKey === cacheKey || candidate.inFlight !== undefined) {
                continue;
            }
            runtimeCatalogs.delete(candidateKey);
        }
    }
    const target = entry;
    const now = options.now ?? Date.now;
    const ttlMs = options.ttlMs ?? MAGPIE_CATALOG_TTL_MS;

    return {
        async get(getOptions: CatalogGetOptions = {}) {
            getOptions.signal?.throwIfAborted();
            const isFresh =
                getOptions.force !== true &&
                target.models !== undefined &&
                target.checkedAt !== undefined &&
                now() - target.checkedAt < ttlMs;
            if (isFresh && target.models && target.checkedAt !== undefined) {
                return {
                    endpoint: target.endpoint,
                    models: structuredClone(target.models),
                    checkedAt: target.checkedAt,
                    refreshed: false,
                    stale: false,
                };
            }

            if (!target.inFlight) {
                const controller = new AbortController();
                const inFlight: InFlightRefresh = {
                    controller,
                    waiters: 0,
                    promise: refreshRuntimeCatalog(target, apiKey, controller.signal, options),
                };
                inFlight.promise
                    .finally(() => {
                        if (target.inFlight === inFlight) {
                            target.inFlight = undefined;
                        }
                        if (
                            target.models === undefined &&
                            !target.inFlight &&
                            runtimeCatalogs.get(cacheKey) === target
                        ) {
                            runtimeCatalogs.delete(cacheKey);
                        }
                    })
                    .catch(() => undefined);
                target.inFlight = inFlight;
            }

            return awaitInFlight(target, target.inFlight, getOptions.signal);
        },
    };
}

function awaitInFlight(
    entry: RuntimeCatalogEntry,
    inFlight: InFlightRefresh,
    signal?: AbortSignal,
): Promise<CatalogResult> {
    if (!signal) {
        inFlight.waiters += 1;
        return inFlight.promise
            .then((value) => cloneCatalogResult(value))
            .finally(() => {
                inFlight.waiters -= 1;
            });
    }
    if (signal.aborted) {
        return Promise.reject(signal.reason);
    }

    inFlight.waiters += 1;
    return new Promise<CatalogResult>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) {
                return;
            }
            settled = true;
            inFlight.waiters -= 1;
            if (inFlight.waiters === 0 && entry.inFlight === inFlight) {
                entry.inFlight = undefined;
                inFlight.controller.abort();
            }
            reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        inFlight.promise.then(
            (value) => {
                if (settled) {
                    return;
                }
                settled = true;
                signal.removeEventListener("abort", onAbort);
                inFlight.waiters -= 1;
                resolve(cloneCatalogResult(value));
            },
            (error: unknown) => {
                if (settled) {
                    return;
                }
                settled = true;
                signal.removeEventListener("abort", onAbort);
                inFlight.waiters -= 1;
                reject(error);
            },
        );
    });
}

async function refreshRuntimeCatalog(
    entry: RuntimeCatalogEntry,
    apiKey: string,
    signal: AbortSignal,
    options: RuntimeCatalogOptions,
): Promise<CatalogResult> {
    const now = options.now ?? Date.now;
    try {
        signal.throwIfAborted();
        const catalog = await fetchCatalog(entry.endpoint, apiKey, {
            signal,
            ...(options.fetch ? { fetch: options.fetch } : {}),
        });
        signal.throwIfAborted();
        const checkedAt = now();
        entry.models = structuredClone(catalog.models);
        entry.checkedAt = checkedAt;
        return {
            endpoint: catalog.endpoint,
            models: structuredClone(catalog.models),
            checkedAt,
            refreshed: true,
            stale: false,
        };
    } catch (error) {
        if (!signal.aborted && entry.models && entry.checkedAt !== undefined) {
            return {
                endpoint: entry.endpoint,
                models: structuredClone(entry.models),
                checkedAt: entry.checkedAt,
                refreshed: false,
                stale: true,
                error,
            };
        }
        throw error;
    }
}

// --- Locked atomic models.json sync ---

const DEFAULT_LOCK_TIMEOUT_MS = 20_000;
const DEFAULT_LOCK_STALE_MS = 5 * 60 * 1000;

async function acquireLock(
    lockPath: string,
    timeoutMs: number,
    staleMs: number,
    signal?: AbortSignal,
): Promise<() => Promise<void>> {
    const token = randomBytes(16).toString("hex");
    const deadline = Date.now() + timeoutMs;

    while (true) {
        signal?.throwIfAborted();
        let handle: FileHandle;
        try {
            handle = await open(lockPath, "wx", 0o600);
        } catch (error) {
            if (errorCode(error) !== "EEXIST") {
                throw error;
            }
            let lockStat: Awaited<ReturnType<typeof stat>>;
            try {
                lockStat = await stat(lockPath);
            } catch (statError) {
                if (errorCode(statError) === "ENOENT") {
                    continue;
                }
                throw statError;
            }
            if (Date.now() - lockStat.mtimeMs >= staleMs) {
                try {
                    await unlink(lockPath);
                } catch (unlinkError) {
                    if (errorCode(unlinkError) !== "ENOENT") {
                        throw unlinkError;
                    }
                }
                continue;
            }
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
                throw new MagpieCatalogError("Timed out waiting for models.json lock");
            }
            await sleep(Math.min(50, remainingMs), undefined, signal ? { signal } : undefined);
            continue;
        }

        try {
            await handle.writeFile(`${token}\n`);
            await handle.close();
        } catch (error) {
            await handle.close().catch(() => undefined);
            await unlink(lockPath).catch(() => undefined);
            throw error;
        }

        return async () => {
            try {
                const owner = (await readFile(lockPath, "utf8")).trim();
                if (owner === token) {
                    await unlink(lockPath).catch(() => undefined);
                }
            } catch {
                // Lock already removed.
            }
        };
    }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporaryPath = `${path}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`;
    let handle: FileHandle | undefined;
    try {
        handle = await open(temporaryPath, "wx", 0o600);
        await handle.writeFile(`${JSON.stringify(value, null, 4)}\n`);
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(temporaryPath, path);
    } catch (error) {
        await handle?.close().catch(() => undefined);
        await unlink(temporaryPath).catch(() => undefined);
        throw error;
    }
}

async function readModelsJson(path: string): Promise<Record<string, unknown>> {
    let text: string;
    try {
        text = await readFile(path, "utf8");
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return { providers: {} };
        }
        throw error;
    }
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
        throw new MagpieCatalogError("models.json must contain an object");
    }
    return parsed;
}

function stripProviderField(model: Record<string, unknown>): Record<string, unknown> {
    const { provider: _provider, ...entry } = model;
    return entry;
}

const CATALOG_MANAGED_OPTIONAL_KEYS = [
    "thinkingLevelMap",
    "defaultReasoningLevel",
    "supportsParallelToolCalls",
    "supportsSearchTool",
    "effectiveContextWindow",
] as const;

export async function syncModelsJson(
    agentDir: string,
    endpoint: string,
    models: readonly MagpieCatalogModel[],
    options: SyncModelsJsonOptions = {},
): Promise<boolean> {
    const normalizedEndpoint = normalizeMagpieEndpoint(endpoint);
    if (models.length === 0) {
        throw new MagpieCatalogError("Cannot sync empty catalog to models.json");
    }
    const seenIds = new Set<string>();
    for (const model of models) {
        if (typeof model.id !== "string" || model.id.trim() === "") {
            throw new MagpieCatalogError("Catalog model is missing id");
        }
        if (seenIds.has(model.id)) {
            throw new MagpieCatalogError(`Catalog contains duplicate model ID: ${model.id}`);
        }
        seenIds.add(model.id);
    }

    const modelsJsonPath = options.modelsJsonPath ?? join(agentDir, "models.json");
    const lockPath = `${modelsJsonPath}.magpie.lock`;
    await mkdir(dirname(modelsJsonPath), { recursive: true, mode: 0o700 });
    const release = await acquireLock(
        lockPath,
        options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
        options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
        options.signal,
    );

    try {
        options.signal?.throwIfAborted();
        const existing = await readModelsJson(modelsJsonPath);
        const existingProviders = existing["providers"] ?? {};
        if (!isRecord(existingProviders)) {
            throw new MagpieCatalogError("models.json providers must contain an object");
        }
        const existingProvider = existingProviders[MAGPIE_PROVIDER_ID];
        const existingProviderModels = isRecord(existingProvider)
            ? existingProvider["models"]
            : undefined;
        const existingModels = Array.isArray(existingProviderModels)
            ? existingProviderModels.filter(isRecord)
            : [];
        const existingById = new Map(existingModels.map((model) => [model["id"], model]));

        const nextModels = models.map((model) => {
            const previous = existingById.get(model.id);
            const userFields = previous ? stripProviderField(previous) : {};
            for (const key of CATALOG_MANAGED_OPTIONAL_KEYS) {
                delete userFields[key];
            }
            return {
                ...userFields,
                ...stripProviderField(model as unknown as Record<string, unknown>),
            };
        });

        const nextProvider: Record<string, unknown> = {
            ...(isRecord(existingProvider) ? existingProvider : {}),
            name: "Magpie",
            baseUrl: joinMagpieUrl(normalizedEndpoint, "/v1"),
            api: "openai-responses",
            apiKey: `$${MAGPIE_GATEWAY_API_KEY_ENV}`,
            authHeader: true,
            models: nextModels,
        };

        const nextDocument: Record<string, unknown> = {
            ...existing,
            providers: {
                ...existingProviders,
                [MAGPIE_PROVIDER_ID]: nextProvider,
            },
        };

        if (isDeepStrictEqual(existing, nextDocument)) {
            return false;
        }
        await writeJsonAtomic(modelsJsonPath, nextDocument);
        return true;
    } finally {
        await release();
    }
}
