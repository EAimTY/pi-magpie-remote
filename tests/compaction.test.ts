import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
    CompactionEntry,
    ExtensionContext,
    SessionBeforeCompactEvent,
    SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { buildSessionContext } from "@earendil-works/pi-coding-agent";
import {
    createRemoteCompactionHandler,
    parseRemoteCompactionDetails,
    type RemoteCompactionDetails,
    type RemoteCompactionHookOptions,
    type RemoteCompactionRequest,
    type RemoteCompactionResponse,
    recoverRemoteContext,
    recoverRemoteFallbackPreparation,
    remoteCompactionDetailsOnBranch,
    restoredRemoteContext,
} from "../src/compaction.ts";
import {
    REMOTE_COMPACTION_UNREADABLE_SUMMARY,
    type RemoteCompactionCheckpoint,
} from "../src/compaction-protocol.ts";
import { MAGPIE_GATEWAY_URL_ENV } from "../src/config.ts";

const checkpoint: RemoteCompactionCheckpoint = {
    type: "compaction",
    encrypted_content: "opaque-checkpoint",
    id: "cp_1",
    extensions: { handoff: true },
};

const response: RemoteCompactionResponse = {
    checkpoint,
    summary: "Earlier work is summarized.",
    usage: {
        input: 100,
        output: 20,
        cacheRead: 10,
        cacheWrite: 5,
        totalTokens: 135,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
};

const history: AgentMessage[] = [
    { role: "user", content: "old request", timestamp: 1 },
    {
        role: "assistant",
        content: [
            {
                type: "toolCall",
                id: "call_1",
                name: "read",
                arguments: { path: "a.ts" },
            },
        ],
        api: "openai-responses",
        provider: "magpie",
        model: "codex/gpt-6-luna",
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 2,
    },
    {
        role: "toolResult",
        content: [{ type: "text", text: "file text" }],
        toolCallId: "call_1",
        toolName: "read",
        isError: false,
        timestamp: 3,
    },
    { role: "user", content: "follow-up", timestamp: 4 },
];

function userMessage(text: string, timestamp: number): AgentMessage {
    return { role: "user", content: text, timestamp };
}

function messageEntry(
    id: string,
    message: AgentMessage,
    parentId: string | null = null,
): SessionEntry {
    return {
        id,
        parentId,
        timestamp: new Date(0).toISOString(),
        type: "message",
        message,
    };
}

function markerEntry(id: string, parentId: string | null = null): SessionEntry {
    return messageEntry(id, userMessage(id, 0), parentId);
}

function compactionEntry(
    id: string,
    details: unknown,
    overrides: Partial<CompactionEntry> = {},
): CompactionEntry {
    return {
        id,
        parentId: null,
        timestamp: new Date(0).toISOString(),
        type: "compaction",
        summary: "previous",
        firstKeptEntryId: "kept",
        tokensBefore: 10,
        details,
        ...overrides,
    };
}

function event(
    entries: SessionEntry[] = [markerEntry("root"), markerEntry("kept")],
): SessionBeforeCompactEvent {
    return {
        type: "session_before_compact",
        preparation: {
            firstKeptEntryId: "kept",
            messagesToSummarize: history.slice(0, 3),
            turnPrefixMessages: [],
            isSplitTurn: false,
            tokensBefore: 900,
            fileOps: { read: new Set(), edited: new Set(), written: new Set() },
            settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 200 },
        },
        branchEntries: entries,
        customInstructions: "focus on decisions",
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
    };
}

function context(
    provider = "magpie",
    modelId = "codex/gpt-6-luna",
    cost = { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 1 },
): ExtensionContext {
    return {
        model: {
            id: modelId,
            provider,
            baseUrl: "https://gateway.example/v1",
            cost,
        },
        sessionManager: {
            getSessionId: () => "session-1",
        },
    } as ExtensionContext;
}

