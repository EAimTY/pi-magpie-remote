import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { calculateCost, type Usage } from "@earendil-works/pi-ai";
import type {
    CompactionEntry,
    CompactionResult,
    ContextEditEntry,
    ExtensionContext,
    SessionBeforeCompactEvent,
    SessionBeforeCompactResult,
    SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import {
    parseCompactionCheckpoint,
    REMOTE_COMPACTION_UNREADABLE_SUMMARY,
    type RemoteCompactionCheckpoint,
} from "./compaction-protocol.ts";
import {
    MAGPIE_GATEWAY_URL_ENV,
    MAGPIE_PROVIDER_ID,
    matchesModelGlobs,
    normalizeMagpieEndpoint,
} from "./config.ts";

const REMOTE_COMPACTION_FORMAT = "magpie-remote-compaction";

export interface RemoteCompactionFallbackPatch {
    messagesToSummarize: readonly AgentMessage[];
}

export type RemoteContextRecovery =
    { kind: "raw"; messages: AgentMessage[] } | { kind: "summary" } | { kind: "unsafe" };

export interface RemoteCompactionIdentity {
    endpoint: string;
    model: string;
}

export interface RemoteCompactionRequest {
    sessionId: string;
    identity: RemoteCompactionIdentity;
    history: readonly AgentMessage[];
    previousSummary?: string;
    checkpoint?: RemoteCompactionCheckpoint;
    customInstructions?: string;
    reason: SessionBeforeCompactEvent["reason"];
    signal: AbortSignal;
}

export interface RemoteCompactionResponse {
    checkpoint: RemoteCompactionCheckpoint;
    summary: string;
    usage?: Usage;
}

export type RemoteCompactionTransport = (
    request: RemoteCompactionRequest,
) => Promise<RemoteCompactionResponse>;

export interface RemoteCompactionDetails {
    format: typeof REMOTE_COMPACTION_FORMAT;
    checkpoint: RemoteCompactionCheckpoint;
    endpoint: string;
    model: string;
    sessionId: string;
    historyBoundaryEntryId: string;
    tokensBefore: number;
    usage?: Usage;
}

export interface RemoteCompactionHookOptions {
    transport: RemoteCompactionTransport;
    modelPatterns: readonly string[];
    identity?: (
        event: SessionBeforeCompactEvent,
        context: ExtensionContext,
    ) => RemoteCompactionIdentity | undefined;
}

function aborted(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

interface UsageCostCandidate {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    total?: unknown;
}

interface UsageCandidate {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    totalTokens?: unknown;
    cost?: unknown;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function optionalUsage(value: unknown): Usage | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const usage = value as UsageCandidate;
    if (typeof usage.cost !== "object" || usage.cost === null) return undefined;
    const cost = usage.cost as UsageCostCandidate;
    if (
        !isFiniteNumber(usage.input) ||
        !isFiniteNumber(usage.output) ||
        !isFiniteNumber(usage.cacheRead) ||
        !isFiniteNumber(usage.cacheWrite) ||
        !isFiniteNumber(usage.totalTokens) ||
        !isFiniteNumber(cost.input) ||
        !isFiniteNumber(cost.output) ||
        !isFiniteNumber(cost.cacheRead) ||
        !isFiniteNumber(cost.cacheWrite) ||
        !isFiniteNumber(cost.total)
    ) {
        return undefined;
    }
    return value as Usage;
}

export function parseRemoteCompactionDetails(value: unknown): RemoteCompactionDetails | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const candidate = value as Record<string, unknown>;
    const {
        format,
        endpoint: endpointValue,
        model,
        sessionId,
        historyBoundaryEntryId,
        tokensBefore,
        checkpoint: checkpointValue,
        usage: usageValue,
    } = candidate;
    if (
        format !== REMOTE_COMPACTION_FORMAT ||
        typeof endpointValue !== "string" ||
        typeof model !== "string" ||
        typeof sessionId !== "string" ||
        typeof historyBoundaryEntryId !== "string" ||
        endpointValue.length === 0 ||
        model.length === 0 ||
        sessionId.length === 0 ||
        historyBoundaryEntryId.length === 0 ||
        typeof tokensBefore !== "number" ||
        !Number.isSafeInteger(tokensBefore) ||
        tokensBefore < 0
    ) {
        return undefined;
    }
    const checkpoint = parseCompactionCheckpoint(checkpointValue);
    if (!checkpoint) return undefined;

    let endpoint: string;
    try {
        endpoint = normalizeMagpieEndpoint(endpointValue);
    } catch {
        return undefined;
    }

    const details: RemoteCompactionDetails = {
        format: REMOTE_COMPACTION_FORMAT,
        checkpoint,
        endpoint,
        model,
        sessionId,
        historyBoundaryEntryId,
        tokensBefore,
    };
    const usage = optionalUsage(usageValue);
    if (usage !== undefined) details.usage = usage;
    return details;
}

function sameIdentity(left: RemoteCompactionIdentity, right: RemoteCompactionIdentity): boolean {
    if (left.model !== right.model) return false;
    try {
        return normalizeMagpieEndpoint(left.endpoint) === normalizeMagpieEndpoint(right.endpoint);
    } catch {
        return false;
    }
}

function latestCompactionEntry(entries: readonly SessionEntry[]): CompactionEntry | undefined {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry?.type === "compaction") return entry;
    }
    return undefined;
}

