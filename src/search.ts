/**
 * Web-search protocol helpers shared by Responses streaming and the Pi tool.
 *
 * The module deliberately does not import Pi or provider internals: mode
 * selection, request creation, SSE parsing, and result rendering can be reused
 * by the Responses adapter and the extension entrypoint independently.
 */

import type { Usage } from "@earendil-works/pi-ai";
import { MAGPIE_PROVIDER_ID, normalizeMagpieEndpoint } from "./config.ts";

export const WEB_SEARCH_TOOL_NAME = "web_search";
export const MAGPIE_WEB_SEARCH_TOOL = { type: WEB_SEARCH_TOOL_NAME } as const;
export const MAGPIE_WEB_SEARCH_INCLUDES = [
    "web_search_call.results",
    "web_search_call.action.sources",
] as const;

export type WebSearchModeSetting = "auto" | "native" | "tool";
export type WebSearchToolKind = "native" | "tool" | "none";
export type WebSearchStatus = "searching" | "completed" | "incomplete" | "failed";
export type WebSearchReasoningEffort = "minimal" | "low" | "medium" | "high";

export interface WebSearchModeOptions {
    enabled?: boolean;
    mode?: WebSearchModeSetting;
    provider?: string;
    supportsNativeSearch?: boolean;
    hasToolSearchModel?: boolean;
}

export interface WebSearchSource {
    url: string;
    title?: string;
}

export interface WebSearchCitation extends WebSearchSource {
    startIndex?: number;
    endIndex?: number;
}

export interface WebSearchResult {
    status: WebSearchStatus;
    query?: string;
    queries: string[];
    sources: WebSearchSource[];
    citations: WebSearchCitation[];
    summary: string;
    searchCallCount: number;
    usage?: Usage;
}

export interface WebSearchRequestBodyOptions {
    query: string;
    model: string;
    reasoningEffort?: WebSearchReasoningEffort;
    stream?: boolean;
}

export interface WebSearchRequestOptions extends WebSearchRequestBodyOptions {
    endpoint: string;
    apiKey: string;
}

export interface WebSearchRequest {
    url: string;
    headers: WebSearchRequestHeaders;
    body: {
        model: string;
        input: Array<{
            role: "user";
            content: Array<{ type: "input_text"; text: string }>;
        }>;
        tools: Array<{ type: "web_search" }>;
        include: readonly string[];
        stream: boolean;
        reasoning?: { effort: WebSearchReasoningEffort };
    };
}

export interface WebSearchRequestHeaders {
    accept: string;
    authorization: string;
    "content-type": string;
}

export type WebSearchStreamEvent = Record<string, unknown>;

export type WebSearchFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface WebSearchRunOptions {
    endpoint: string;
    apiKey: string;
    model?: string;
    query: string;
    reasoningEffort?: WebSearchReasoningEffort;
    fetch?: WebSearchFetch;
    signal?: AbortSignal;
    onProgress?: (result: WebSearchResult) => void;
}

interface SearchStreamEvent {
    annotation?: unknown;
    delta?: unknown;
    item?: unknown;
    item_id?: string;
    response?: unknown;
    text?: unknown;
    type?: string;
}

interface SearchStreamItem {
    action?: unknown;
    content?: unknown;
    id?: string;
    type?: string;
}

interface SearchStreamAction {
    query?: string;
    queries?: unknown;
    sources?: unknown;
    type?: string;
    url?: string;
}

interface SearchStreamContent {
    annotations?: unknown;
    text?: string;
    type?: string;
}

interface SearchStreamSourceValue {
    title?: string;
    url?: string;
}

interface SearchStreamAnnotation {
    end_index?: number;
    start_index?: number;
    title?: string;
    type?: string;
    url?: string;
}

interface SearchStreamResponse {
    output?: unknown;
    usage?: unknown;
}

const ERROR_TEXT_LIMIT = 4_096;