function hook(
    transport: RemoteCompactionHookOptions["transport"],
    identity?: RemoteCompactionHookOptions["identity"],
): ReturnType<typeof createRemoteCompactionHandler> {
    return createRemoteCompactionHandler({
        transport,
        modelPatterns: ["codex/*"],
        ...(identity ? { identity } : {}),
    });
}

test("accepts a remote result, persists the checkpoint without version/tokensAfter, and computes cost", async () => {
    const requests: RemoteCompactionRequest[] = [];
    const inputResponse = structuredClone(response);
    const handler = hook(async (request) => {
        requests.push(structuredClone(request));
        return inputResponse;
    });

    const result = await handler(event(), context());
    const details = result?.compaction?.details as RemoteCompactionDetails | undefined;
    assert.equal(result?.compaction?.firstKeptEntryId, "kept");
    assert.equal(result?.compaction?.tokensBefore, 900);
    assert.equal(details?.format, "magpie-remote-compaction");
    assert.equal("version" in (details ?? {}), false);
    assert.equal("tokensAfter" in (details ?? {}), false);
    assert.deepEqual(details?.checkpoint, checkpoint);
    assert.equal(details?.endpoint, "https://gateway.example");
    assert.equal(details?.model, "codex/gpt-6-luna");
    assert.equal(details?.sessionId, "session-1");
    assert.equal(details?.historyBoundaryEntryId, "kept");

    const expectedCost = {
        input: (2 / 1_000_000) * 100,
        output: (10 * 20) / 1_000_000,
        cacheRead: (0.5 / 1_000_000) * 10,
        cacheWrite: (1 * 5) / 1_000_000,
        total:
            (2 / 1_000_000) * 100 +
            (10 * 20) / 1_000_000 +
            (0.5 / 1_000_000) * 10 +
            (1 * 5) / 1_000_000,
        totalFromProvider: false,
    };
    assert.deepEqual(details?.usage?.cost, expectedCost);
    assert.deepEqual(result?.compaction?.usage?.cost, expectedCost);
    // Original response usage was cloned before calculateCost mutated it.
    assert.equal(inputResponse.usage?.cost.total, 0);

    const persisted = parseRemoteCompactionDetails(details);
    assert.deepEqual((persisted?.checkpoint as { extensions?: unknown } | undefined)?.extensions, {
        handoff: true,
    });

    const request = requests[0];
    assert.equal(request?.sessionId, "session-1");
    assert.deepEqual(request?.history, history.slice(0, 3));
    assert.equal(request?.previousSummary, undefined);
    assert.equal(request?.checkpoint, undefined);
    assert.equal(request?.customInstructions, "focus on decisions");
});

test("accepts a summary-less remote compaction checkpoint instead of falling back", async () => {
    const opaque: RemoteCompactionCheckpoint = {
        type: "compaction",
        encrypted_content: "opaque-only",
    };
    const handler = hook(async () => ({
        checkpoint: opaque,
        summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
    }));

    const result = await handler(event(), context());
    assert.equal(result?.cancel, undefined);
    assert.equal(result?.compaction?.summary, REMOTE_COMPACTION_UNREADABLE_SUMMARY);
    assert.deepEqual(
        (result?.compaction?.details as RemoteCompactionDetails | undefined)?.checkpoint,
        opaque,
    );
});

test("continues from a matching checkpoint and omits its duplicate readable summary", async () => {
    const previousDetails: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "root",
        tokensBefore: 10,
    };
    const requests: RemoteCompactionRequest[] = [];
    const handler = hook(async (request) => {
        requests.push(structuredClone(request));
        return structuredClone(response);
    });

    await handler(
        event([
            markerEntry("root"),
            markerEntry("kept"),
            compactionEntry("old", previousDetails, { firstKeptEntryId: "root" }),
        ]),
        context(),
    );
    assert.deepEqual(requests[0]?.checkpoint, checkpoint);
    assert.equal(requests[0]?.previousSummary, undefined);
});

