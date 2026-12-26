import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createWebSearchCollector,
    createWebSearchRequest,
    formatWebSearchSourceLinks,
    parseWebSearchSse,
    readWebSearchStream,
    renderWebSearchResult,
    runWebSearch,
    selectWebSearchMode,
} from "../src/search.ts";

test("selectWebSearchMode follows provider and configuration precedence", () => {
    assert.equal(
        selectWebSearchMode({ enabled: true, mode: "auto", provider: "magpie" }),
        "native",
    );
    assert.equal(
        selectWebSearchMode({
            enabled: true,
            mode: "auto",
            provider: "magpie",
            supportsNativeSearch: false,
            hasToolSearchModel: true,
        }),
        "tool",
    );
    assert.equal(
        selectWebSearchMode({
            enabled: true,
            mode: "auto",
            provider: "magpie",
            supportsNativeSearch: false,
            hasToolSearchModel: false,
        }),
        "none",
    );
    assert.equal(
        selectWebSearchMode({
            enabled: true,
            mode: "native",
            provider: "magpie",
            supportsNativeSearch: false,
        }),
        "none",
    );
    assert.equal(selectWebSearchMode({ enabled: true, mode: "auto", provider: "openai" }), "tool");
    assert.equal(
        selectWebSearchMode({ enabled: true, mode: "native", provider: "openai" }),
        "none",
    );
    assert.equal(selectWebSearchMode({ enabled: true, mode: "tool", provider: "openai" }), "tool");
    assert.equal(selectWebSearchMode({ enabled: false, mode: "tool" }), "none");
});

test("independent search requests contain only the query, one native tool, and optional reasoning", () => {
    const request = createWebSearchRequest({
        endpoint: "https://gateway.example/",
        apiKey: "secret",
        query: "latest OpenAI Responses API changes",
        model: "codex/gpt-6-luna",
    });
    assert.equal(request.url, "https://gateway.example/v1/responses");
    assert.equal(request.headers.authorization, "Bearer secret");
    assert.deepEqual(request.body, {
        model: "codex/gpt-6-luna",
        input: [
            {
                role: "user",
                content: [{ type: "input_text", text: "latest OpenAI Responses API changes" }],
            },
        ],
        tools: [{ type: "web_search" }],
        include: ["web_search_call.results", "web_search_call.action.sources"],
        stream: true,
    });
    assert.equal("reasoning" in request.body, false);

    const withReasoning = createWebSearchRequest({
        endpoint: "https://gateway.example/",
        apiKey: "secret",
        query: "latest OpenAI Responses API changes",
        model: "codex/gpt-6-luna",
        reasoningEffort: "medium",
    });
    assert.deepEqual(withReasoning.body.reasoning, { effort: "medium" });
});

test("web search request URLs normalize gateway roots and /v1 endpoints", () => {
    const base = { apiKey: "secret", query: "q", model: "codex/gpt-6-luna" };
    assert.equal(
        createWebSearchRequest({ ...base, endpoint: "https://gateway.example" }).url,
        "https://gateway.example/v1/responses",
    );
    assert.equal(
        createWebSearchRequest({ ...base, endpoint: "https://gateway.example/v1/" }).url,
        "https://gateway.example/v1/responses",
    );
    assert.equal(
        createWebSearchRequest({ ...base, endpoint: "https://gateway.example/base" }).url,
        "https://gateway.example/base/v1/responses",
    );
});

test("SSE events extract queries, status, summary, sources, and citations", async () => {
    const stream = responseFromSse([
        {
            type: "response.output_item.added",
            item: {
                id: "ws_1",
                type: "web_search_call",
                status: "in_progress",
                action: { queries: ["responses API"] },
            },
        },
        {
            type: "response.output_item.added",
            item: {
                id: "msg_1",
                type: "message",
                content: [{ type: "output_text", text: "Partial" }],
            },
        },
        { type: "response.output_text.delta", item_id: "msg_1", delta: " answer" },
        {
            type: "response.output_text.annotation.added",
            annotation: {
                type: "url_citation",
                url: "https://example.com/a(1)",
                title: "Example [Page]",
                start_index: 0,
                end_index: 14,
            },
        },
        {
            type: "response.output_item.done",
            item: {
                id: "ws_1",
                type: "web_search_call",
                status: "completed",
                action: {
                    queries: ["Responses web search"],
                    type: "open_page",
                    url: "https://example.com/opened",
                    sources: [
                        { type: "url", url: "https://example.com/source", title: "Search source" },
                    ],
                },
            },
        },
        {
            type: "response.completed",
            response: {
                status: "completed",
                output: [
                    {
                        id: "msg_1",
                        type: "message",
                        content: [{ type: "output_text", text: "Partial answer", annotations: [] }],
                    },
                ],
            },
        },
    ]);
    const results: unknown[] = [];
    const body = stream.body;
    if (!body) throw new Error("Test SSE response has no body");
    const result = await readWebSearchStream(body, (_event, progress) => results.push(progress));
    assert.equal(results.length, 6);
    assert.equal(result.status, "completed");
    assert.equal(result.searchCallCount, 1);
    assert.deepEqual(result.queries, ["responses API", "Responses web search"]);
    assert.equal(result.query, "responses API");
    assert.equal(result.summary, "Partial answer");
    assert.deepEqual(result.citations, [
        { url: "https://example.com/a(1)", title: "Example [Page]", startIndex: 0, endIndex: 14 },
    ]);
    assert.deepEqual(result.sources, [
        { url: "https://example.com/a(1)", title: "Example [Page]" },
        { url: "https://example.com/source", title: "Search source" },
        { url: "https://example.com/opened" },
    ]);
    const rendered = renderWebSearchResult(result);
    assert.match(
        rendered,
        /^Partial answer\n\nSources:\n- \[Example \\\[Page\\\]\]\(https:\/\/example\.com\/a%281%29\)$/m,
    );
    assert.match(rendered, /- \[Search source\]\(https:\/\/example\.com\/source\)$/m);
    assert.match(rendered, /- \[example\.com\]\(https:\/\/example\.com\/opened\)$/m);
});