/** Select the one search entry point for a turn, following the design matrix. */
export function selectWebSearchMode(options: WebSearchModeOptions): WebSearchToolKind {
    if (options.enabled === false) return "none";
    const mode = options.mode ?? "auto";
    const isMagpie = options.provider === MAGPIE_PROVIDER_ID;
    if (mode === "tool") return "tool";
    if (mode === "native") {
        return isMagpie && options.supportsNativeSearch !== false ? "native" : "none";
    }
    if (!isMagpie) return "tool";
    if (options.supportsNativeSearch !== false) return "native";
    return options.hasToolSearchModel ? "tool" : "none";
}

/** The Responses server tool appended to native-search requests. */
export function nativeWebSearchTool(): { type: "web_search" } {
    return { ...MAGPIE_WEB_SEARCH_TOOL };
}

/**
 * Build the independent search request. It carries only the query as user
 * input and exposes exactly one native server tool, so search cannot recurse.
 */
export function createWebSearchRequestBody(
    options: WebSearchRequestBodyOptions,
): WebSearchRequest["body"] {
    const query = requireQuery(options.query);
    const model = requireModel(options.model);
    const body: WebSearchRequest["body"] = {
        model,
        input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
        tools: [nativeWebSearchTool()],
        include: [...MAGPIE_WEB_SEARCH_INCLUDES],
        stream: options.stream ?? true,
    };
    if (options.reasoningEffort !== undefined) {
        body.reasoning = { effort: options.reasoningEffort };
    }
    return body;
}

/** Build headers, URL, and the independent-search body in one place. */
export function createWebSearchRequest(options: WebSearchRequestOptions): WebSearchRequest {
    return {
        url: `${normalizeMagpieEndpoint(options.endpoint)}/v1/responses`,
        headers: {
            authorization: `Bearer ${options.apiKey}`,
            "content-type": "application/json",
            accept: "text/event-stream",
        },
        body: createWebSearchRequestBody(options),
    };
}