test("persists the runtime endpoint override with the checkpoint", async () => {
    const originalEndpoint = process.env[MAGPIE_GATEWAY_URL_ENV];
    process.env[MAGPIE_GATEWAY_URL_ENV] = "https://override.example/v1";
    const requests: RemoteCompactionRequest[] = [];
    const handler = hook(async (request) => {
        requests.push(structuredClone(request));
        return structuredClone(response);
    });

    try {
        const result = await handler(event(), context());
        assert.equal(requests[0]?.identity.endpoint, "https://override.example");
        assert.equal(
            (result?.compaction?.details as RemoteCompactionDetails | undefined)?.endpoint,
            "https://override.example",
        );
    } finally {
        if (originalEndpoint === undefined) delete process.env[MAGPIE_GATEWAY_URL_ENV];
        else process.env[MAGPIE_GATEWAY_URL_ENV] = originalEndpoint;
    }
});

test("does not run remote compaction outside the provider or whitelist when there is no remote checkpoint", async () => {
    let transportCalls = 0;
    const handler = hook(async () => {
        transportCalls += 1;
        return structuredClone(response);
    });

    assert.equal(await handler(event(), context("other")), undefined);
    assert.equal(await handler(event(), context("magpie", "gemini/other")), undefined);
    assert.equal(transportCalls, 0);
});

test("recovers raw history when switching off a whitelisted model or to another provider", async () => {
    const early = userMessage("early fact", 1);
    const current = userMessage("current fact", 2);
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "early",
        tokensBefore: 10,
    };
    const makeEvent = () => {
        const compactEvent = event([
            messageEntry("early", early),
            compactionEntry("old", details, {
                firstKeptEntryId: "early",
                summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
            }),
            messageEntry("current", current),
            markerEntry("cut"),
        ]);
        compactEvent.preparation.firstKeptEntryId = "cut";
        compactEvent.preparation.messagesToSummarize = [current];
        compactEvent.preparation.previousSummary = REMOTE_COMPACTION_UNREADABLE_SUMMARY;
        return compactEvent;
    };

    let transportCalls = 0;
    const handler = hook(async () => {
        transportCalls += 1;
        return structuredClone(response);
    });

    const otherProviderEvent = makeEvent();
    assert.equal(await handler(otherProviderEvent, context("other")), undefined);
    assert.deepEqual(otherProviderEvent.preparation.messagesToSummarize, [early, current]);
    assert.equal(otherProviderEvent.preparation.previousSummary, undefined);

    const nonWhitelistedEvent = makeEvent();
    assert.equal(await handler(nonWhitelistedEvent, context("magpie", "gemini/other")), undefined);
    assert.deepEqual(nonWhitelistedEvent.preparation.messagesToSummarize, [early, current]);
    assert.equal(nonWhitelistedEvent.preparation.previousSummary, undefined);

    assert.equal(transportCalls, 0);
});

test("triggers fallback recovery on fork (mismatched sessionId) and never forwards placeholder summary", async () => {
    const early = userMessage("early fact", 1);
    const current = userMessage("current fact", 2);
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "parent-session",
        historyBoundaryEntryId: "early",
        tokensBefore: 10,
    };
    const compactEvent = event([
        messageEntry("early", early),
        compactionEntry("old", details, {
            firstKeptEntryId: "early",
            summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
        }),
        messageEntry("current", current),
        markerEntry("cut"),
    ]);
    compactEvent.preparation.firstKeptEntryId = "cut";
    compactEvent.preparation.messagesToSummarize = [current];
    compactEvent.preparation.previousSummary = REMOTE_COMPACTION_UNREADABLE_SUMMARY;

    let transportCalls = 0;
    const handler = hook(async () => {
        transportCalls += 1;
        return structuredClone(response);
    });

    assert.equal(await handler(compactEvent, context()), undefined);
    assert.equal(transportCalls, 0);
    assert.deepEqual(compactEvent.preparation.messagesToSummarize, [early, current]);
    assert.equal(compactEvent.preparation.previousSummary, undefined);
});

