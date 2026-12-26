import { readFileSync } from "node:fs";
import { join } from "node:path";

export const MAGPIE_PROVIDER_ID = "magpie";
export const MAGPIE_GATEWAY_URL_ENV = "MAGPIE_GATEWAY_URL";
export const MAGPIE_GATEWAY_API_KEY_ENV = "MAGPIE_GATEWAY_API_KEY";
export const MAGPIE_CATALOG_TTL_MS = 5 * 60 * 1000;

export type MagpieWebSearchMode = "auto" | "native" | "tool";

export interface MagpieWebSearchConfig {
    enabled: boolean;
    mode: MagpieWebSearchMode;
    model?: string;
}

export interface MagpieRemoteCompactionConfig {
    models: string[];
}

export interface MagpieConfig {
    webSearch: MagpieWebSearchConfig;
    remoteCompaction: MagpieRemoteCompactionConfig;
}

export const defaultMagpieConfig: MagpieConfig = {
    webSearch: {
        enabled: true,
        mode: "auto",
    },
    remoteCompaction: {
        models: [],
    },
};

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateModelId(value: unknown, description: string): string {
    if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`${description} must be a non-empty model ID`);
    }
    return value;
}

export function parseMagpieConfig(value: unknown): MagpieConfig {
    if (value === undefined) {
        return structuredClone(defaultMagpieConfig);
    }
    if (!isRecord(value)) {
        throw new Error("magpie.json must contain an object");
    }

    const webSearchValue = value["webSearch"] === undefined ? {} : value["webSearch"];
    if (!isRecord(webSearchValue)) {
        throw new Error("webSearch must be an object");
    }

    const enabled = webSearchValue["enabled"] ?? defaultMagpieConfig.webSearch.enabled;
    if (typeof enabled !== "boolean") {
        throw new Error("webSearch.enabled must be a boolean");
    }

    const mode = webSearchValue["mode"] ?? defaultMagpieConfig.webSearch.mode;
    if (mode !== "auto" && mode !== "native" && mode !== "tool") {
        throw new Error('webSearch.mode must be "auto", "native", or "tool"');
    }

    const modelValue = webSearchValue["model"];
    const model =
        modelValue === undefined ? undefined : validateModelId(modelValue, "webSearch.model");

    const remoteCompactionValue =
        value["remoteCompaction"] === undefined ? {} : value["remoteCompaction"];
    if (!isRecord(remoteCompactionValue)) {
        throw new Error("remoteCompaction must be an object");
    }

    const models = remoteCompactionValue["models"] ?? [];
    if (!Array.isArray(models)) {
        throw new Error("remoteCompaction.models must be an array");
    }

    const webSearch: MagpieWebSearchConfig = { enabled, mode };
    if (model !== undefined) {
        webSearch.model = model;
    }

    return {
        webSearch,
        remoteCompaction: {
            models: models.map((pattern, index) =>
                validateModelId(pattern, `remoteCompaction.models[${index}]`),
            ),
        },
    };
}

export function getMagpieConfigPath(agentDir: string): string {
    return join(agentDir, "magpie.json");
}

export function getConfig(agentDir: string): MagpieConfig {
    const path = getMagpieConfigPath(agentDir);
    let raw: string;
    try {
        raw = readFileSync(path, "utf8");
    } catch (error) {
        if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") {
            return structuredClone(defaultMagpieConfig);
        }
        throw new Error(
            `Failed to read magpie.json: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new Error(
            `Failed to read magpie.json: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    return parseMagpieConfig(parsed);
}

function patternToRegExp(pattern: string): RegExp | undefined {
    const sourceChars: string[] = [];
    for (let index = 0; index < pattern.length; index += 1) {
        const char = pattern.charAt(index);
        if (char === "*") {
            if (pattern.charAt(index + 1) === "*") {
                sourceChars.push("[\\s\\S]*");
                index += 1;
            } else {
                sourceChars.push("[^/]*");
            }
            continue;
        }
        sourceChars.push(char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
    if (sourceChars.length === 0) {
        return undefined;
    }
    return new RegExp(`^(?:${sourceChars.join("")})$`);
}

export function matchesModelGlob(modelId: string, pattern: string): boolean {
    if (modelId.length === 0 || pattern.length === 0) {
        return false;
    }
    return pattern === modelId || (patternToRegExp(pattern)?.test(modelId) ?? false);
}

export function matchesModelGlobs(modelId: string, patterns: readonly string[]): boolean {
    return patterns.some((pattern) => matchesModelGlob(modelId, pattern));
}

function isLoopbackHostname(hostname: string): boolean {
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function normalizeMagpieEndpoint(endpoint: string): string {
    if (typeof endpoint !== "string" || endpoint.trim() === "") {
        throw new Error("Endpoint is required");
    }

    let url: URL;
    try {
        url = new URL(endpoint.trim());
    } catch {
        throw new Error("Endpoint must be an absolute URL");
    }

    const isAllowedProtocol =
        url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
    if (!isAllowedProtocol) {
        throw new Error("Endpoint must use HTTPS except for localhost");
    }
    if (url.username || url.password || url.search || url.hash) {
        throw new Error("Endpoint must not contain credentials, query, or fragment");
    }

    const pathname = url.pathname.replace(/\/+$/, "").replace(/(?:^|\/+)v1$/, "");
    return `${url.protocol}//${url.host}${pathname}`;
}

export function joinMagpieUrl(endpoint: string, path: string): string {
    const root = normalizeMagpieEndpoint(endpoint);
    const suffix = path.startsWith("/") ? path : `/${path}`;
    return `${root}${suffix}`;
}