/** Create a stateful reducer for parsed Responses SSE events. */
export function createWebSearchCollector() {
    const seenCallIds = new Set<string>();
    const texts = new Map<string, string>();
    const textOrder: string[] = [];
    const queries: string[] = [];
    const sources: WebSearchSource[] = [];
    const citations: WebSearchCitation[] = [];
    const seenQueries = new Set<string>();
    const seenSourceUrls = new Set<string>();
    const seenCitations = new Set<string>();
    let status: WebSearchStatus = "searching";
    let usage: Usage | undefined;

    const addQuery = (query: unknown): void => {
        const value = stringFrom(query)?.trim();
        if (!value || seenQueries.has(value)) return;
        seenQueries.add(value);
        queries.push(value);
    };

    const addSource = (source: WebSearchSource): void => {
        if (!seenSourceUrls.has(source.url)) {
            seenSourceUrls.add(source.url);
            sources.push(source);
        }
    };

    const addCitation = (citation: WebSearchCitation): void => {
        const key = [
            citation.url,
            citation.title ?? "",
            citation.startIndex ?? "",
            citation.endIndex ?? "",
        ].join("\0");
        if (seenCitations.has(key)) return;
        seenCitations.add(key);
        citations.push(citation);
        if (!seenSourceUrls.has(citation.url)) {
            const source: WebSearchSource = { url: citation.url };
            if (citation.title !== undefined) source.title = citation.title;
            addSource(source);
        }
    };

    const annotation = (value: unknown): WebSearchCitation | undefined => {
        const annotationValue = castObject<SearchStreamAnnotation>(value);
        if (annotationValue?.type !== "url_citation") return undefined;
        const url = stringFrom(annotationValue.url);
        if (!url || !isHttpUrl(url)) return undefined;
        const citation: WebSearchCitation = { url };
        const title = stringFrom(annotationValue.title);
        const startIndex = numberFrom(annotationValue.start_index);
        const endIndex = numberFrom(annotationValue.end_index);
        if (title !== undefined) citation.title = title;
        if (startIndex !== undefined) citation.startIndex = startIndex;
        if (endIndex !== undefined) citation.endIndex = endIndex;
        return citation;
    };

    const source = (value: unknown): WebSearchSource | undefined => {
        const sourceValue = castObject<SearchStreamSourceValue>(value);
        if (!sourceValue) return undefined;
        const url = stringFrom(sourceValue.url);
        if (!url || !isHttpUrl(url)) return undefined;
        const parsedSource: WebSearchSource = { url };
        const title = stringFrom(sourceValue.title);
        if (title !== undefined) parsedSource.title = title;
        return parsedSource;
    };

    const addCallItem = (item: SearchStreamItem): void => {
        if (item.id) seenCallIds.add(item.id);
        const action = castObject<SearchStreamAction>(item.action);
        for (const query of queryValues(action)) addQuery(query);
        for (const value of asArray(action?.sources)) {
            const parsedSource = source(value);
            if (parsedSource) addSource(parsedSource);
        }
        const actionUrl =
            action?.type === "open_page" || action?.type === "find_in_page"
                ? stringFrom(action.url)
                : undefined;
        if (actionUrl) {
            const parsedSource = source({ url: actionUrl });
            if (parsedSource) addSource(parsedSource);
        }
    };

    const addMessageItem = (item: SearchStreamItem): void => {
        const itemId = item.id;
        if (!itemId) return;
        const contents = asArray(item.content);
        const parts: string[] = [];
        for (const part of contents) {
            const content = castObject<SearchStreamContent>(part);
            if (content?.type !== "output_text") continue;
            const text = stringFrom(content.text);
            if (text) parts.push(text);
            for (const value of asArray(content.annotations)) {
                const citation = annotation(value);
                if (citation) addCitation(citation);
            }
        }
        if (parts.length > 0) setText(itemId, parts.join(""));
    };

    const collectResponseOutput = (response: unknown): void => {
        const parsedResponse = castObject<SearchStreamResponse>(response);
        const parsedUsage = parseSearchUsage(parsedResponse?.usage);
        if (parsedUsage !== undefined) usage = parsedUsage;
        for (const item of asArray(parsedResponse?.output)) {
            const parsedItem = castObject<SearchStreamItem>(item);
            if (!parsedItem) continue;
            if (parsedItem.type === "web_search_call") {
                addCallItem(parsedItem);
            } else if (parsedItem.type === "message") {
                addMessageItem(parsedItem);
            }
        }
    };

    const setText = (itemId: string, text: string): void => {
        if (!texts.has(itemId)) textOrder.push(itemId);
        texts.set(itemId, text);
    };

    const appendText = (itemId: string, text: string): void => {
        if (!texts.has(itemId)) textOrder.push(itemId);
        texts.set(itemId, (texts.get(itemId) ?? "") + text);
    };

    const add = (event: WebSearchStreamEvent): WebSearchResult => {
        const parsedEvent = castObject<SearchStreamEvent>(event);
        const type = parsedEvent?.type;
        if (!type) return result();

        if (type === "response.output_item.added" || type === "response.output_item.done") {
            const item = castObject<SearchStreamItem>(parsedEvent?.item);
            if (item) {
                if (item.type === "web_search_call") addCallItem(item);
                if (item.type === "message") addMessageItem(item);
            }
        } else if (type.startsWith("response.web_search_call.")) {
            const itemId = parsedEvent?.item_id;
            if (itemId) seenCallIds.add(itemId);
        } else if (type === "response.output_text.delta") {
            const itemId = parsedEvent?.item_id;
            if (itemId && typeof parsedEvent?.delta === "string")
                appendText(itemId, parsedEvent.delta);
        } else if (type === "response.output_text.annotation.added") {
            const citation = annotation(parsedEvent?.annotation);
            if (citation) addCitation(citation);
        } else if (type === "response.output_text.done") {
            const itemId = parsedEvent?.item_id;
            if (itemId && typeof parsedEvent?.text === "string") setText(itemId, parsedEvent.text);
        } else if (type === "response.completed") {
            if (status === "searching") status = "completed";
            collectResponseOutput(parsedEvent?.response);
        } else if (type === "response.incomplete") {
            if (status === "searching") status = "incomplete";
            collectResponseOutput(parsedEvent?.response);
        } else if (type === "response.failed" || type === "error") {
            if (status === "searching") status = "failed";
        }

        return result();
    };

    function result(): WebSearchResult {
        const searchResult: WebSearchResult = {
            status,
            queries: [...queries],
            sources: sources.map((value) => ({ ...value })),
            citations: citations.map((value) => ({ ...value })),
            summary: textOrder
                .map((itemId) => texts.get(itemId) ?? "")
                .filter((value) => value.trim().length > 0)
                .join("\n\n"),
            searchCallCount: seenCallIds.size,
        };
        const query = queries[0];
        if (query !== undefined) searchResult.query = query;
        if (usage !== undefined) {
            searchResult.usage = { ...usage, cost: { ...usage.cost } };
        }
        return searchResult;
    }

    return { add, result };
}