test("cancels on abort before transport, AbortError during transport, or aborted signal with generic error", async () => {
    let call = 0;
    const controller = new AbortController();
    const handler = hook(async () => {
        call += 1;
        if (call === 1) throw new DOMException("cancelled", "AbortError");
        controller.abort();
        throw new Error("socket closed after abort");
    });

    const preAborted = event();
    const preController = new AbortController();
    preController.abort();
    preAborted.signal = preController.signal;
    assert.deepEqual(await handler(preAborted, context()), { cancel: true });

    assert.deepEqual(await handler(event(), context()), { cancel: true });

    const midAborted = event();
    midAborted.signal = controller.signal;
    assert.deepEqual(await handler(midAborted, context()), { cancel: true });
    assert.equal(call, 2);
});

test("falls back by returning no result for transport or validation failures", async () => {
    let calls = 0;
    const handler = hook(async () => {
        calls += 1;
        if (calls === 1) throw new Error("gateway unavailable");
        return { checkpoint: { type: "compaction", encrypted_content: "" }, summary: "" };
    });

    assert.equal(await handler(event(), context()), undefined);
    assert.equal(await handler(event(), context()), undefined);
    assert.equal(calls, 2);
});

test("cancels an invalid checkpoint result when raw branch history cannot be rebuilt", async () => {
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example/v1",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "early",
        tokensBefore: 10,
    };
    const compactEvent = event([
        messageEntry("early", userMessage("early fact", 1)),
        compactionEntry("old", details, { firstKeptEntryId: "early" }),
        markerEntry("cut"),
    ]);
    compactEvent.preparation.firstKeptEntryId = "cut";
    compactEvent.preparation.messagesToSummarize = [userMessage("current", 1)];
    compactEvent.preparation.previousSummary = REMOTE_COMPACTION_UNREADABLE_SUMMARY;

    let transportCalls = 0;
    const handler = hook(async () => {
        transportCalls += 1;
        return { checkpoint: { type: "compaction", encrypted_content: "" }, summary: "" };
    });

    assert.deepEqual(await handler(compactEvent, context()), { cancel: true });
    assert.equal(transportCalls, 1);
});

test("rebuilds raw history instead of reusing an incompatible remote checkpoint", async () => {
    const early = userMessage("early fact", 1);
    const current = userMessage("current fact", 2);
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example/v1",
        model: "other/model",
        sessionId: "session-1",
        historyBoundaryEntryId: "early",
        tokensBefore: 10,
    };
    const compactEvent = event([
        messageEntry("early", early),
        compactionEntry("old", details, { firstKeptEntryId: "early" }),
        messageEntry("current", current),
        markerEntry("cut"),
    ]);
    compactEvent.preparation.firstKeptEntryId = "cut";
    compactEvent.preparation.messagesToSummarize = [current];

    let transportCalls = 0;
    const handler = hook(
        async () => {
            transportCalls += 1;
            return structuredClone(response);
        },
        () => ({ endpoint: "https://gateway.example", model: "codex/gpt-6-luna" }),
    );

    assert.equal(await handler(compactEvent, context()), undefined);
    assert.equal(transportCalls, 0);
    assert.deepEqual(compactEvent.preparation.messagesToSummarize, [early, current]);
});

test("rebuilds instead of replaying a checkpoint with a stale recorded boundary", async () => {
    const early = userMessage("early fact", 1);
    const current = userMessage("current fact", 2);
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example/v1",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "early",
        tokensBefore: 10,
    };
    const compactEvent = event([
        messageEntry("early", early),
        compactionEntry("old", details, { firstKeptEntryId: "current" }),
        messageEntry("current", current),
        markerEntry("cut"),
    ]);
    compactEvent.preparation.firstKeptEntryId = "cut";
    compactEvent.preparation.messagesToSummarize = [current];

    let transportCalls = 0;
    const handler = hook(async () => {
        transportCalls += 1;
        return structuredClone(response);
    });

    assert.equal(await handler(compactEvent, context()), undefined);
    assert.equal(transportCalls, 0);
    assert.deepEqual(compactEvent.preparation.messagesToSummarize, [early, current]);
});