test("renderWebSearchResult and formatWebSearchSourceLinks deduplicate citations and handle invalid URLs", () => {
    const links = formatWebSearchSourceLinks({
        citations: [
            { url: "https://example.com/doc", title: "Doc [1]", startIndex: 0, endIndex: 5 },
            { url: "https://example.com/doc", title: "Doc [1]", startIndex: 10, endIndex: 15 },
            { url: "not a valid url", title: "Raw (Label)" },
        ],
        sources: [
            { url: "https://example.com/doc", title: "Duplicate Source" },
            { url: "https://other.example/path(2)" },
            { url: "also-invalid" },
        ],
    });
    assert.deepEqual(links, [
        "- [Doc \\[1\\]](https://example.com/doc)",
        "- [Raw (Label)](not%20a%20valid%20url)",
        "- [other.example](https://other.example/path%282%29)",
        "- [also-invalid](also-invalid)",
    ]);

    const rendered = renderWebSearchResult({
        status: "completed",
        queries: [],
        sources: [{ url: "https://example.com/doc", title: "Duplicate Source" }],
        citations: [
            { url: "https://example.com/doc", title: "First", startIndex: 0, endIndex: 3 },
            { url: "https://example.com/doc", title: "Second", startIndex: 5, endIndex: 9 },
        ],
        summary: "Summary",
        searchCallCount: 1,
    });
    assert.equal(rendered, "Summary\n\nSources:\n- [First](https://example.com/doc)");
});

test("collector ignores invalid and non-HTTP URLs", () => {
    const collector = createWebSearchCollector();
    const result = collector.add({
        type: "response.completed",
        response: {
            output: [
                {
                    id: "ws_1",
                    type: "web_search_call",
                    action: {
                        queries: ["safe urls"],
                        sources: [
                            { url: "javascript:alert(1)", title: "Bad" },
                            { url: "not-a-url", title: "Invalid" },
                            { url: "https://valid.example/page", title: "Valid" },
                        ],
                    },
                },
                {
                    id: "msg_1",
                    type: "message",
                    content: [
                        {
                            type: "output_text",
                            text: "Answer",
                            annotations: [
                                {
                                    type: "url_citation",
                                    url: "file:///etc/passwd",
                                    title: "Local",
                                },
                                {
                                    type: "url_citation",
                                    url: "http://valid.example/http",
                                    title: "HTTP",
                                },
                            ],
                        },
                    ],
                },
            ],
        },
    });
    assert.deepEqual(result.sources, [
        { url: "https://valid.example/page", title: "Valid" },
        { url: "http://valid.example/http", title: "HTTP" },
    ]);
    assert.deepEqual(result.citations, [{ url: "http://valid.example/http", title: "HTTP" }]);
});

test("parseWebSearchSse handles mixed CRLF/LF frame separators", async () => {
    const payload = [
        `data: ${JSON.stringify({ type: "first" })}\r\n\n`,
        `data: ${JSON.stringify({ type: "second" })}\n\r\n`,
        `data: ${JSON.stringify({ type: "third" })}\r\n\r\n`,
        `data: ${JSON.stringify({ type: "fourth" })}\n\n`,
        "data: [DONE]\n\n",
    ].join("");
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
        },
    });
    const events: unknown[] = [];
    for await (const event of parseWebSearchSse(stream)) {
        events.push(event);
    }
    assert.deepEqual(events, [
        { type: "first" },
        { type: "second" },
        { type: "third" },
        { type: "fourth" },
    ]);
});

