import assert from "node:assert/strict";
import test from "node:test";
import type {
    AssistantMessage,
    AssistantMessageEvent,
    AssistantMessageEventStream,
    Model,
    OpenAIResponsesOptions,
    SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, normalizeContext } from "@earendil-works/pi-ai";
import {
    applyResponsesRequest,
    captureResponsesInput,
    streamMagpieResponses,
    streamMagpieResponsesSimple,
} from "../src/responses.ts";
import { MAGPIE_WEB_SEARCH_INCLUDES, MAGPIE_WEB_SEARCH_TOOL } from "../src/search.ts";

interface TestRequest {
    include?: unknown[];
    input?: unknown[];
    model?: string;
    samplingParams?: { top_p: number };
    tool_choice?: unknown;
    tools?: unknown[];
}

const modelRecord = {
    id: "gpt-6-luna",
    api: "openai-responses",
    provider: "magpie",
    baseUrl: "https://magpie.example/v1",
    input: ["text"],
    reasoning: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
};
const model = modelRecord as unknown as Model<"openai-responses">;

const context = normalizeContext({
    systemPrompt: "You are helpful.",
    tools: [],
    messages: [
        {
            role: "user",
            content: "hello",
            timestamp: 1,
        },
    ],
});

function makeAssistantMessage(provider = "magpie"): AssistantMessage {
    return {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: model.api,
        provider,
        model: model.id,
        usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1,
    };
}

function makeFakeStream(events: AssistantMessageEvent[]): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
        for (const event of events) {
            stream.push(event);
        }
        stream.end();
    });
    return stream;
}

test("translateWebSearchTool replaces web_search function tool in-place with a fresh copy and dedupes includes", () => {
    const readTool = { type: "function", name: "read" };
    const webSearchFn = { type: "function", name: "web_search", parameters: {} };
    const base: TestRequest = {
        model: "gpt-6-luna",
        input: [{ role: "user", content: "hi" }],
        tools: [readTool, webSearchFn],
        include: ["web_search_call.results"],
    };

    const injected = applyResponsesRequest(base, { translateWebSearchTool: true });
    assert.deepEqual(injected.tools, [readTool, { type: "web_search" }]);
    assert.deepEqual(injected.include, [...MAGPIE_WEB_SEARCH_INCLUDES]);
    // Replaced entry is a fresh copy, not the shared singleton reference.
    const replacedTool = injected.tools?.[1] as Record<string, unknown>;
    assert.notEqual(replacedTool, MAGPIE_WEB_SEARCH_TOOL);
    replacedTool["mutated"] = true;
    assert.equal("mutated" in MAGPIE_WEB_SEARCH_TOOL, false);
    // Original request arrays are not mutated.
    assert.deepEqual(base.tools, [readTool, webSearchFn]);
    assert.deepEqual(base.include, ["web_search_call.results"]);

    const disabledFalse = applyResponsesRequest(base, { translateWebSearchTool: false });
    assert.deepEqual(disabledFalse.tools, base.tools);
    assert.deepEqual(disabledFalse.include, base.include);

    const disabledUndefined = applyResponsesRequest(base, {});
    assert.deepEqual(disabledUndefined.tools, base.tools);
    assert.deepEqual(disabledUndefined.include, base.include);
});