test("passes a built-in previous summary but never forwards the placeholder summary", async () => {
    const requests: RemoteCompactionRequest[] = [];
    const handler = hook(async (request) => {
        requests.push(structuredClone(request));
        return structuredClone(response);
    });

    await handler(
        event([
            markerEntry("root"),
            markerEntry("kept"),
            compactionEntry("old", undefined, { summary: "Pi built-in facts remain available." }),
        ]),
        context(),
    );
    assert.equal(requests[0]?.previousSummary, "Pi built-in facts remain available.");
    assert.equal(requests[0]?.checkpoint, undefined);

    await handler(
        event([
            markerEntry("root"),
            markerEntry("kept"),
            compactionEntry("old", undefined, { summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY }),
        ]),
        context(),
    );
    assert.equal(requests[1]?.previousSummary, undefined);
});

test("keeps Pi native fallback when the latest compaction is built in", async () => {
    const early = userMessage("early fact", 1);
    const current = userMessage("current fact", 2);
    const compactEvent = event([
        messageEntry("early", early),
        compactionEntry("built-in", undefined),
        messageEntry("current", current),
        markerEntry("cut"),
    ]);
    compactEvent.preparation.firstKeptEntryId = "cut";
    compactEvent.preparation.messagesToSummarize = [early, current];
    compactEvent.preparation.previousSummary = "Pi built-in facts remain available.";

    let transportCalls = 0;
    const handler = hook(async () => {
        transportCalls += 1;
        throw new Error("gateway unavailable");
    });

    assert.equal(await handler(compactEvent, context()), undefined);
    assert.equal(transportCalls, 1);
    assert.deepEqual(compactEvent.preparation.messagesToSummarize, [early, current]);
    assert.equal(compactEvent.preparation.previousSummary, "Pi built-in facts remain available.");
});

test("rejects raw branch recovery when a tool result is missing or precedes its call", () => {
    const toolCall = history.find((message) => message.role === "assistant");
    const toolResult = history.find((message) => message.role === "toolResult");
    assert.ok(toolCall && toolResult);

    const missingResult = event([messageEntry("call", toolCall), markerEntry("cut")]);
    missingResult.preparation.firstKeptEntryId = "cut";
    missingResult.preparation.messagesToSummarize = [toolCall];
    assert.equal(recoverRemoteFallbackPreparation(missingResult), undefined);

    const outOfOrder = event([
        messageEntry("result", toolResult),
        messageEntry("call", toolCall),
        markerEntry("cut"),
    ]);
    outOfOrder.preparation.firstKeptEntryId = "cut";
    outOfOrder.preparation.messagesToSummarize = [toolResult, toolCall];
    assert.equal(recoverRemoteFallbackPreparation(outOfOrder), undefined);
});

test("refuses to replay a checkpoint after a gateway or session changes", () => {
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example/v1",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "kept",
        tokensBefore: 900,
    };
    const messages: AgentMessage[] = [
        { role: "system", content: "system", timestamp: 1 },
        {
            role: "compactionSummary",
            summary: "readable",
            tokensBefore: 900,
            timestamp: 2,
        },
        { role: "user", content: "retained", timestamp: 3 },
    ];
    const restored = restoredRemoteContext(
        details,
        messages,
        { endpoint: "https://gateway.example/v1/", model: "codex/gpt-6-luna" },
        "session-1",
    );
    assert.deepEqual(restored?.checkpoint, checkpoint);
    assert.deepEqual(restored?.retained, [messages[0], messages[2]]);
    assert.equal(
        restoredRemoteContext(
            details,
            messages,
            { endpoint: "https://other.example", model: "codex/gpt-6-luna" },
            "session-1",
        ),
        undefined,
    );
    assert.equal(
        restoredRemoteContext(
            details,
            messages,
            { endpoint: "https://gateway.example", model: "codex/gpt-6-luna" },
            "session-2",
        ),
        undefined,
    );
});

