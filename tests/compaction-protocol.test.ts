import assert from "node:assert/strict";
import { test } from "node:test";
import {
    parseCompactionCheckpoint,
    REMOTE_COMPACTION_UNREADABLE_SUMMARY,
    type RemoteCompactionCheckpoint,
    requestRemoteCompaction,
} from "../src/compaction-protocol.ts";

type MockFetchImplementation = (
    input: string | Request | URL,
    init?: RequestInit | null,
) => Response | Promise<Response>;

async function mockFetch(
    handler: MockFetchImplementation,
    run: () => Promise<unknown>,
): Promise<void> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | Request | URL, init?: RequestInit | null) =>
        handler(input, init)) as typeof fetch;
    try {
        await run();
    } finally {
        globalThis.fetch = originalFetch;
    }
}

test("sends checkpoint, history, and trigger, and returns a complete checkpoint", async () => {
    const oldCheckpoint: RemoteCompactionCheckpoint = {
        type: "compaction",
        encrypted_content: "old-opaque",
        id: "old",
    };
    let captured: { url: string; init: RequestInit } | undefined;
    const newCheckpoint = {
        type: "compaction",
        encrypted_content: "new-opaque",
        id: "new",
        extensions: { handoff: true },
    };

    await mockFetch(
        (input, init) => {
            captured = {
                url: input instanceof URL ? input.toString() : String(input),
                init: init ?? {},
            };
            return new Response(
                JSON.stringify({
                    output: [newCheckpoint],
                    usage: {
                        input_tokens: 140,
                        output_tokens: 35,
                        total_tokens: 175,
                        input_tokens_details: {
                            cached_tokens: 15,
                            cache_write_tokens: 5,
                        },
                        output_tokens_details: { reasoning_tokens: 7 },
                    },
                }),
                { status: 200 },
            );
        },
        async () => {
            const result = await requestRemoteCompaction({
                endpoint: "https://gateway.example/v1/",
                apiKey: "secret-key",
                model: "codex/gpt-6-luna",
                input: [{ role: "user", content: "history item" }],
                checkpoint: oldCheckpoint,
            });

            const body = JSON.parse(String(captured?.init.body));
            assert.equal(captured?.url, "https://gateway.example/v1/responses");
            assert.equal(captured?.init.method, "POST");
            assert.equal(
                new Headers(captured?.init.headers).get("authorization"),
                "Bearer secret-key",
            );
            assert.deepEqual(body, {
                model: "codex/gpt-6-luna",
                store: false,
                stream: false,
                input: [
                    oldCheckpoint,
                    { role: "user", content: "history item" },
                    { type: "compaction_trigger" },
                ],
            });
            assert.equal(String(captured?.init.body).includes("secret-key"), false);
            assert.deepEqual(result, {
                checkpoint: newCheckpoint,
                summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
                usage: {
                    input: 120,
                    output: 35,
                    cacheRead: 15,
                    cacheWrite: 5,
                    reasoning: 7,
                    totalTokens: 175,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
            });
        },
    );
});

test("accepts a summary-less opaque compaction item and defaults summary to placeholder", async () => {
    const opaqueCheckpoint = {
        type: "compaction",
        encrypted_content: "opaque-only",
    };
    await mockFetch(
        () => new Response(JSON.stringify({ output: [opaqueCheckpoint] }), { status: 200 }),
        async () => {
            const result = await requestRemoteCompaction({
                endpoint: "https://gateway.example",
                apiKey: "secret-key",
                model: "codex/gpt-6-luna",
                input: [],
            });
            assert.deepEqual(result, {
                checkpoint: opaqueCheckpoint,
                summary: REMOTE_COMPACTION_UNREADABLE_SUMMARY,
            });
        },
    );
});

test("extracts summary from output_text message items", async () => {
    const opaqueCheckpoint = {
        type: "compaction",
        encrypted_content: "opaque-cp",
    };
    await mockFetch(
        () =>
            new Response(
                JSON.stringify({
                    output: [
                        opaqueCheckpoint,
                        {
                            type: "message",
                            content: [
                                { type: "output_text", text: "First " },
                                { type: "output_text", text: "paragraph." },
                            ],
                        },
                        {
                            type: "message",
                            content: [{ type: "output_text", text: "Second paragraph." }],
                        },
                    ],
                }),
                { status: 200 },
            ),
        async () => {
            const result = await requestRemoteCompaction({
                endpoint: "https://gateway.example/v1",
                apiKey: "secret-key",
                model: "codex/gpt-6-luna",
                input: [],
            });
            assert.equal(result.summary, "First paragraph.\n\nSecond paragraph.");
        },
    );
});

test("normalizes endpoint paths and rejects unsupported protocol or query/fragment URLs", async () => {
    let capturedUrl = "";
    await mockFetch(
        (input) => {
            capturedUrl = input instanceof URL ? input.toString() : String(input);
            return new Response(
                JSON.stringify({
                    output: [{ type: "compaction", encrypted_content: "ok" }],
                }),
                { status: 200 },
            );
        },
        async () => {
            await requestRemoteCompaction({
                endpoint: "https://gateway.example/custom/v1///",
                apiKey: "secret-key",
                model: "codex/gpt-6-luna",
                input: [],
            });
            assert.equal(capturedUrl, "https://gateway.example/custom/v1/responses");

            await requestRemoteCompaction({
                endpoint: "http://127.0.0.1:8080/v1",
                apiKey: "secret-key",
                model: "codex/gpt-6-luna",
                input: [],
            });
            assert.equal(capturedUrl, "http://127.0.0.1:8080/v1/responses");

            await requestRemoteCompaction({
                endpoint: "http://gateway.example/v1",
                apiKey: "secret-key",
                model: "codex/gpt-6-luna",
                input: [],
            });
            assert.equal(capturedUrl, "http://gateway.example/v1/responses");

            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "ftp://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                /HTTP|protocol/i,
            );
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1?foo=bar",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                /query, or fragment/,
            );
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1#frag",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                /query, or fragment/,
            );
        },
    );
});