test("translateWebSearchTool is a no-op when no web_search function declaration exists", () => {
    const withOtherTools: TestRequest = {
        model: "gpt-6-luna",
        input: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", name: "read" }],
        tool_choice: { type: "function", name: "web_search" },
    };
    const untouchedOther = applyResponsesRequest(withOtherTools, { translateWebSearchTool: true });
    assert.deepEqual(untouchedOther.tools, withOtherTools.tools);
    assert.equal("include" in untouchedOther, false);
    assert.deepEqual(untouchedOther.tool_choice, withOtherTools.tool_choice);

    const withEmptyTools: TestRequest = {
        model: "gpt-6-luna",
        input: [{ role: "user", content: "hi" }],
        tools: [],
    };
    const untouchedEmpty = applyResponsesRequest(withEmptyTools, { translateWebSearchTool: true });
    assert.deepEqual(untouchedEmpty.tools, []);
    assert.equal("include" in untouchedEmpty, false);

    const withoutTools: TestRequest = {
        model: "gpt-6-luna",
        input: [{ role: "user", content: "hi" }],
    };
    const untouchedMissing = applyResponsesRequest(withoutTools, { translateWebSearchTool: true });
    assert.equal("tools" in untouchedMissing, false);
    assert.equal("include" in untouchedMissing, false);
});

test("translateWebSearchTool drops function declaration without duplicating existing native web_search", () => {
    const base: TestRequest = {
        model: "gpt-6-luna",
        input: [{ role: "user", content: "hi" }],
        tools: [
            { type: "web_search", external_web_access: true },
            { type: "function", name: "read" },
            { type: "function", name: "web_search" },
        ],
    };

    const transformed = applyResponsesRequest(base, { translateWebSearchTool: true });
    assert.deepEqual(transformed.tools, [
        { type: "web_search", external_web_access: true },
        { type: "function", name: "read" },
    ]);
    assert.deepEqual(transformed.include, [...MAGPIE_WEB_SEARCH_INCLUDES]);
});

test("translateWebSearchTool translates web_search function tool_choice and leaves other choices untouched", () => {
    const base: TestRequest = {
        model: "gpt-6-luna",
        input: [{ role: "user", content: "hi" }],
        tools: [
            { type: "function", name: "read" },
            { type: "function", name: "web_search" },
        ],
    };

    const targeted = applyResponsesRequest(
        { ...base, tool_choice: { type: "function", name: "web_search" } },
        { translateWebSearchTool: true },
    );
    assert.deepEqual(targeted.tool_choice, { type: "web_search" });
    assert.notEqual(targeted.tool_choice, MAGPIE_WEB_SEARCH_TOOL);

    const otherFn = applyResponsesRequest(
        { ...base, tool_choice: { type: "function", name: "read" } },
        { translateWebSearchTool: true },
    );
    assert.deepEqual(otherFn.tool_choice, { type: "function", name: "read" });

    const autoChoice = applyResponsesRequest(
        { ...base, tool_choice: "auto" },
        { translateWebSearchTool: true },
    );
    assert.equal(autoChoice.tool_choice, "auto");
});

test("checkpoint inserts after leading system/developer items and before conversation turns", () => {
    const checkpoint = { type: "compaction", encrypted_content: "opaque" };
    const base: TestRequest = {
        model: "gpt-6-luna",
        input: [
            { role: "system", content: "base instructions" },
            { role: "developer", content: "additional_tools" },
            { role: "user", content: "hello" },
            { role: "developer", content: "mid-conversation note" },
        ],
    };

    const transformed = applyResponsesRequest(base, {
        checkpoint,
    });

    assert.deepEqual(transformed.input, [
        { role: "system", content: "base instructions" },
        { role: "developer", content: "additional_tools" },
        checkpoint,
        { role: "user", content: "hello" },
        { role: "developer", content: "mid-conversation note" },
    ]);
    // Original input is not mutated.
    assert.equal(base.input?.length, 4);

    const withoutLeading = applyResponsesRequest(
        { input: [{ role: "user", content: "hello" }] },
        { checkpoint },
    );
    assert.deepEqual(withoutLeading.input, [checkpoint, { role: "user", content: "hello" }]);

    assert.throws(() => applyResponsesRequest({ input: "raw" }, { checkpoint }), TypeError);
});