test("rebuilds from the latest compaction boundary and handles boundaryIndex > compactionIndex safely", () => {
    const a = userMessage("A", 1);
    const b = userMessage("B", 2);
    const c = userMessage("C", 3);
    const staleDetails: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "b",
        tokensBefore: 10,
    };
    const latestDetails: RemoteCompactionDetails = {
        ...structuredClone(staleDetails),
        historyBoundaryEntryId: "c",
    };
    const entries: SessionEntry[] = [
        messageEntry("a", a, null),
        messageEntry("b", b, "a"),
        compactionEntry("old", staleDetails, { parentId: "b", firstKeptEntryId: "b" }),
        compactionEntry("latest", latestDetails, {
            parentId: "b",
            firstKeptEntryId: "c",
            summary: "True complete summary",
        }),
        messageEntry("c", c, "latest"),
    ];
    const built = buildSessionContext(entries, "c");

    assert.deepEqual(built.messages, [
        {
            role: "compactionSummary",
            summary: "True complete summary",
            tokensBefore: 10,
            timestamp: new Date(0).getTime(),
        },
        c,
    ]);
    // boundaryIndex ("c" at index 4) > compactionIndex ("latest" at index 3) skips raw anchoring safely.
    assert.deepEqual(recoverRemoteContext(entries, built.messages), { kind: "summary" });

    // When boundary precedes compaction, raw recovery succeeds.
    const orderedEntries: SessionEntry[] = [
        messageEntry("a", a, null),
        messageEntry("b", b, "a"),
        messageEntry("c", c, "b"),
        compactionEntry("latest", latestDetails, {
            parentId: "c",
            firstKeptEntryId: "c",
            summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
        }),
    ];
    const orderedBuilt = buildSessionContext(orderedEntries, "latest");
    assert.deepEqual(recoverRemoteContext(orderedEntries, orderedBuilt.messages), {
        kind: "raw",
        messages: [a, b, c],
    });
});

test("accepts details only from the latest compaction record and ignores key ordering", () => {
    const staleDetails: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: { type: "compaction", encrypted_content: "stale" },
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "b",
        tokensBefore: 10,
    };
    const latestDetails: RemoteCompactionDetails = {
        ...structuredClone(staleDetails),
        checkpoint: structuredClone(checkpoint),
        historyBoundaryEntryId: "c",
    };
    const reorderedDetails = {
        tokensBefore: latestDetails.tokensBefore,
        historyBoundaryEntryId: latestDetails.historyBoundaryEntryId,
        sessionId: latestDetails.sessionId,
        model: latestDetails.model,
        endpoint: latestDetails.endpoint,
        checkpoint: {
            extensions: { handoff: true },
            id: "cp_1",
            encrypted_content: "opaque-checkpoint",
            type: "compaction",
        },
        format: latestDetails.format,
    };
    const identity = { endpoint: "https://gateway.example", model: "codex/gpt-6-luna" };
    const entries: SessionEntry[] = [
        messageEntry("b", userMessage("B", 1)),
        compactionEntry("old", staleDetails, { firstKeptEntryId: "b" }),
        compactionEntry("latest", latestDetails, { firstKeptEntryId: "c" }),
        messageEntry("c", userMessage("C", 2)),
    ];

    assert.equal(
        remoteCompactionDetailsOnBranch(staleDetails, identity, "session-1", entries),
        undefined,
    );
    assert.deepEqual(
        remoteCompactionDetailsOnBranch(reorderedDetails, identity, "session-1", entries),
        latestDetails,
    );
});

test("restoredRemoteContext strips all compactionSummary messages", () => {
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example/v1",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "kept",
        tokensBefore: 900,
    };
    const systemMsg: AgentMessage = { role: "system", content: "sys", timestamp: 1 };
    const keptMsg = userMessage("kept", 4);
    const messages: AgentMessage[] = [
        systemMsg,
        { role: "compactionSummary", summary: "first", tokensBefore: 500, timestamp: 2 },
        { role: "compactionSummary", summary: "second", tokensBefore: 900, timestamp: 3 },
        keptMsg,
    ];
    const restored = restoredRemoteContext(
        details,
        messages,
        { endpoint: "https://gateway.example", model: "codex/gpt-6-luna" },
        "session-1",
    );
    assert.deepEqual(restored?.retained, [systemMsg, keptMsg]);
});