test("preserves AbortError during fetch and response JSON reading", async () => {
    const fetchAbort = new DOMException("aborted during fetch", "AbortError");
    await mockFetch(
        () => {
            throw fetchAbort;
        },
        async () => {
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                (error) => error === fetchAbort,
            );
        },
    );

    const controller = new AbortController();
    const jsonAbort = new Error("body read cancelled");
    await mockFetch(
        () =>
            ({
                ok: true,
                status: 200,
                json: async () => {
                    controller.abort();
                    throw jsonAbort;
                },
            }) as unknown as Response,
        async () => {
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                    signal: controller.signal,
                }),
                (error) => error === jsonAbort,
            );
        },
    );
});

test("wraps non-abort fetch and JSON failures with cause and handles HTTP errors", async () => {
    const networkCause = new Error("connection reset");
    await mockFetch(
        () => {
            throw networkCause;
        },
        async () => {
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                (error: unknown) =>
                    error instanceof Error &&
                    error.message.includes("connection reset") &&
                    error.cause === networkCause,
            );
        },
    );

    await mockFetch(
        () => new Response("bad gateway", { status: 502 }),
        async () => {
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                /status 502/,
            );
        },
    );

    await mockFetch(
        () => new Response("not-json", { status: 200 }),
        async () => {
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                (error: unknown) =>
                    error instanceof Error &&
                    error.message === "Remote compaction response is not valid JSON" &&
                    error.cause instanceof SyntaxError,
            );
        },
    );
});

test("rejects missing, multiple, or empty checkpoints", async () => {
    const cases: Array<{ body: unknown; expected: RegExp }> = [
        {
            body: { output: [{ type: "message" }] },
            expected: /must contain one checkpoint \(received 0\)/,
        },
        {
            body: {
                output: [
                    { type: "compaction", encrypted_content: "a" },
                    { type: "compaction", encrypted_content: "b" },
                ],
            },
            expected: /must contain one checkpoint \(received 2\)/,
        },
        {
            body: { output: [{ type: "compaction", encrypted_content: "" }] },
            expected: /must contain one checkpoint \(received 0\)/,
        },
    ];

    for (const { body, expected } of cases) {
        await mockFetch(
            () => new Response(JSON.stringify(body), { status: 200 }),
            async () => {
                await assert.rejects(
                    requestRemoteCompaction({
                        endpoint: "https://gateway.example/v1",
                        apiKey: "secret-key",
                        model: "codex/gpt-6-luna",
                        input: [],
                    }),
                    { name: "TypeError", message: expected },
                );
            },
        );
    }
});

