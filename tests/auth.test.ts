import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { AuthContext, AuthInteraction } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    bindMagpieCredential,
    createMagpieAuth,
    type MagpieCredential,
    readMagpieCredential,
    readStoredEndpoint,
    resolveCredentialKey,
} from "../src/auth.ts";
import { MAGPIE_GATEWAY_API_KEY_ENV, MAGPIE_GATEWAY_URL_ENV } from "../src/config.ts";

const directories: string[] = [];

function temporaryDirectory(rawAuthJson?: string | object): string {
    const directory = mkdtempSync(join(tmpdir(), "magpie-auth-"));
    directories.push(directory);
    if (rawAuthJson !== undefined) {
        writeFileSync(
            join(directory, "auth.json"),
            typeof rawAuthJson === "string" ? rawAuthJson : JSON.stringify(rawAuthJson),
        );
    }
    return directory;
}

function makeCtx(values: Record<string, string | undefined> = {}): AuthContext {
    return {
        env: async (name) => values[name],
        fileExists: async () => false,
    };
}

function interaction(
    prompts: string[],
    signals: AbortSignal[] = [],
): AuthInteraction & { values: string[] } {
    let index = 0;
    return {
        values: [],
        async prompt(prompt) {
            signals.push(prompt.signal ?? AbortSignal.abort("unused"));
            const value = prompts[index];
            index += 1;
            if (value === undefined) {
                throw new Error("cancelled");
            }
            this.values.push(value);
            return value;
        },
        notify() {},
    };
}

after(() => {
    for (const directory of directories) {
        rmSync(directory, { recursive: true, force: true });
    }
});