test("skips whitespace-only built-in previousSummary", async () => {
    const requests: RemoteCompactionRequest[] = [];
    const handler = hook(async (request) => {
        requests.push(structuredClone(request));
        return structuredClone(response);
    });

    await handler(
        event([
            markerEntry("root"),
            markerEntry("kept"),
            compactionEntry("old", undefined, { summary: "   \n\t  " }),
        ]),
        context(),
    );
    assert.equal(requests[0]?.previousSummary, undefined);
});

test("recoverRemoteFallbackPreparation supports context_edit replacement/deletion and split turns", () => {
    const first = userMessage("original", 1);
    const deleted = userMessage("remove me", 2);
    const prefix = userMessage("split prefix", 3);
    const entries: SessionEntry[] = [
        messageEntry("e1", first),
        messageEntry("e2", deleted),
        {
            id: "edit_replace",
            parentId: "e2",
            timestamp: new Date(0).toISOString(),
            type: "context_edit",
            targetId: "e1",
            replacement: { content: "edited" },
        },
        {
            id: "edit_delete",
            parentId: "edit_replace",
            timestamp: new Date(0).toISOString(),
            type: "context_edit",
            targetId: "e2",
            replacement: null,
        },
        messageEntry("e3", prefix),
        markerEntry("cut"),
    ];
    const editedFirst = userMessage("edited", 1);
    const compactEvent = event(entries);
    compactEvent.preparation.firstKeptEntryId = "cut";
    compactEvent.preparation.messagesToSummarize = [editedFirst];
    compactEvent.preparation.turnPrefixMessages = [prefix];
    compactEvent.preparation.isSplitTurn = true;

    const patch = recoverRemoteFallbackPreparation(compactEvent);
    assert.deepEqual(patch, { messagesToSummarize: [editedFirst] });
});

test("recoverRemoteContext returns unsafe when raw history cannot anchor and summary is unreadable", () => {
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "missing",
        tokensBefore: 10,
    };
    const entries: SessionEntry[] = [
        compactionEntry("latest", details, {
            firstKeptEntryId: "missing",
            summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
        }),
    ];
    const messages: AgentMessage[] = [
        {
            role: "compactionSummary",
            summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
            tokensBefore: 10,
            timestamp: 1,
        },
        userMessage("unrelated", 2),
    ];
    assert.deepEqual(recoverRemoteContext(entries, messages), { kind: "unsafe" });
});

test("sameIdentity returns false instead of throwing on invalid endpoint", () => {
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "kept",
        tokensBefore: 10,
    };
    assert.equal(
        restoredRemoteContext(
            details,
            [userMessage("kept", 1)],
            { endpoint: "not-a-valid-url", model: "codex/gpt-6-luna" },
            "session-1",
        ),
        undefined,
    );
});

test("recoverRemoteContext accepts complete summary with tokensBefore: 0", () => {
    const details: RemoteCompactionDetails = {
        format: "magpie-remote-compaction",
        checkpoint: structuredClone(checkpoint),
        endpoint: "https://gateway.example",
        model: "codex/gpt-6-luna",
        sessionId: "session-1",
        historyBoundaryEntryId: "missing",
        tokensBefore: 0,
    };
    const entries: SessionEntry[] = [
        compactionEntry("latest", details, {
            firstKeptEntryId: "missing",
            summary: "Complete zero-token summary",
            tokensBefore: 0,
        }),
    ];
    const messages: AgentMessage[] = [
        {
            role: "compactionSummary",
            summary: "Complete zero-token summary",
            tokensBefore: 0,
            timestamp: 1,
        },
        userMessage("retained", 2),
    ];
    assert.deepEqual(recoverRemoteContext(entries, messages), { kind: "summary" });
});
