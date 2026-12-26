import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiKeyAuth, ApiKeyCredential, AuthContext } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
    isRecord,
    joinMagpieUrl,
    MAGPIE_GATEWAY_API_KEY_ENV,
    MAGPIE_GATEWAY_URL_ENV,
    MAGPIE_PROVIDER_ID,
    normalizeMagpieEndpoint,
} from "./config.ts";

export type MagpieCredential = ApiKeyCredential;

export interface MagpieAuthOptions {
    credentialLoader?: () => MagpieCredential | undefined;
    fetch?: typeof fetch;
}

export interface MagpieBinding {
    endpoint: string;
    baseUrl: string;
    apiKey: string;
    endpointSource: "runtime" | "stored";
    apiKeySource: "runtime" | "stored";
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type AuthEntryJson = {
    type?: unknown;
    key?: unknown;
    env?: unknown;
};

function isNotFoundError(error: unknown): boolean {
    return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function readMagpieCredential(agentDir: string): MagpieCredential | undefined {
    const path = join(agentDir, "auth.json");
    let raw: string;
    try {
        raw = readFileSync(path, "utf8");
    } catch (error) {
        if (isNotFoundError(error)) {
            return undefined;
        }
        throw new Error(
            `Failed to read auth.json: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        throw new Error(
            `Failed to read auth.json: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    if (!isRecord(parsed)) {
        throw new Error("auth.json must contain an object");
    }

    const entry = parsed[MAGPIE_PROVIDER_ID];
    if (entry === undefined) {
        return undefined;
    }
    if (!isRecord(entry)) {
        throw new Error(`Invalid auth.json credential for provider "${MAGPIE_PROVIDER_ID}"`);
    }
    const authEntry = entry as AuthEntryJson;
    if (authEntry.type !== "api_key") {
        throw new Error(`Invalid auth.json credential for provider "${MAGPIE_PROVIDER_ID}"`);
    }

    const key = authEntry.key;
    if (key !== undefined && typeof key !== "string") {
        throw new Error(`Invalid auth.json credential key for provider "${MAGPIE_PROVIDER_ID}"`);
    }

    const env = authEntry.env;
    let normalizedEnv: Record<string, string> | undefined;
    if (env !== undefined) {
        if (!isRecord(env)) {
            throw new Error(
                `Invalid auth.json credential env for provider "${MAGPIE_PROVIDER_ID}"`,
            );
        }
        const endpoint = env[MAGPIE_GATEWAY_URL_ENV];
        if (endpoint !== undefined && typeof endpoint !== "string") {
            throw new Error(
                `Invalid auth.json ${MAGPIE_GATEWAY_URL_ENV} for provider "${MAGPIE_PROVIDER_ID}"`,
            );
        }
        const entries: Record<string, string> = {};
        for (const [envKey, envValue] of Object.entries(env)) {
            if (typeof envValue === "string") {
                entries[envKey] = envValue;
            }
        }
        if (Object.keys(entries).length > 0) {
            normalizedEnv = entries;
        }
    }

    const credential: MagpieCredential = { type: "api_key" };
    if (key !== undefined) {
        credential.key = key;
    }
    if (normalizedEnv !== undefined) {
        credential.env = normalizedEnv;
    }
    return credential;
}

export function readStoredEndpoint(agentDir: string): string | undefined {
    return storedEndpoint(readMagpieCredential(agentDir));
}

function storedEndpoint(credential: MagpieCredential | undefined): string | undefined {
    const value = credential?.env?.[MAGPIE_GATEWAY_URL_ENV]?.trim();
    return value ? normalizeMagpieEndpoint(value) : undefined;
}

function resolveEnvTemplate(value: string, env?: Record<string, string>): string | undefined {
    if (!value.includes("$")) {
        return value;
    }
    let result = "";
    let index = 0;
    while (index < value.length) {
        const dollarIndex = value.indexOf("$", index);
        if (dollarIndex === -1) {
            result += value.slice(index);
            break;
        }
        result += value.slice(index, dollarIndex);
        const next = value[dollarIndex + 1];
        if (next === "$") {
            result += "$";
            index = dollarIndex + 2;
            continue;
        }

        let name: string | undefined;
        if (next === "{") {
            const closeIndex = value.indexOf("}", dollarIndex + 2);
            const candidate = closeIndex === -1 ? "" : value.slice(dollarIndex + 2, closeIndex);
            if (ENV_VAR_NAME_RE.test(candidate)) {
                name = candidate;
                index = closeIndex + 1;
            }
        } else {
            const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(value.slice(dollarIndex + 1))?.[0];
            if (match) {
                name = match;
                index = dollarIndex + 1 + match.length;
            }
        }
        if (!name) {
            result += "$";
            index = dollarIndex + 1;
            continue;
        }
        const resolved = env?.[name] || process.env[name];
        if (resolved === undefined) {
            return undefined;
        }
        result += resolved;
    }
    return result;
}

export function resolveCredentialKey(credential: MagpieCredential): string | undefined {
    const key = credential.key;
    if (!key) {
        return undefined;
    }
    if (key.startsWith("!")) {
        const result = spawnSync(key.slice(1), {
            encoding: "utf8",
            timeout: 10_000,
            stdio: ["ignore", "pipe", "ignore"],
            shell: true,
        });
        return result.status === 0 ? result.stdout.trim() || undefined : undefined;
    }
    return resolveEnvTemplate(key, credential.env);
}

function runtimeOverrides(env: Record<string, string | undefined>) {
    return {
        endpoint: env[MAGPIE_GATEWAY_URL_ENV]?.trim() || undefined,
        apiKey: env[MAGPIE_GATEWAY_API_KEY_ENV]?.trim() || undefined,
    };
}

async function ctxRuntimeOverrides(ctx: AuthContext) {
    return runtimeOverrides({
        [MAGPIE_GATEWAY_URL_ENV]: await ctx.env(MAGPIE_GATEWAY_URL_ENV),
        [MAGPIE_GATEWAY_API_KEY_ENV]: await ctx.env(MAGPIE_GATEWAY_API_KEY_ENV),
    });
}

function resolveBindingFields(
    credential: MagpieCredential | undefined,
    overrides: { endpoint: string | undefined; apiKey: string | undefined },
) {
    const endpointValue = overrides.endpoint ?? credential?.env?.[MAGPIE_GATEWAY_URL_ENV]?.trim();
    if (!endpointValue) {
        return undefined;
    }
    const endpoint = normalizeMagpieEndpoint(endpointValue);
    let canReuseSavedKey = true;
    if (overrides.endpoint) {
        let savedEndpoint: string | undefined;
        try {
            savedEndpoint = storedEndpoint(credential);
        } catch {
            savedEndpoint = undefined;
        }
        canReuseSavedKey = endpoint === savedEndpoint;
    }
    return {
        endpoint,
        canReuseSavedKey,
    };
}

function resolveBinding(
    credential: MagpieCredential | undefined,
    overrides: { endpoint: string | undefined; apiKey: string | undefined },
): MagpieBinding | undefined {
    const fields = resolveBindingFields(credential, overrides);
    if (!fields) {
        return undefined;
    }

    const apiKeyValue =
        overrides.apiKey ??
        (fields.canReuseSavedKey && credential ? resolveCredentialKey(credential) : undefined);
    if (!apiKeyValue) {
        return undefined;
    }

    return {
        endpoint: fields.endpoint,
        baseUrl: joinMagpieUrl(fields.endpoint, "/v1"),
        apiKey: apiKeyValue,
        endpointSource: overrides.endpoint ? "runtime" : "stored",
        apiKeySource: overrides.apiKey ? "runtime" : "stored",
    };
}

export function bindMagpieCredential(
    credential: MagpieCredential | undefined,
    env: Record<string, string | undefined> = process.env,
): MagpieBinding | undefined {
    return resolveBinding(credential, runtimeOverrides(env));
}

async function validateMagpieCredentials(
    endpoint: string,
    apiKey: string,
    signal: AbortSignal,
    fetchImplementation: typeof fetch,
): Promise<void> {
    signal.throwIfAborted();
    const response = await fetchImplementation(joinMagpieUrl(endpoint, "/v1/models"), {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal,
    });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) {
        throw new Error(`Magpie endpoint validation failed with HTTP ${response.status}`);
    }
}

export function createMagpieAuth(options: MagpieAuthOptions = {}): ApiKeyAuth {
    const fetchImplementation = options.fetch ?? fetch;
    const credentialLoader =
        options.credentialLoader ?? (() => readMagpieCredential(getAgentDir()));

    return {
        name: "Magpie API key",
        async login(interaction) {
            const overrides = runtimeOverrides(process.env);
            if (overrides.endpoint) {
                interaction.notify({
                    type: "info",
                    message: `Endpoint override active: ${overrides.endpoint}`,
                });
            }
            if (overrides.apiKey) {
                interaction.notify({
                    type: "info",
                    message: `API key override active: ${MAGPIE_GATEWAY_API_KEY_ENV}`,
                });
            }

            let saved: MagpieCredential | undefined;
            let savedEndpoint: string | undefined;
            try {
                saved = credentialLoader();
                savedEndpoint = storedEndpoint(saved);
            } catch {
                interaction.signal.throwIfAborted();
                saved = undefined;
                savedEndpoint = undefined;
            }
            const endpointMessage = [
                "Magpie endpoint",
                savedEndpoint ? `(saved: ${savedEndpoint})` : "",
                overrides.endpoint ? `(runtime: ${overrides.endpoint})` : "",
            ]
                .filter(Boolean)
                .join(" ");
            interaction.signal.throwIfAborted();
            const endpointInput = (
                await interaction.prompt({
                    type: "text",
                    message: endpointMessage,
                    placeholder: savedEndpoint ?? overrides.endpoint ?? "",
                    signal: interaction.signal,
                })
            ).trim();
            if (!endpointInput) {
                throw new Error("Magpie endpoint is required");
            }

            const endpoint = normalizeMagpieEndpoint(endpointInput);
            const canReuseSavedKey = endpoint === savedEndpoint && Boolean(saved?.key);
            const keyMessage = canReuseSavedKey
                ? "Magpie API key (blank reuses saved key)"
                : "Magpie API key";
            interaction.signal.throwIfAborted();
            const keyInput = (
                await interaction.prompt({
                    type: "secret",
                    message: keyMessage,
                    signal: interaction.signal,
                })
            ).trim();

            let keyToPersist: string;
            let keyToValidate: string;
            if (keyInput !== "") {
                keyToPersist = keyInput;
                keyToValidate = keyInput;
            } else {
                if (!canReuseSavedKey || !saved?.key) {
                    throw new Error("Magpie API key is required");
                }
                const resolvedSaved = resolveCredentialKey(saved);
                if (!resolvedSaved) {
                    throw new Error("Saved Magpie API key could not be resolved");
                }
                keyToPersist = saved.key;
                keyToValidate = resolvedSaved;
            }

            interaction.notify({ type: "progress", message: "Validating Magpie endpoint" });
            await validateMagpieCredentials(
                endpoint,
                keyToValidate,
                interaction.signal,
                fetchImplementation,
            );
            const reusedEnv = keyInput === "" ? saved?.env : undefined;
            return {
                type: "api_key",
                key: keyToPersist,
                env: { ...reusedEnv, [MAGPIE_GATEWAY_URL_ENV]: endpoint },
            };
        },
        async check({ credential, ctx, signal }) {
            signal.throwIfAborted();
            const overrides = await ctxRuntimeOverrides(ctx);
            const fields = resolveBindingFields(credential, overrides);
            if (!fields) {
                return undefined;
            }
            const hasKeySource =
                overrides.apiKey !== undefined ||
                (fields.canReuseSavedKey && Boolean(credential?.key));
            if (!hasKeySource) {
                return undefined;
            }
            return {
                type: "api_key",
                ...(overrides.apiKey !== undefined ? { source: MAGPIE_GATEWAY_API_KEY_ENV } : {}),
            };
        },
        async resolve({ credential, ctx, signal }) {
            signal.throwIfAborted();
            const binding = resolveBinding(credential, await ctxRuntimeOverrides(ctx));
            if (!binding) {
                return undefined;
            }

            return {
                auth: {
                    apiKey: binding.apiKey,
                    baseUrl: binding.baseUrl,
                },
                env: { [MAGPIE_GATEWAY_URL_ENV]: binding.endpoint },
                source:
                    binding.apiKeySource === "runtime"
                        ? MAGPIE_GATEWAY_API_KEY_ENV
                        : "stored API key",
            };
        },
    };
}