test("response.incomplete extracts output items, sources, and citations", () => {
    const collector = createWebSearchCollector();
    const result = collector.add({
        type: "response.incomplete",
        response: {
            output: [
                {
                    id: "ws_1",
                    type: "web_search_call",
                    action: {
                        queries: ["partial query"],
                        sources: [{ url: "https://example.com/partial", title: "Partial source" }],
                    },
                },
                {
                    id: "msg_1",
                    type: "message",
                    content: [
                        {
                            type: "output_text",
                            text: "Partial summary",
                            annotations: [
                                {
                                    type: "url_citation",
                                    url: "https://example.com/cited",
                                    title: "Cited",
                                },
                            ],
                        },
                    ],
                },
            ],
        },
    });
    assert.equal(result.status, "incomplete");
    assert.equal(result.searchCallCount, 1);
    assert.deepEqual(result.queries, ["partial query"]);
    assert.equal(result.summary, "Partial summary");
    assert.deepEqual(result.citations, [{ url: "https://example.com/cited", title: "Cited" }]);
    assert.deepEqual(result.sources, [
        { url: "https://example.com/partial", title: "Partial source" },
        { url: "https://example.com/cited", title: "Cited" },
    ]);
});

test("collector keeps terminal status monotonic against out-of-order events", () => {
    const collector = createWebSearchCollector();
    collector.add({ type: "response.completed", response: { output: [] } });
    const afterCall = collector.add({
        type: "response.web_search_call.searching",
        item_id: "ws_late",
    });
    assert.equal(afterCall.status, "completed");
    assert.equal(afterCall.searchCallCount, 1);

    const afterFailed = collector.add({ type: "response.failed" });
    assert.equal(afterFailed.status, "completed");

    const failedCollector = createWebSearchCollector();
    failedCollector.add({ type: "response.failed" });
    assert.equal(
        failedCollector.add({ type: "response.completed", response: { output: [] } }).status,
        "failed",
    );
});

test("readWebSearchStream throws immediately when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const events: unknown[] = [];
    const response = responseFromSse([{ type: "response.completed", response: { output: [] } }]);
    if (!response.body) throw new Error("Missing body");
    await assert.rejects(
        readWebSearchStream(response.body, (event) => events.push(event), controller.signal),
        (error: unknown) => {
            assert.equal((error as { name?: string }).name, "AbortError");
            return true;
        },
    );
    assert.equal(events.length, 0);
});

test("collector extracts valid response.usage from completed and incomplete events and omits malformed usage", () => {
    const completedCollector = createWebSearchCollector();
    const completed = completedCollector.add({
        type: "response.completed",
        response: {
            output: [],
            usage: {
                input_tokens: 120,
                output_tokens: 45,
                total_tokens: 165,
                input_tokens_details: {
                    cached_tokens: 20,
                    cache_write_tokens: 10,
                },
                output_tokens_details: {
                    reasoning_tokens: 15,
                },
            },
        },
    });
    assert.deepEqual(completed.usage, {
        input: 90,
        output: 45,
        cacheRead: 20,
        cacheWrite: 10,
        reasoning: 15,
        totalTokens: 165,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });

    const incompleteCollector = createWebSearchCollector();
    const incomplete = incompleteCollector.add({
        type: "response.incomplete",
        response: {
            output: [],
            usage: {
                input_tokens: 80,
                output_tokens: 12,
            },
        },
    });
    assert.deepEqual(incomplete.usage, {
        input: 80,
        output: 12,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 92,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });

    for (const badUsage of [
        null,
        "invalid",
        { input_tokens: -1, output_tokens: 5 },
        { input_tokens: 10 },
        { input_tokens: Number.NaN, output_tokens: 5 },
    ]) {
        const collector = createWebSearchCollector();
        const result = collector.add({
            type: "response.completed",
            response: { output: [], usage: badUsage },
        });
        assert.equal("usage" in result, false);
    }
});

test("runWebSearch sends one request and reports deduplicated progress changes without a real model call", async () => {
    const bodies: unknown[] = [];
    const urls: string[] = [];
    const progressStatuses: string[] = [];
    const response = responseFromSse([
        {
            type: "response.output_item.added",
            item: {
                id: "ws_1",
                type: "web_search_call",
                status: "in_progress",
                action: { queries: ["cancel search"] },
            },
        },
        {
            type: "response.output_text.delta",
            item_id: "msg_1",
            delta: "chunk 1",
        },
        {
            type: "response.output_text.delta",
            item_id: "msg_1",
            delta: "chunk 2",
        },
        { type: "response.completed", response: { status: "completed", output: [] } },
    ]);
    const result = await runWebSearch({
        endpoint: "https://gateway.example/v1",
        apiKey: "secret",
        model: "codex/gpt-6-luna",
        query: "cancel search",
        onProgress: (progress) => progressStatuses.push(progress.status),
        fetch: async (url, init) => {
            urls.push(url);
            bodies.push(JSON.parse(String(init?.body)));
            return response;
        },
    });
    assert.equal(urls.length, 1);
    assert.equal(urls[0], "https://gateway.example/v1/responses");
    assert.equal(bodies.length, 1);
    assert.equal((bodies[0] as { tools: unknown[] }).tools.length, 1);
    assert.deepEqual(progressStatuses, ["searching", "completed"]);
    assert.equal(result.status, "completed");
});