/** Parse an SSE body into Responses event objects. */
export async function* parseWebSearchSse(
    stream: ReadableStream<Uint8Array>,
): AsyncGenerator<WebSearchStreamEvent> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let match = /\r?\n\r?\n/.exec(buffer);
            while (match !== null) {
                const frame = buffer.slice(0, match.index);
                buffer = buffer.slice(match.index + match[0].length);
                const event = parseSseFrame(frame);
                if (event) yield event;
                match = /\r?\n\r?\n/.exec(buffer);
            }
        }
        buffer += decoder.decode();
        const event = parseSseFrame(buffer);
        if (event) yield event;
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}

/** Consume an SSE stream, invoking `onEvent` after each parsed event. */
export async function readWebSearchStream(
    stream: ReadableStream<Uint8Array>,
    onEvent: (event: WebSearchStreamEvent, result: WebSearchResult) => void,
    signal?: AbortSignal,
): Promise<WebSearchResult> {
    signal?.throwIfAborted();
    const collector = createWebSearchCollector();
    for await (const event of parseWebSearchSse(stream)) {
        signal?.throwIfAborted();
        const result = collector.add(event);
        onEvent(event, result);
        signal?.throwIfAborted();
    }
    return collector.result();
}

/** Run one independent native-search request and collect its final result. */
export async function runWebSearch(options: WebSearchRunOptions): Promise<WebSearchResult> {
    const model = requireModel(options.model);
    const requestInput: WebSearchRequestOptions = {
        endpoint: options.endpoint,
        apiKey: options.apiKey,
        query: options.query,
        model,
        ...(options.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: options.reasoningEffort }),
    };
    const request = createWebSearchRequest(requestInput);
    options.signal?.throwIfAborted();

    const response = await (options.fetch ?? fetch)(request.url, {
        method: "POST",
        headers: new Headers([
            ["accept", request.headers.accept],
            ["authorization", request.headers.authorization],
            ["content-type", request.headers["content-type"]],
        ]),
        body: JSON.stringify(request.body),
        signal: options.signal ?? null,
    });
    if (!response.ok) {
        const errorText = (await response.text()).slice(0, ERROR_TEXT_LIMIT);
        throw new Error(
            `Web search request failed (${response.status}): ${errorText || response.statusText}`,
        );
    }
    const body = response.body;
    if (!body) throw new Error("Web search response has no body");
    let lastProgressKey: string | undefined;
    return await readWebSearchStream(
        body,
        (_event, result) => {
            if (!options.onProgress) return;
            const key = `${result.status}\0${result.queries.length}\0${result.sources.length}\0${result.citations.length}\0${result.searchCallCount}`;
            if (key === lastProgressKey) return;
            lastProgressKey = key;
            options.onProgress(result);
        },
        options.signal,
    );
}

/** Format deduplicated citations followed by remaining unique sources as markdown bullets. */
export function formatWebSearchSourceLinks(
    result: Pick<WebSearchResult, "citations" | "sources">,
): string[] {
    const seen = new Set<string>();
    const links: string[] = [];
    for (const entry of [...result.citations, ...result.sources]) {
        if (seen.has(entry.url)) continue;
        seen.add(entry.url);
        const label = entry.title?.trim() || hostnameFrom(entry.url) || entry.url;
        links.push(`- [${escapeMarkdownLinkText(label)}](${escapeMarkdownUrl(entry.url)})`);
    }
    return links;
}