test("streamMagpieResponses keeps model.provider as magpie, strips custom options, and forwards events", async () => {
    let seenProvider: string | undefined;
    let seenOptions: (OpenAIResponsesOptions & Record<string, unknown>) | undefined;
    const seenPayloads: TestRequest[] = [];
    const expectedMessage = makeAssistantMessage("magpie");
    const checkpoint = { type: "compaction", encrypted_content: "opaque" };

    const stream = streamMagpieResponses(
        model,
        context,
        {
            apiKey: "test-key",
            translateWebSearchTool: true,
            checkpoint,
            onPayload: (payload) => {
                const record = payload as TestRequest;
                seenPayloads.push(record);
                return { ...record, samplingParams: { top_p: 0.5 } };
            },
        },
        {
            api: {
                stream: (delegatedModel, _ctx, options) => {
                    seenProvider = delegatedModel.provider;
                    seenOptions = options as OpenAIResponsesOptions & Record<string, unknown>;
                    const payloadPromise = options?.onPayload?.(
                        {
                            model: delegatedModel.id,
                            input: [
                                { role: "developer", content: "sys" },
                                { role: "user", content: "hi" },
                            ],
                            tools: [{ type: "function", name: "web_search" }],
                        },
                        delegatedModel,
                    );
                    const out = createAssistantMessageEventStream();
                    void Promise.resolve(payloadPromise).then((finalPayload) => {
                        assert.equal((finalPayload as TestRequest).samplingParams?.top_p, 0.5);
                        out.push({ type: "start", partial: expectedMessage });
                        out.push({ type: "done", reason: "stop", message: expectedMessage });
                        out.end();
                    });
                    return out;
                },
                streamSimple: () => {
                    throw new Error("streamSimple should not be called");
                },
            },
        },
    );

    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) {
        events.push(event);
    }
    const finalMessage = await stream.result();

    assert.equal(seenProvider, "magpie");
    assert.ok(seenOptions);
    assert.equal("translateWebSearchTool" in seenOptions, false);
    assert.equal("checkpoint" in seenOptions, false);
    assert.equal(seenOptions.apiKey, "test-key");
    assert.equal(seenPayloads.length, 1);
    assert.deepEqual(seenPayloads[0], {
        model: "gpt-6-luna",
        input: [{ role: "developer", content: "sys" }, checkpoint, { role: "user", content: "hi" }],
        tools: [{ type: "web_search" }],
        include: [...MAGPIE_WEB_SEARCH_INCLUDES],
    });
    assert.deepEqual(
        events.map((event) => event.type),
        ["start", "done"],
    );
    assert.equal(finalMessage.provider, "magpie");
    assert.equal(finalMessage.stopReason, "stop");
});

test("streamMagpieResponses omits onPayload when no transforms are active", async () => {
    let seenOptions: (OpenAIResponsesOptions & Record<string, unknown>) | undefined;
    const expectedMessage = makeAssistantMessage("magpie");

    const stream = streamMagpieResponses(
        model,
        context,
        {
            apiKey: "test-key",
            translateWebSearchTool: false,
        },
        {
            api: {
                stream: (_delegatedModel, _ctx, options) => {
                    seenOptions = options as OpenAIResponsesOptions & Record<string, unknown>;
                    return makeFakeStream([
                        { type: "done", reason: "stop", message: expectedMessage },
                    ]);
                },
                streamSimple: () => {
                    throw new Error("streamSimple should not be called");
                },
            },
        },
    );

    const finalMessage = await stream.result();
    assert.ok(seenOptions);
    assert.equal(seenOptions.apiKey, "test-key");
    assert.equal("translateWebSearchTool" in seenOptions, false);
    assert.equal("onPayload" in seenOptions, false);
    assert.equal(finalMessage.provider, "magpie");
});