function identityFromContext(
    _event: SessionBeforeCompactEvent,
    context: ExtensionContext,
): RemoteCompactionIdentity | undefined {
    const model = context.model;
    if (!model || model.provider !== MAGPIE_PROVIDER_ID || model.baseUrl === undefined)
        return undefined;
    const endpointOverride = process.env[MAGPIE_GATEWAY_URL_ENV]?.trim();
    try {
        return {
            endpoint: normalizeMagpieEndpoint(endpointOverride || model.baseUrl),
            model: model.id,
        };
    } catch {
        return undefined;
    }
}

function compactedHistory(event: SessionBeforeCompactEvent): readonly AgentMessage[] {
    return [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
}

function hasCompleteToolPairs(messages: readonly AgentMessage[]): boolean {
    const seenCalls = new Set<string>();
    const seenResults = new Set<string>();
    for (const message of messages) {
        if (message.role === "assistant") {
            for (const content of message.content) {
                if (content.type !== "toolCall") continue;
                if (seenCalls.has(content.id)) return false;
                seenCalls.add(content.id);
            }
        } else if (message.role === "toolResult") {
            if (!seenCalls.has(message.toolCallId) || seenResults.has(message.toolCallId)) {
                return false;
            }
            seenResults.add(message.toolCallId);
        }
    }
    return seenCalls.size === seenResults.size;
}

function sameMessages(left: readonly AgentMessage[], right: readonly AgentMessage[]): boolean {
    return (
        left.length === right.length &&
        left.every((message, index) => isDeepStrictEqual(message, right[index]))
    );
}

function endsWithMessages(
    messages: readonly AgentMessage[],
    suffix: readonly AgentMessage[],
): boolean {
    if (suffix.length === 0) return true;
    return suffix.length <= messages.length && sameMessages(messages.slice(-suffix.length), suffix);
}

function collectRawMessages(
    entries: readonly SessionEntry[],
    ranges: readonly (readonly [number, number])[],
): readonly AgentMessage[] {
    const edits = new Map<string, ContextEditEntry>();
    for (const entry of entries) {
        if (entry.type === "context_edit") edits.set(entry.targetId, entry);
    }

    const messages: AgentMessage[] = [];
    for (const [startIndex, endIndex] of ranges) {
        for (let index = startIndex; index < endIndex; index += 1) {
            const entry = entries[index];
            if (!entry || entry.type === "compaction" || entry.type === "context_edit") continue;
            for (const message of projectedRawMessages(entry, edits)) {
                if (message.role !== "system") messages.push(message);
            }
        }
    }
    return messages;
}

function rawMessagesBefore(
    entries: readonly SessionEntry[],
    boundaryEntryId: string,
): readonly AgentMessage[] | undefined {
    const boundaryIndex = entries.findIndex((entry) => entry.id === boundaryEntryId);
    if (boundaryIndex < 0) return undefined;
    return collectRawMessages(entries, [[0, boundaryIndex]]);
}

function rawMessagesRetainedByCompaction(
    entries: readonly SessionEntry[],
    compaction: CompactionEntry,
    boundaryEntryId: string,
): readonly AgentMessage[] | undefined {
    const boundaryIndex = entries.findIndex((entry) => entry.id === boundaryEntryId);
    const compactionIndex = entries.findIndex((entry) => entry.id === compaction.id);
    if (boundaryIndex < 0 || compactionIndex < 0 || boundaryIndex > compactionIndex) {
        return undefined;
    }
    return collectRawMessages(entries, [
        [boundaryIndex, compactionIndex],
        [compactionIndex + 1, entries.length],
    ]);
}

interface RemoteCompactionRecord {
    entry: CompactionEntry;
    details: RemoteCompactionDetails;
}

function latestRemoteCompactionRecord(
    entries: readonly SessionEntry[],
): RemoteCompactionRecord | undefined {
    const entry = latestCompactionEntry(entries);
    const details = entry ? parseRemoteCompactionDetails(entry.details) : undefined;
    return entry && details ? { entry, details } : undefined;
}

function hasCompleteSummary(messages: readonly AgentMessage[], expectedSummary?: string): boolean {
    const summary = messages.find((message) => message.role === "compactionSummary");
    if (summary?.role !== "compactionSummary") return false;
    const text = summary.summary.trim();
    return (
        text.length > 0 &&
        text !== REMOTE_COMPACTION_UNREADABLE_SUMMARY &&
        summary.tokensBefore >= 0 &&
        (expectedSummary === undefined || text === expectedSummary.trim())
    );
}

export function latestRemoteCompactionDetails(
    entries: readonly SessionEntry[],
): RemoteCompactionDetails | undefined {
    return latestRemoteCompactionRecord(entries)?.details;
}

function projectedRawMessages(
    entry: SessionEntry,
    edits: ReadonlyMap<string, ContextEditEntry>,
): readonly AgentMessage[] {
    const edit = edits.get(entry.id);
    const messages = sessionEntryToContextMessages(entry);
    if (!edit) return messages;
    const replacement = edit.replacement;
    if (replacement === null) return [];
    return messages.map((message) => {
        if (
            message.role !== "user" &&
            message.role !== "assistant" &&
            message.role !== "toolResult" &&
            message.role !== "custom"
        ) {
            return message;
        }
        return { ...message, content: replacement.content } as AgentMessage;
    });
}

export function recoverRemoteFallbackPreparation(
    event: SessionBeforeCompactEvent,
): RemoteCompactionFallbackPatch | undefined {
    const messages = rawMessagesBefore(event.branchEntries, event.preparation.firstKeptEntryId);
    if (!messages) return undefined;

    if (
        messages.length === 0 ||
        !hasCompleteToolPairs(messages) ||
        !endsWithMessages(messages, compactedHistory(event))
    ) {
        return undefined;
    }

    const { turnPrefixMessages } = event.preparation;
    if (turnPrefixMessages.length > 0) {
        const rebuilt = [...messages];
        rebuilt.splice(-turnPrefixMessages.length);
        return { messagesToSummarize: rebuilt };
    }
    return { messagesToSummarize: [...messages] };
}

function prepareRemoteFallback(event: SessionBeforeCompactEvent): boolean {
    const patch = recoverRemoteFallbackPreparation(event);
    if (!patch) return false;
    const preparation = event.preparation;
    preparation.messagesToSummarize = [...patch.messagesToSummarize];
    delete preparation.previousSummary;
    return true;
}

function fallbackAfterRemoteFailure(
    event: SessionBeforeCompactEvent,
    hasRemoteDetails: boolean,
): SessionBeforeCompactResult | undefined {
    if (!hasRemoteDetails) return undefined;
    if (prepareRemoteFallback(event)) return undefined;
    return { cancel: true };
}

export function remoteCompactionResult(
    response: RemoteCompactionResponse,
    event: SessionBeforeCompactEvent,
    identity: RemoteCompactionIdentity,
    sessionId: string,
): CompactionResult<RemoteCompactionDetails> {
    const details: RemoteCompactionDetails = {
        format: REMOTE_COMPACTION_FORMAT,
        checkpoint: response.checkpoint,
        endpoint: identity.endpoint,
        model: identity.model,
        sessionId,
        historyBoundaryEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
    };
    if (response.usage !== undefined) details.usage = response.usage;
    return {
        summary: response.summary,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        details,
        ...(response.usage === undefined ? {} : { usage: response.usage }),
    };
}

export async function handleRemoteCompaction(
    event: SessionBeforeCompactEvent,
    context: ExtensionContext,
    options: RemoteCompactionHookOptions,
): Promise<SessionBeforeCompactResult | undefined> {
    if (event.signal.aborted) return { cancel: true };

    const previous = latestCompactionEntry(event.branchEntries);
    const previousDetails = previous ? parseRemoteCompactionDetails(previous.details) : undefined;
    const hasRemoteDetails = previousDetails !== undefined;

    const model = context.model;
    if (!model || model.provider !== MAGPIE_PROVIDER_ID) {
        return fallbackAfterRemoteFailure(event, hasRemoteDetails);
    }
    if (!matchesModelGlobs(model.id, options.modelPatterns)) {
        return fallbackAfterRemoteFailure(event, hasRemoteDetails);
    }

    const sessionId = context.sessionManager.getSessionId();
    if (previousDetails && previousDetails.sessionId !== sessionId) {
        return fallbackAfterRemoteFailure(event, true);
    }

    const identity = (options.identity ?? identityFromContext)(event, context);
    const firstKeptEntryId = event.preparation.firstKeptEntryId;
    if (!identity || !event.branchEntries.some((entry) => entry.id === firstKeptEntryId)) {
        return fallbackAfterRemoteFailure(event, hasRemoteDetails);
    }

    if (previousDetails) {
        const boundaryMatches =
            previous?.firstKeptEntryId === previousDetails.historyBoundaryEntryId &&
            event.branchEntries.some(
                (entry) => entry.id === previousDetails.historyBoundaryEntryId,
            );
        if (!sameIdentity(previousDetails, identity) || !boundaryMatches) {
            return fallbackAfterRemoteFailure(event, true);
        }
    }

    const request: RemoteCompactionRequest = {
        sessionId,
        identity,
        history: compactedHistory(event),
        reason: event.reason,
        signal: event.signal,
    };
    if (previousDetails?.checkpoint) request.checkpoint = previousDetails.checkpoint;
    const trimmedPreviousSummary = previous?.summary?.trim();
    if (
        !previousDetails?.checkpoint &&
        previous &&
        trimmedPreviousSummary &&
        trimmedPreviousSummary !== REMOTE_COMPACTION_UNREADABLE_SUMMARY
    ) {
        request.previousSummary = previous.summary;
    }
    if (event.customInstructions !== undefined) {
        request.customInstructions = event.customInstructions;
    }

    let response: RemoteCompactionResponse;
    try {
        response = await options.transport(request);
        event.signal.throwIfAborted();
        const checkpoint = parseCompactionCheckpoint(response.checkpoint);
        if (
            !checkpoint ||
            typeof response.summary !== "string" ||
            response.summary.trim().length === 0
        ) {
            return fallbackAfterRemoteFailure(event, hasRemoteDetails);
        }
        const parsedUsage = optionalUsage(response.usage);
        let usage: Usage | undefined;
        if (parsedUsage !== undefined) {
            usage = { ...parsedUsage, cost: { ...parsedUsage.cost } };
            if (model.cost) calculateCost(model, usage);
        }
        response = {
            checkpoint,
            summary: response.summary,
            ...(usage === undefined ? {} : { usage }),
        };
    } catch (error) {
        if (event.signal.aborted || aborted(error)) return { cancel: true };
        return fallbackAfterRemoteFailure(event, hasRemoteDetails);
    }

    return {
        compaction: remoteCompactionResult(response, event, identity, sessionId),
    };
}

export function createRemoteCompactionHandler(
    options: RemoteCompactionHookOptions,
): (
    event: SessionBeforeCompactEvent,
    context: ExtensionContext,
) => Promise<SessionBeforeCompactResult | undefined> {
    return (event, context) => handleRemoteCompaction(event, context, options);
}

export function remoteCompactionDetailsOnBranch(
    details: unknown,
    identity: RemoteCompactionIdentity,
    sessionId: string,
    entries: readonly SessionEntry[],
): RemoteCompactionDetails | undefined {
    const parsed = parseRemoteCompactionDetails(details);
    if (!parsed || parsed.sessionId !== sessionId || !sameIdentity(parsed, identity))
        return undefined;
    const latest = latestRemoteCompactionRecord(entries);
    if (!latest || !isDeepStrictEqual(latest.details, parsed)) return undefined;
    const boundaryExists = entries.some((entry) => entry.id === parsed.historyBoundaryEntryId);
    return latest.entry.firstKeptEntryId === parsed.historyBoundaryEntryId && boundaryExists
        ? parsed
        : undefined;
}

export function restoredRemoteContext(
    details: unknown,
    messages: readonly AgentMessage[],
    identity: RemoteCompactionIdentity,
    sessionId: string,
): { checkpoint: RemoteCompactionCheckpoint; retained: readonly AgentMessage[] } | undefined {
    const parsed = parseRemoteCompactionDetails(details);
    if (!parsed || parsed.sessionId !== sessionId || !sameIdentity(parsed, identity))
        return undefined;
    const retained = messages.filter((message) => message.role !== "compactionSummary");
    return { checkpoint: parsed.checkpoint, retained };
}

export function recoverRemoteContext(
    entries: readonly SessionEntry[],
    messages: readonly AgentMessage[],
): RemoteContextRecovery | undefined {
    const record = latestRemoteCompactionRecord(entries);
    if (!record) return undefined;

    const boundaryEntryId = record.entry.firstKeptEntryId;
    const prefix = rawMessagesBefore(entries, boundaryEntryId);
    const expectedRetained = rawMessagesRetainedByCompaction(
        entries,
        record.entry,
        boundaryEntryId,
    );
    const retained = messages.filter((message) => message.role !== "compactionSummary");
    let leadingSystemCount = 0;
    while (retained[leadingSystemCount]?.role === "system") leadingSystemCount += 1;
    const anchoredRetained = retained.slice(leadingSystemCount);
    const anchored =
        expectedRetained !== undefined &&
        expectedRetained.length > 0 &&
        expectedRetained.length <= anchoredRetained.length &&
        sameMessages(anchoredRetained.slice(0, expectedRetained.length), expectedRetained);
    if (
        prefix &&
        prefix.length > 0 &&
        anchored &&
        hasCompleteToolPairs([...prefix, ...anchoredRetained])
    ) {
        return {
            kind: "raw",
            messages: [
                ...retained.slice(0, leadingSystemCount),
                ...prefix,
                ...retained.slice(leadingSystemCount),
            ],
        };
    }
    if (hasCompleteSummary(messages, record.entry.summary)) return { kind: "summary" };
    return { kind: "unsafe" };
}
