import type {
    AssistantMessageEventStream,
    Model,
    OpenAIResponsesOptions,
    ProviderStreams,
    SimpleStreamOptions,
    TranscriptContext,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { isRecord } from "./config.ts";
import {
    MAGPIE_WEB_SEARCH_INCLUDES,
    MAGPIE_WEB_SEARCH_TOOL,
    WEB_SEARCH_TOOL_NAME,
} from "./search.ts";

export interface ResponsesCompactionTrigger {
    type: "compaction_trigger";
    id?: string | null;
}

export interface ResponsesRequestTransforms {
    translateWebSearchTool?: boolean;
    checkpoint?: Record<string, unknown>;
}

export interface MagpieResponsesOptions
    extends OpenAIResponsesOptions,
        ResponsesRequestTransforms {}

export type MagpieResponsesSimpleOptions = SimpleStreamOptions & ResponsesRequestTransforms;

export interface MagpieResponsesDependencies {
    api?: Pick<ProviderStreams, "stream" | "streamSimple">;
}

const CAPTURE_SENTINEL = Symbol("magpie.responses.capture");

function asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function isLeadingPromptItem(value: unknown): boolean {
    if (!isRecord(value)) return false;
    const role = value["role"];
    return role === "system" || role === "developer";
}

function hasActiveTransforms(transforms: ResponsesRequestTransforms): boolean {
    return Boolean(transforms.translateWebSearchTool || transforms.checkpoint);
}

function splitRequestOptions<T extends ResponsesRequestTransforms>(
    options: T,
): {
    transforms: ResponsesRequestTransforms;
    sdkOptions: Omit<T, keyof ResponsesRequestTransforms>;
} {
    const { translateWebSearchTool, checkpoint, ...sdkOptions } = options;
    const transforms: ResponsesRequestTransforms = {
        ...(translateWebSearchTool === undefined ? {} : { translateWebSearchTool }),
        ...(checkpoint === undefined ? {} : { checkpoint }),
    };
    return { transforms, sdkOptions };
}

function withRequestTransforms<T extends { onPayload?: OpenAIResponsesOptions["onPayload"] }>(
    sdkOptions: T,
    transforms: ResponsesRequestTransforms,
): T {
    if (!hasActiveTransforms(transforms)) return sdkOptions;
    return {
        ...sdkOptions,
        onPayload: async (payload, requestModel) => {
            const transformed = applyResponsesRequest(
                payload as Record<string, unknown>,
                transforms,
            );
            const replacement = await sdkOptions.onPayload?.(transformed, requestModel);
            return replacement ?? transformed;
        },
    };
}

export function applyResponsesRequest<T extends object>(
    request: T,
    options: ResponsesRequestTransforms,
): T {
    interface RequestObject {
        include?: unknown;
        input?: unknown;
        tool_choice?: unknown;
        tools?: unknown;
    }

    const transformed = { ...request } as RequestObject;

    if (options.checkpoint) {
        if (!Array.isArray(transformed.input)) {
            throw new TypeError("checkpoint requires an array Responses input");
        }
        let insertAt = 0;
        while (
            insertAt < transformed.input.length &&
            isLeadingPromptItem(transformed.input[insertAt])
        ) {
            insertAt += 1;
        }
        transformed.input = [
            ...transformed.input.slice(0, insertAt),
            options.checkpoint,
            ...transformed.input.slice(insertAt),
        ];
    }

    if (options.translateWebSearchTool && Array.isArray(transformed.tools)) {
        const tools = transformed.tools;
        const isWebSearchFunction = (candidate: unknown): boolean =>
            isRecord(candidate) &&
            candidate["type"] === "function" &&
            candidate["name"] === WEB_SEARCH_TOOL_NAME;

        if (tools.some(isWebSearchFunction)) {
            let hasNativeWebSearch = tools.some(
                (candidate) => isRecord(candidate) && candidate["type"] === WEB_SEARCH_TOOL_NAME,
            );
            transformed.tools = tools.flatMap((candidate) => {
                if (isWebSearchFunction(candidate)) {
                    if (hasNativeWebSearch) return [];
                    hasNativeWebSearch = true;
                    return [{ ...MAGPIE_WEB_SEARCH_TOOL }];
                }
                return [candidate];
            });

            const includes = asArray(transformed.include).filter(
                (value): value is string => typeof value === "string",
            );
            for (const value of MAGPIE_WEB_SEARCH_INCLUDES) {
                if (!includes.includes(value)) includes.push(value);
            }
            transformed.include = includes;

            // OpenAI SDK's ToolChoiceTypes omits "web_search" in this version.
            if (isWebSearchFunction(transformed.tool_choice)) {
                transformed.tool_choice = { ...MAGPIE_WEB_SEARCH_TOOL };
            }
        }
    }

    return transformed as T;
}

export function streamMagpieResponses(
    model: Model<"openai-responses">,
    context: TranscriptContext,
    options: MagpieResponsesOptions = {},
    dependencies: MagpieResponsesDependencies = {},
): AssistantMessageEventStream {
    const api = dependencies.api ?? openAIResponsesApi();
    const { transforms, sdkOptions } = splitRequestOptions(options);
    return api.stream(model, context, withRequestTransforms(sdkOptions, transforms));
}

export function streamMagpieResponsesSimple(
    model: Model<"openai-responses">,
    context: TranscriptContext,
    options: MagpieResponsesSimpleOptions = {},
    dependencies: MagpieResponsesDependencies = {},
): AssistantMessageEventStream {
    const api = dependencies.api ?? openAIResponsesApi();
    const { transforms, sdkOptions } = splitRequestOptions(options);
    return api.streamSimple(model, context, withRequestTransforms(sdkOptions, transforms));
}

export async function captureResponsesInput(
    model: Model<"openai-responses">,
    context: TranscriptContext,
    options: Omit<
        MagpieResponsesOptions,
        keyof ResponsesRequestTransforms | "fetch" | "signal" | "onPayload"
    > = {},
    dependencies: MagpieResponsesDependencies = {},
): Promise<unknown[]> {
    const api = dependencies.api ?? openAIResponsesApi();
    const localController = new AbortController();
    let captured: unknown[] | undefined;

    const throwingFetch: typeof globalThis.fetch = () => {
        throw new Error("captureResponsesInput must not perform network requests");
    };

    const stream = api.stream(model, context, {
        ...options,
        apiKey: options.apiKey || "capture",
        fetch: throwingFetch,
        signal: localController.signal,
        onPayload: (payload) => {
            const input = isRecord(payload) ? payload["input"] : undefined;
            if (!Array.isArray(input)) {
                throw new TypeError("Captured Responses payload input must be an array");
            }
            captured = [...input];
            localController.abort(CAPTURE_SENTINEL);
            throw CAPTURE_SENTINEL;
        },
    });

    const terminal = await stream.result();
    if (captured !== undefined) {
        return captured;
    }
    throw new Error(
        terminal.errorMessage || "Failed to capture Responses input before request dispatch",
    );
}