test("streamMagpieResponsesSimple delegates directly to api.streamSimple with magpie provider and stripped options", async () => {
    let seenProvider: string | undefined;
    let seenOptions: (SimpleStreamOptions & Record<string, unknown>) | undefined;
    const seenPayloads: TestRequest[] = [];
    const expectedMessage = makeAssistantMessage("magpie");

    const stream = streamMagpieResponsesSimple(
        model,
        context,
        {
            reasoning: "low",
            maxTokens: 1024,
            translateWebSearchTool: false,
        },
        {
            api: {
                stream: () => {
                    throw new Error("stream should not be called");
                },
                streamSimple: (delegatedModel, _ctx, options) => {
                    seenProvider = delegatedModel.provider;
                    seenOptions = options as SimpleStreamOptions & Record<string, unknown>;
                    return makeFakeStream([
                        { type: "done", reason: "stop", message: expectedMessage },
                    ]);
                },
            },
        },
    );

    const finalMessage = await stream.result();
    assert.equal(seenProvider, "magpie");
    assert.ok(seenOptions);
    assert.equal(seenOptions.reasoning, "low");
    assert.equal(seenOptions.maxTokens, 1024);
    assert.equal("translateWebSearchTool" in seenOptions, false);
    assert.equal("onPayload" in seenOptions, false);
    assert.equal(finalMessage.provider, "magpie");

    const checkpoint = { type: "compaction", encrypted_content: "opaque" };
    const transformedStream = streamMagpieResponsesSimple(
        model,
        context,
        {
            reasoning: "high",
            checkpoint,
            translateWebSearchTool: true,
            onPayload: (payload) => {
                seenPayloads.push(payload as TestRequest);
            },
        },
        {
            api: {
                stream: () => {
                    throw new Error("stream should not be called");
                },
                streamSimple: (delegatedModel, _ctx, options) => {
                    const out = createAssistantMessageEventStream();
                    void Promise.resolve(
                        options?.onPayload?.(
                            {
                                model: delegatedModel.id,
                                input: [{ role: "user", content: "hi" }],
                                tools: [{ type: "function", name: "web_search" }],
                            },
                            delegatedModel,
                        ),
                    ).then(() => {
                        out.push({ type: "done", reason: "stop", message: expectedMessage });
                        out.end();
                    });
                    return out;
                },
            },
        },
    );

    await transformedStream.result();
    assert.equal(seenPayloads.length, 1);
    assert.deepEqual(seenPayloads[0]?.input, [checkpoint, { role: "user", content: "hi" }]);
    assert.deepEqual(seenPayloads[0]?.tools, [{ type: "web_search" }]);
});

test("captureResponsesInput returns exact payload.input from real openAIResponsesApi with zero HTTP requests", async () => {
    const input = await captureResponsesInput(model, context);

    assert.ok(Array.isArray(input));
    assert.ok(input.length >= 2);
    assert.equal((input[0] as { role?: string }).role, "developer");
    const last = input.at(-1) as { role?: string; content?: unknown };
    assert.equal(last.role, "user");
    assert.deepEqual(last.content, [{ type: "input_text", text: "hello" }]);
});

test("captureResponsesInput rejects when captured payload input is not an array", async () => {
    await assert.rejects(
        () =>
            captureResponsesInput(
                model,
                context,
                {},
                {
                    api: {
                        stream: (delegatedModel, _ctx, options) => {
                            const out = createAssistantMessageEventStream();
                            queueMicrotask(async () => {
                                try {
                                    await options?.onPayload?.(
                                        { input: "invalid" },
                                        delegatedModel,
                                    );
                                    out.push({
                                        type: "done",
                                        reason: "stop",
                                        message: makeAssistantMessage("magpie"),
                                    });
                                } catch (error) {
                                    const message: AssistantMessage = {
                                        ...makeAssistantMessage("magpie"),
                                        stopReason: "error",
                                        errorMessage:
                                            error instanceof Error ? error.message : String(error),
                                    };
                                    out.push({ type: "error", reason: "error", error: message });
                                }
                                out.end();
                            });
                            return out;
                        },
                        streamSimple: () => {
                            throw new Error("streamSimple should not be called");
                        },
                    },
                },
            ),
        /Captured Responses payload input must be an array/,
    );
});