test("runWebSearch preserves AbortError when aborted during request", async () => {
    const controller = new AbortController();
    const requestPromise = runWebSearch({
        endpoint: "https://gateway.example",
        apiKey: "secret",
        model: "codex/gpt-6-luna",
        query: "cancel me",
        signal: controller.signal,
        fetch: (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(controller.signal.reason), {
                    once: true,
                });
            }),
    });
    controller.abort();
    await assert.rejects(requestPromise, (error: unknown) => {
        assert.equal((error as { name?: string }).name, "AbortError");
        return true;
    });
});

test("collector snapshots are detached from future events", () => {
    const collector = createWebSearchCollector();
    const before = collector.add({
        type: "response.output_item.added",
        item: { id: "msg_1", type: "message", content: [{ type: "output_text", text: "one" }] },
    });
    collector.add({ type: "response.output_text.delta", item_id: "msg_1", delta: " two" });
    assert.equal(before.summary, "one");
    assert.equal(collector.result().summary, "one two");
});

test("collector skips missing item.id without double-counting and ignores non-API aliases", () => {
    const collector = createWebSearchCollector();
    collector.add({
        type: "response.output_item.added",
        item: { type: "web_search_call", action: { query: "q1" } },
    });
    collector.add({
        type: "response.output_item.done",
        item: { type: "web_search_call", action: { query: "q1" } },
    });
    collector.add({
        type: "response.web_search_call.searching",
        item: { id: "ws_nested" },
    });
    collector.add({
        type: "response.output_item.added",
        item: { type: "message", content: [{ type: "output_text", text: "orphan" }] },
    });
    collector.add({
        type: "response.output_text.delta",
        output_item_id: "msg_alias",
        delta: "ignored delta",
    });
    collector.add({
        type: "response.output_text.done",
        output_item_id: "msg_alias",
        text: "ignored done",
    });
    collector.add({ type: "response.error" });

    const result = collector.result();
    assert.equal(result.searchCallCount, 0);
    assert.deepEqual(result.queries, ["q1"]);
    assert.equal(result.summary, "");
    assert.equal(result.status, "searching");

    assert.equal(collector.add({ type: "error" }).status, "failed");
});

test("parseWebSearchSse handles chunk-split frames and a trailing frame without blank line", async () => {
    const chunks = [
        'data: {"type":"response.output_item.added","item":',
        '{"id":"ws_1","type":"web_search_call","action":{"queries":["split"]}}}\r\n',
        '\r\ndata: {"type":"response.completed","response":{"output":[]}}',
    ];
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    });
    const events: unknown[] = [];
    for await (const event of parseWebSearchSse(stream)) {
        events.push(event);
    }
    assert.deepEqual(events, [
        {
            type: "response.output_item.added",
            item: { id: "ws_1", type: "web_search_call", action: { queries: ["split"] } },
        },
        { type: "response.completed", response: { output: [] } },
    ]);
});

test("runWebSearch reports non-OK HTTP responses and missing response bodies", async () => {
    await assert.rejects(
        runWebSearch({
            endpoint: "https://gateway.example",
            apiKey: "secret",
            model: "codex/gpt-6-luna",
            query: "http error",
            fetch: async () => new Response("upstream down", { status: 502 }),
        }),
        /Web search request failed \(502\): upstream down/,
    );

    await assert.rejects(
        runWebSearch({
            endpoint: "https://gateway.example",
            apiKey: "secret",
            model: "codex/gpt-6-luna",
            query: "status text",
            fetch: async () => new Response("", { status: 503, statusText: "Service Unavailable" }),
        }),
        /Web search request failed \(503\): Service Unavailable/,
    );

    await assert.rejects(
        runWebSearch({
            endpoint: "https://gateway.example",
            apiKey: "secret",
            model: "codex/gpt-6-luna",
            query: "empty body",
            fetch: async () => new Response(null, { status: 200 }),
        }),
        /Web search response has no body/,
    );
});

function responseFromSse(events: readonly unknown[]): Response {
    const frames = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(frames, { status: 200, headers: { "content-type": "text/event-stream" } });
}
