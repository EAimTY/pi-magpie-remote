import type { Usage } from "@earendil-works/pi-ai";
import { normalizeMagpieEndpoint } from "./config.ts";
import type { ResponsesCompactionTrigger } from "./responses.ts";

export const REMOTE_COMPACTION_UNREADABLE_SUMMARY = "Remote compaction completed";

export interface RemoteCompactionCheckpoint {
    type: "compaction";
    encrypted_content: string;
    [key: string]: unknown;
}

export interface RemoteCompactionProtocolRequest {
    endpoint: string;
    apiKey: string;
    model: string;
    input: readonly unknown[];
    checkpoint?: RemoteCompactionCheckpoint;
    signal?: AbortSignal;
}

export interface RemoteCompactionProtocolResponse {
    checkpoint: RemoteCompactionCheckpoint;
    summary: string;
    usage?: Usage;
}

interface NativeResponsesUsageDetails {
    cached_tokens?: unknown;
    cache_write_tokens?: unknown;
    reasoning_tokens?: unknown;
}

interface NativeResponsesUsage {
    input_tokens: unknown;
    output_tokens: unknown;
    total_tokens?: unknown;
    input_tokens_details?: NativeResponsesUsageDetails | null;
    output_tokens_details?: NativeResponsesUsageDetails | null;
}

interface ResponsesPayload {
    output?: unknown;
    usage?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegativeNumber(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    return Boolean(signal?.aborted) || (error instanceof Error && error.name === "AbortError");
}

export function parseCompactionCheckpoint(value: unknown): RemoteCompactionCheckpoint | undefined {
    if (!isRecord(value)) return undefined;
    const { type, encrypted_content } = value;
    if (
        type !== "compaction" ||
        typeof encrypted_content !== "string" ||
        encrypted_content.length === 0
    ) {
        return undefined;
    }
    return { ...value } as RemoteCompactionCheckpoint;
}

function validateCheckpoint(value: unknown): RemoteCompactionCheckpoint {
    const checkpoint = parseCompactionCheckpoint(value);
    if (!checkpoint) throw new TypeError("Remote compaction checkpoint is incomplete");
    return checkpoint;
}

function validateCompactionOutput(output: unknown): RemoteCompactionCheckpoint {
    if (!Array.isArray(output)) {
        throw new TypeError("Remote compaction response has no output array");
    }
    const checkpoints = output
        .map((item) => parseCompactionCheckpoint(item))
        .filter((item): item is RemoteCompactionCheckpoint => item !== undefined);
    const checkpoint = checkpoints[0];
    if (checkpoints.length !== 1 || !checkpoint) {
        throw new TypeError(
            `Remote compaction response must contain one checkpoint (received ${checkpoints.length})`,
        );
    }
    return checkpoint;
}

function extractSummary(output: unknown): string {
    if (!Array.isArray(output)) return "";

    const paragraphs: string[] = [];
    for (const item of output) {
        if (!isRecord(item)) continue;
        const message = item as { type?: unknown; content?: unknown };
        if (message.type !== "message" || !Array.isArray(message.content)) continue;
        const text = message.content
            .filter((part): part is Record<string, unknown> => isRecord(part))
            .map((part) => {
                const outputText = part as { type?: unknown; text?: unknown };
                return outputText.type === "output_text" && typeof outputText.text === "string"
                    ? outputText.text
                    : "";
            })
            .join("");
        if (text.trim().length > 0) paragraphs.push(text);
    }
    return paragraphs.join("\n\n").trim();
}

function isNativeResponsesUsage(value: unknown): value is NativeResponsesUsage {
    if (!isRecord(value)) return false;
    const usage = value as unknown as NativeResponsesUsage;
    return (
        (usage.input_tokens_details === undefined ||
            usage.input_tokens_details === null ||
            isRecord(usage.input_tokens_details)) &&
        (usage.output_tokens_details === undefined ||
            usage.output_tokens_details === null ||
            isRecord(usage.output_tokens_details))
    );
}

function parseUsage(value: unknown): Usage | undefined {
    if (!isNativeResponsesUsage(value)) return undefined;

    const inputTokens = finiteNonNegativeNumber(value.input_tokens);
    const outputTokens = finiteNonNegativeNumber(value.output_tokens);
    if (inputTokens === undefined || outputTokens === undefined) return undefined;

    const totalTokens =
        value.total_tokens === undefined || value.total_tokens === null
            ? inputTokens + outputTokens
            : finiteNonNegativeNumber(value.total_tokens);
    if (totalTokens === undefined) return undefined;

    const inputDetails = value.input_tokens_details ?? {};
    const cachedTokens = finiteNonNegativeNumber(inputDetails.cached_tokens) ?? 0;
    const cacheWriteTokens = finiteNonNegativeNumber(inputDetails.cache_write_tokens) ?? 0;
    const outputDetails = value.output_tokens_details ?? {};
    const reasoningTokens = finiteNonNegativeNumber(outputDetails.reasoning_tokens);

    return {
        input: Math.max(0, inputTokens - cachedTokens - cacheWriteTokens),
        output: outputTokens,
        cacheRead: cachedTokens,
        cacheWrite: cacheWriteTokens,
        ...(reasoningTokens === undefined ? {} : { reasoning: reasoningTokens }),
        totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
}

export async function requestRemoteCompaction(
    request: RemoteCompactionProtocolRequest,
): Promise<RemoteCompactionProtocolResponse> {
    if (
        request.endpoint.length === 0 ||
        request.model.length === 0 ||
        request.apiKey.length === 0
    ) {
        throw new TypeError("Remote compaction endpoint, API key, and model are required");
    }
    if (!Array.isArray(request.input)) {
        throw new TypeError("Remote compaction input must be an array of Responses items");
    }
    if (request.checkpoint !== undefined) validateCheckpoint(request.checkpoint);

    const normalizedEndpoint = normalizeMagpieEndpoint(request.endpoint);
    const requestUrl = new URL(`${normalizedEndpoint}/v1/responses`);

    const trigger: ResponsesCompactionTrigger = { type: "compaction_trigger" };
    const input = [
        ...(request.checkpoint === undefined ? [] : [request.checkpoint]),
        ...request.input,
        trigger,
    ];

    let response: globalThis.Response;
    try {
        response = await fetch(requestUrl, {
            method: "POST",
            headers: {
                authorization: `Bearer ${request.apiKey}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({
                model: request.model,
                store: false,
                stream: false,
                input,
            }),
            signal: request.signal ?? null,
        });
    } catch (error) {
        if (isAbortError(error, request.signal)) throw error;
        throw new Error(
            `Remote compaction request failed: ${error instanceof Error ? error.message : "unknown error"}`,
            { cause: error },
        );
    }

    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Remote compaction request failed with status ${response.status}`);
    }

    let data: unknown;
    try {
        data = await response.json();
    } catch (error) {
        if (isAbortError(error, request.signal)) throw error;
        throw new Error("Remote compaction response is not valid JSON", { cause: error });
    }
    if (!isRecord(data)) throw new TypeError("Remote compaction response must be an object");

    const responseData = data as ResponsesPayload;
    const checkpoint = validateCompactionOutput(responseData.output);
    const usage = responseData.usage === undefined ? undefined : parseUsage(responseData.usage);
    const summary = extractSummary(responseData.output) || REMOTE_COMPACTION_UNREADABLE_SUMMARY;

    return {
        checkpoint,
        summary,
        ...(usage === undefined ? {} : { usage }),
    };
}