describe("Magpie auth", () => {
    it("reads current credentials strictly and rejects corrupt or legacy shapes", () => {
        assert.equal(readMagpieCredential(temporaryDirectory()), undefined);
        assert.equal(readMagpieCredential(temporaryDirectory({})), undefined);

        const current = readMagpieCredential(
            temporaryDirectory({
                magpie: {
                    type: "api_key",
                    key: "current-key",
                    env: { [MAGPIE_GATEWAY_URL_ENV]: "https://current.example.com/v1/" },
                },
            }),
        );
        assert.deepEqual(current, {
            type: "api_key",
            key: "current-key",
            env: { [MAGPIE_GATEWAY_URL_ENV]: "https://current.example.com/v1/" },
        });
        assert.equal(
            readStoredEndpoint(
                temporaryDirectory({
                    magpie: {
                        type: "api_key",
                        key: "current-key",
                        env: { [MAGPIE_GATEWAY_URL_ENV]: "https://current.example.com/v1/" },
                    },
                }),
            ),
            "https://current.example.com",
        );

        const legacyOnly = readMagpieCredential(
            temporaryDirectory({
                magpie: {
                    type: "api_key",
                    apiKey: "legacy-key",
                    endpoint: "https://legacy.example.com/v1/",
                },
            }),
        );
        assert.deepEqual(legacyOnly, { type: "api_key" });

        assert.throws(() => readMagpieCredential(temporaryDirectory("{not-json")));
        assert.throws(() => readMagpieCredential(temporaryDirectory("[]")));
        assert.throws(() =>
            readMagpieCredential(temporaryDirectory({ magpie: { type: "oauth" } })),
        );
        assert.throws(() =>
            readMagpieCredential(temporaryDirectory({ magpie: { type: "api_key", key: 123 } })),
        );
        assert.throws(() =>
            readMagpieCredential(
                temporaryDirectory({
                    magpie: {
                        type: "api_key",
                        env: { [MAGPIE_GATEWAY_URL_ENV]: 42 },
                    },
                }),
            ),
        );
        assert.throws(() => readStoredEndpoint(temporaryDirectory("{corrupt")));
    });

    it("binds runtime overrides with endpoint-key isolation and trims blank env vars", () => {
        const credential: MagpieCredential = {
            type: "api_key",
            key: "stored-key",
            env: { [MAGPIE_GATEWAY_URL_ENV]: "https://stored.example.com" },
        };
        assert.deepEqual(
            bindMagpieCredential(credential, {
                [MAGPIE_GATEWAY_URL_ENV]: "https://runtime.example.com/v1/",
                [MAGPIE_GATEWAY_API_KEY_ENV]: "runtime-key",
            }),
            {
                endpoint: "https://runtime.example.com",
                baseUrl: "https://runtime.example.com/v1",
                apiKey: "runtime-key",
                endpointSource: "runtime",
                apiKeySource: "runtime",
            },
        );

        assert.equal(
            bindMagpieCredential(credential, {
                [MAGPIE_GATEWAY_URL_ENV]: "https://runtime.example.com/v1/",
            }),
            undefined,
        );

        assert.deepEqual(
            bindMagpieCredential(credential, {
                [MAGPIE_GATEWAY_URL_ENV]: "https://stored.example.com/",
                [MAGPIE_GATEWAY_API_KEY_ENV]: "   ",
            }),
            {
                endpoint: "https://stored.example.com",
                baseUrl: "https://stored.example.com/v1",
                apiKey: "stored-key",
                endpointSource: "runtime",
                apiKeySource: "stored",
            },
        );

        assert.deepEqual(
            bindMagpieCredential(credential, {
                [MAGPIE_GATEWAY_URL_ENV]: "  ",
                [MAGPIE_GATEWAY_API_KEY_ENV]: "",
            }),
            {
                endpoint: "https://stored.example.com",
                baseUrl: "https://stored.example.com/v1",
                apiKey: "stored-key",
                endpointSource: "stored",
                apiKeySource: "stored",
            },
        );
    });

    it("keeps check() and resolve() aligned and never runs command keys in check()", async () => {
        const markerDir = temporaryDirectory();
        const markerPath = join(markerDir, "ran");
        const scriptPath = join(markerDir, "key.mjs");
        writeFileSync(
            scriptPath,
            `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "1");\nconsole.log("cmd-key");\n`,
        );
        const commandCredential: MagpieCredential = {
            type: "api_key",
            key: `!node ${JSON.stringify(scriptPath)}`,
            env: { [MAGPIE_GATEWAY_URL_ENV]: "https://old.example.com" },
        };
        const auth = createMagpieAuth({ credentialLoader: () => commandCredential });

        const checkMatching = await auth.check?.({
            ctx: makeCtx({
                [MAGPIE_GATEWAY_URL_ENV]: "https://old.example.com/",
                [MAGPIE_GATEWAY_API_KEY_ENV]: "   ",
            }),
            credential: commandCredential,
            signal: new AbortController().signal,
        });
        assert.deepEqual(checkMatching, { type: "api_key" });
        assert.equal(existsSync(markerPath), false);

        const differentContext = makeCtx({
            [MAGPIE_GATEWAY_URL_ENV]: "https://new.example.com/v1/",
        });
        assert.equal(
            await auth.check?.({
                ctx: differentContext,
                credential: commandCredential,
                signal: new AbortController().signal,
            }),
            undefined,
        );
        assert.equal(
            await auth.resolve({
                ctx: differentContext,
                credential: commandCredential,
                signal: new AbortController().signal,
            }),
            undefined,
        );
        assert.equal(existsSync(markerPath), false);

        const explicitKeyContext = makeCtx({
            [MAGPIE_GATEWAY_URL_ENV]: "https://new.example.com/v1/",
            [MAGPIE_GATEWAY_API_KEY_ENV]: "runtime-key",
        });
        assert.deepEqual(
            await auth.check?.({
                ctx: explicitKeyContext,
                credential: commandCredential,
                signal: new AbortController().signal,
            }),
            { type: "api_key", source: MAGPIE_GATEWAY_API_KEY_ENV },
        );
        assert.deepEqual(
            await auth.resolve({
                ctx: explicitKeyContext,
                credential: commandCredential,
                signal: new AbortController().signal,
            }),
            {
                auth: { apiKey: "runtime-key", baseUrl: "https://new.example.com/v1" },
                env: { [MAGPIE_GATEWAY_URL_ENV]: "https://new.example.com" },
                source: MAGPIE_GATEWAY_API_KEY_ENV,
            },
        );
        assert.equal(existsSync(markerPath), false);

        const noEndpointContext = makeCtx({ [MAGPIE_GATEWAY_API_KEY_ENV]: "runtime-key" });
        assert.equal(
            await auth.check?.({
                ctx: noEndpointContext,
                signal: new AbortController().signal,
            }),
            undefined,
        );
        assert.equal(
            await auth.resolve({
                ctx: noEndpointContext,
                signal: new AbortController().signal,
            }),
            undefined,
        );

        const resolvedMatching = await auth.resolve({
            ctx: makeCtx({ [MAGPIE_GATEWAY_API_KEY_ENV]: "" }),
            credential: commandCredential,
            signal: new AbortController().signal,
        });
        assert.deepEqual(resolvedMatching, {
            auth: { apiKey: "cmd-key", baseUrl: "https://old.example.com/v1" },
            env: { [MAGPIE_GATEWAY_URL_ENV]: "https://old.example.com" },
            source: "stored API key",
        });
        assert.equal(existsSync(markerPath), true);
    });

    it("preserves env/command templates in login() and skips command on endpoint mismatch", async () => {
        const templateEnvName = "TEST_MAGPIE_TEMPLATE_KEY";
        const previousVar = process.env[templateEnvName];
        process.env[templateEnvName] = "resolved-env-key";
        const markerDir = temporaryDirectory();
        const markerPath = join(markerDir, "login-ran");
        const scriptPath = join(markerDir, "login-key.mjs");
        writeFileSync(
            scriptPath,
            `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, "1");\nconsole.log("cmd-secret");\n`,
        );
        const requests: Request[] = [];
        try {
            const envTemplateAuth = createMagpieAuth({
                credentialLoader: () => ({
                    type: "api_key",
                    key: "$TEST_MAGPIE_TEMPLATE_KEY",
                    env: { [MAGPIE_GATEWAY_URL_ENV]: "https://saved.example.com" },
                }),
                fetch: async (input, init) => {
                    requests.push(new Request(input, init));
                    return new Response(JSON.stringify({ data: [] }), { status: 200 });
                },
            });
            const envCredential = await envTemplateAuth.login?.({
                ...interaction(["https://saved.example.com/v1/", ""]),
                signal: new AbortController().signal,
            });
            assert.deepEqual(envCredential, {
                type: "api_key",
                key: "$TEST_MAGPIE_TEMPLATE_KEY",
                env: { [MAGPIE_GATEWAY_URL_ENV]: "https://saved.example.com" },
            });
            assert.equal(requests[0]?.headers.get("Authorization"), "Bearer resolved-env-key");

            const cmdTemplate = `!node ${JSON.stringify(scriptPath)}`;
            const cmdAuth = createMagpieAuth({
                credentialLoader: () => ({
                    type: "api_key",
                    key: cmdTemplate,
                    env: { [MAGPIE_GATEWAY_URL_ENV]: "https://saved.example.com" },
                }),
                fetch: async (input, init) => {
                    requests.push(new Request(input, init));
                    return new Response(JSON.stringify({ data: [] }), { status: 200 });
                },
            });
            const mismatchCredential = await cmdAuth.login?.({
                ...interaction(["https://other.example.com", "fresh-key"]),
                signal: new AbortController().signal,
            });
            assert.equal(existsSync(markerPath), false);
            assert.deepEqual(mismatchCredential, {
                type: "api_key",
                key: "fresh-key",
                env: { [MAGPIE_GATEWAY_URL_ENV]: "https://other.example.com" },
            });
            assert.equal(requests[1]?.headers.get("Authorization"), "Bearer fresh-key");

            const reuseCmdCredential = await cmdAuth.login?.({
                ...interaction(["https://saved.example.com", ""]),
                signal: new AbortController().signal,
            });
            assert.equal(existsSync(markerPath), true);
            assert.deepEqual(reuseCmdCredential, {
                type: "api_key",
                key: cmdTemplate,
                env: { [MAGPIE_GATEWAY_URL_ENV]: "https://saved.example.com" },
            });
            assert.equal(requests[2]?.headers.get("Authorization"), "Bearer cmd-secret");
        } finally {
            if (previousVar === undefined) {
                delete process.env[templateEnvName];
            } else {
                process.env[templateEnvName] = previousVar;
            }
        }
    });

    it("does not persist runtime API key overrides or mutate storage on validation failure", async () => {
        const previousApiKey = process.env[MAGPIE_GATEWAY_API_KEY_ENV];
        process.env[MAGPIE_GATEWAY_API_KEY_ENV] = "runtime-key";
        const agentDir = temporaryDirectory();
        try {
            const auth = createMagpieAuth({
                credentialLoader: () => ({
                    type: "api_key",
                    key: "saved-key",
                    env: { [MAGPIE_GATEWAY_URL_ENV]: "https://saved.example.com" },
                }),
                fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
            });
            const credential = await auth.login?.({
                ...interaction(["https://saved.example.com", ""]),
                signal: new AbortController().signal,
            });
            assert.equal(credential?.key, "saved-key");
            assert.equal(existsSync(join(agentDir, "auth.json")), false);

            const failingAuth = createMagpieAuth({
                credentialLoader: () => ({
                    type: "api_key",
                    key: "old-key",
                    env: { [MAGPIE_GATEWAY_URL_ENV]: "https://old.example.com" },
                }),
                fetch: async () => new Response("unauthorized", { status: 401 }),
            });
            await assert.rejects(
                () =>
                    failingAuth.login?.({
                        ...interaction(["https://old.example.com", ""]),
                        signal: new AbortController().signal,
                    }) as Promise<MagpieCredential>,
            );
        } finally {
            if (previousApiKey === undefined) {
                delete process.env[MAGPIE_GATEWAY_API_KEY_ENV];
            } else {
                process.env[MAGPIE_GATEWAY_API_KEY_ENV] = previousApiKey;
            }
        }
    });

    it("lets Pi resolve a generated env reference from auth.json", async () => {
        const previousApiKey = process.env[MAGPIE_GATEWAY_API_KEY_ENV];
        delete process.env[MAGPIE_GATEWAY_API_KEY_ENV];
        const agentDir = temporaryDirectory({
            magpie: {
                type: "api_key",
                key: "stored-key",
                env: { [MAGPIE_GATEWAY_URL_ENV]: "https://stored.example.com" },
            },
        });
        writeFileSync(
            join(agentDir, "models.json"),
            JSON.stringify({
                providers: {
                    magpie: {
                        name: "Magpie",
                        baseUrl: "https://stored.example.com/v1",
                        apiKey: `$${MAGPIE_GATEWAY_API_KEY_ENV}`,
                        api: "openai-responses",
                        authHeader: true,
                        models: [{ id: "stored-model", name: "Stored Model" }],
                    },
                },
            }),
        );

        const runtime = await ModelRuntime.create({
            authPath: join(agentDir, "auth.json"),
            modelsPath: join(agentDir, "models.json"),
            allowModelNetwork: false,
        });
        try {
            const auth = await runtime.getAuth("magpie");
            assert.equal(auth?.auth.apiKey, "stored-key");
            assert.equal(auth?.source, "stored credential");
            assert.equal(
                runtime
                    .getAllModels()
                    .some(
                        (model) =>
                            model.provider === "magpie" &&
                            model.id === "stored-model" &&
                            model.baseUrl === "https://stored.example.com/v1",
                    ),
                true,
            );
        } finally {
            await runtime.dispose();
            if (previousApiKey === undefined) {
                delete process.env[MAGPIE_GATEWAY_API_KEY_ENV];
            } else {
                process.env[MAGPIE_GATEWAY_API_KEY_ENV] = previousApiKey;
            }
        }
    });

    it("preserves literal $digits keys and non-URL credential.env entries", async () => {
        const literalCredential: MagpieCredential = {
            type: "api_key",
            key: "sk-$1234",
            env: { [MAGPIE_GATEWAY_URL_ENV]: "https://literal.example.com" },
        };
        assert.equal(resolveCredentialKey(literalCredential), "sk-$1234");
        assert.equal(bindMagpieCredential(literalCredential, {})?.apiKey, "sk-$1234");

        const dir = temporaryDirectory({
            magpie: {
                type: "api_key",
                key: "$TOKEN",
                env: {
                    [MAGPIE_GATEWAY_URL_ENV]: "https://env.example.com",
                    TOKEN: "from-credential-env",
                },
            },
        });
        const loaded = readMagpieCredential(dir);
        assert.deepEqual(loaded, {
            type: "api_key",
            key: "$TOKEN",
            env: {
                [MAGPIE_GATEWAY_URL_ENV]: "https://env.example.com",
                TOKEN: "from-credential-env",
            },
        });
        assert.equal(bindMagpieCredential(loaded, {})?.apiKey, "from-credential-env");

        const requests: Request[] = [];
        const auth = createMagpieAuth({
            credentialLoader: () => loaded,
            fetch: async (input, init) => {
                requests.push(new Request(input, init));
                return new Response(JSON.stringify({ data: [] }), { status: 200 });
            },
        });
        const reused = await auth.login?.({
            ...interaction(["https://env.example.com/v1/", ""]),
            signal: new AbortController().signal,
        });
        assert.deepEqual(reused, {
            type: "api_key",
            key: "$TOKEN",
            env: {
                [MAGPIE_GATEWAY_URL_ENV]: "https://env.example.com",
                TOKEN: "from-credential-env",
            },
        });
        assert.equal(requests[0]?.headers.get("Authorization"), "Bearer from-credential-env");
    });

    it("tolerates corrupt stored MAGPIE_GATEWAY_URL during login() and explicit runtime overrides", async () => {
        const corruptCredential: MagpieCredential = {
            type: "api_key",
            key: "old-key",
            env: { [MAGPIE_GATEWAY_URL_ENV]: "http://insecure.example.com" },
        };
        const auth = createMagpieAuth({
            credentialLoader: () => corruptCredential,
            fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
        });

        // Runtime URL override without API key override fails closed (never reuses saved key).
        const urlOnlyCtx = makeCtx({ [MAGPIE_GATEWAY_URL_ENV]: "https://override.example.com" });
        assert.equal(
            await auth.check?.({
                ctx: urlOnlyCtx,
                credential: corruptCredential,
                signal: new AbortController().signal,
            }),
            undefined,
        );
        assert.equal(
            await auth.resolve({
                ctx: urlOnlyCtx,
                credential: corruptCredential,
                signal: new AbortController().signal,
            }),
            undefined,
        );

        // Runtime URL + API key overrides succeed despite corrupt stored URL.
        const fullOverrideCtx = makeCtx({
            [MAGPIE_GATEWAY_URL_ENV]: "https://override.example.com/v1/",
            [MAGPIE_GATEWAY_API_KEY_ENV]: "override-key",
        });
        assert.deepEqual(
            await auth.check?.({
                ctx: fullOverrideCtx,
                credential: corruptCredential,
                signal: new AbortController().signal,
            }),
            { type: "api_key", source: MAGPIE_GATEWAY_API_KEY_ENV },
        );
        assert.deepEqual(
            await auth.resolve({
                ctx: fullOverrideCtx,
                credential: corruptCredential,
                signal: new AbortController().signal,
            }),
            {
                auth: { apiKey: "override-key", baseUrl: "https://override.example.com/v1" },
                env: { [MAGPIE_GATEWAY_URL_ENV]: "https://override.example.com" },
                source: MAGPIE_GATEWAY_API_KEY_ENV,
            },
        );

        // login() succeeds and repairs the corrupt stored URL without reusing old key.
        const repaired = await auth.login?.({
            ...interaction(["https://repaired.example.com", "new-key"]),
            signal: new AbortController().signal,
        });
        assert.deepEqual(repaired, {
            type: "api_key",
            key: "new-key",
            env: { [MAGPIE_GATEWAY_URL_ENV]: "https://repaired.example.com" },
        });
    });
});