/** Render a tool result with a plain summary and clickable source links. */
export function renderWebSearchResult(result: WebSearchResult): string {
    const lines: string[] = [];
    const summary = result.summary.trim();
    if (summary) lines.push(summary);
    else
        lines.push(
            result.status === "completed"
                ? "No web search result was returned."
                : `Web search ${result.status}.`,
        );

    const links = formatWebSearchSourceLinks(result);
    if (links.length > 0) {
        lines.push("", "Sources:", ...links);
    }
    return lines.join("\n");
}

function requireQuery(query: string): string {
    const value = query.trim();
    if (!value) throw new Error("Web search query cannot be empty");
    return value;
}

function requireModel(model: string | undefined): string {
    const value = model?.trim();
    if (!value) throw new Error("Web search model is not configured");
    return value;
}

function parseSseFrame(frame: string): WebSearchStreamEvent | undefined {
    const data: string[] = [];
    for (const rawLine of frame.split(/\r?\n/)) {
        if (!rawLine.startsWith("data:")) continue;
        data.push(rawLine.slice(rawLine.startsWith("data: ") ? 6 : 5));
    }
    if (data.length === 0 || data.join("\n").trim() === "[DONE]") return undefined;
    try {
        const parsed = JSON.parse(data.join("\n")) as unknown;
        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

function queryValues(action: SearchStreamAction | undefined): readonly unknown[] {
    if (Array.isArray(action?.queries)) return action?.queries as readonly unknown[];
    const query = action?.query;
    if (typeof query === "string") return [query];
    return [];
}

function castObject<T extends object>(value: unknown): T | undefined {
    return isRecord(value) ? (value as T) : undefined;
}

function asArray(value: unknown): readonly unknown[] {
    return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringFrom(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function numberFrom(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumberFrom(value: unknown): number | undefined {
    const num = numberFrom(value);
    return num !== undefined && num >= 0 ? num : undefined;
}

interface SearchStreamUsage {
    input_tokens?: unknown;
    output_tokens?: unknown;
    total_tokens?: unknown;
    input_tokens_details?: unknown;
    output_tokens_details?: unknown;
}

interface SearchStreamUsageDetails {
    cached_tokens?: unknown;
    cache_write_tokens?: unknown;
    reasoning_tokens?: unknown;
}

function parseSearchUsage(value: unknown): Usage | undefined {
    const record = castObject<SearchStreamUsage>(value);
    if (!record) return undefined;
    const rawInput = nonNegativeNumberFrom(record.input_tokens);
    const output = nonNegativeNumberFrom(record.output_tokens);
    if (rawInput === undefined || output === undefined) return undefined;
    const inputDetails = castObject<SearchStreamUsageDetails>(record.input_tokens_details);
    const outputDetails = castObject<SearchStreamUsageDetails>(record.output_tokens_details);
    const cacheRead = nonNegativeNumberFrom(inputDetails?.cached_tokens) ?? 0;
    const cacheWrite = nonNegativeNumberFrom(inputDetails?.cache_write_tokens) ?? 0;
    const reasoning = nonNegativeNumberFrom(outputDetails?.reasoning_tokens);
    const totalTokens = nonNegativeNumberFrom(record.total_tokens) ?? rawInput + output;
    return {
        input: Math.max(0, rawInput - cacheRead - cacheWrite),
        output,
        cacheRead,
        cacheWrite,
        ...(reasoning === undefined ? {} : { reasoning }),
        totalTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
}

function isHttpUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

function hostnameFrom(value: string): string | undefined {
    try {
        return new URL(value).hostname;
    } catch {
        return undefined;
    }
}

function escapeMarkdownLinkText(value: string): string {
    return value.replace(/[[\]\\]/g, "\\$&").replace(/\s+/g, " ");
}

function escapeMarkdownUrl(value: string): string {
    return value.replace(/[()\s]/g, (character) =>
        character === "(" ? "%28" : character === ")" ? "%29" : "%20",
    );
}