test("keeps valid checkpoint when usage is null, missing total_tokens, has null details, or is malformed", async () => {
    const checkpoint = { type: "compaction", encrypted_content: "ok" };
    const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const cases: Array<{ usage: unknown; expectedUsage: unknown }> = [
        { usage: null, expectedUsage: undefined },
        { usage: "bad", expectedUsage: undefined },
        {
            usage: { input_tokens: -1, output_tokens: 1, total_tokens: 0 },
            expectedUsage: undefined,
        },
        {
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: "bad" },
            expectedUsage: undefined,
        },
        {
            usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: "bad" },
            expectedUsage: undefined,
        },
        {
            usage: { input_tokens: 10, output_tokens: 5 },
            expectedUsage: {
                input: 10,
                output: 5,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 15,
                cost: zeroCost,
            },
        },
        {
            usage: {
                input_tokens: 100,
                output_tokens: 20,
                input_tokens_details: { cached_tokens: 15, cache_write_tokens: 5 },
                output_tokens_details: null,
            },
            expectedUsage: {
                input: 80,
                output: 20,
                cacheRead: 15,
                cacheWrite: 5,
                totalTokens: 120,
                cost: zeroCost,
            },
        },
        {
            usage: {
                input_tokens: 10,
                output_tokens: 5,
                total_tokens: 15,
                input_tokens_details: null,
                output_tokens_details: null,
            },
            expectedUsage: {
                input: 10,
                output: 5,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 15,
                cost: zeroCost,
            },
        },
    ];

    for (const { usage, expectedUsage } of cases) {
        await mockFetch(
            () => new Response(JSON.stringify({ output: [checkpoint], usage }), { status: 200 }),
            async () => {
                const result = await requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                });
                assert.deepEqual(result.checkpoint, checkpoint);
                assert.deepEqual(result.usage, expectedUsage);
            },
        );
    }
});

test("parseCompactionCheckpoint validates structure and returns a shallow copy", () => {
    assert.equal(parseCompactionCheckpoint(null), undefined);
    assert.equal(parseCompactionCheckpoint([]), undefined);
    assert.equal(parseCompactionCheckpoint({ type: "message", encrypted_content: "x" }), undefined);
    assert.equal(
        parseCompactionCheckpoint({ type: "compaction", encrypted_content: "" }),
        undefined,
    );

    const original = { type: "compaction", encrypted_content: "opaque", extra: 1 };
    const parsed = parseCompactionCheckpoint(original);
    assert.deepEqual(parsed, original);
    assert.notEqual(parsed, original);
});

test("ignores non-standard checkpoint summary property and defaults to placeholder", async () => {
    await mockFetch(
        () =>
            new Response(
                JSON.stringify({
                    output: [
                        {
                            type: "compaction",
                            encrypted_content: "opaque",
                            summary: "  Ignored summary  ",
                        },
                    ],
                }),
                { status: 200 },
            ),
        async () => {
            const result = await requestRemoteCompaction({
                endpoint: "https://gateway.example/v1",
                apiKey: "secret-key",
                model: "codex/gpt-6-luna",
                input: [],
            });
            assert.equal(result.summary, REMOTE_COMPACTION_UNREADABLE_SUMMARY);
        },
    );
});

test("rejects non-object JSON bodies and missing or non-array output", async () => {
    const cases: Array<{ body: unknown; expected: RegExp }> = [
        { body: [], expected: /response must be an object/ },
        { body: null, expected: /response must be an object/ },
        { body: {}, expected: /no output array/ },
        { body: { output: "invalid" }, expected: /no output array/ },
    ];
    for (const { body, expected } of cases) {
        await mockFetch(
            () => new Response(JSON.stringify(body), { status: 200 }),
            async () => {
                await assert.rejects(
                    requestRemoteCompaction({
                        endpoint: "https://gateway.example/v1",
                        apiKey: "secret-key",
                        model: "codex/gpt-6-luna",
                        input: [],
                    }),
                    { name: "TypeError", message: expected },
                );
            },
        );
    }
});

test("preserves AbortError during response.json() without an explicit signal", async () => {
    const jsonAbort = new DOMException("aborted body", "AbortError");
    await mockFetch(
        () =>
            ({
                ok: true,
                status: 200,
                json: async () => {
                    throw jsonAbort;
                },
            }) as unknown as Response,
        async () => {
            await assert.rejects(
                requestRemoteCompaction({
                    endpoint: "https://gateway.example/v1",
                    apiKey: "secret-key",
                    model: "codex/gpt-6-luna",
                    input: [],
                }),
                (error) => error === jsonAbort,
            );
        },
    );
});
