import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
    getConfig,
    joinMagpieUrl,
    MAGPIE_CATALOG_TTL_MS,
    MAGPIE_GATEWAY_API_KEY_ENV,
    MAGPIE_GATEWAY_URL_ENV,
    MAGPIE_PROVIDER_ID,
    matchesModelGlobs,
    normalizeMagpieEndpoint,
    parseMagpieConfig,
} from "../src/config.ts";

const directories: string[] = [];

function temporaryDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), "magpie-config-"));
    directories.push(directory);
    return directory;
}

after(() => {
    for (const directory of directories) {
        rmSync(directory, { recursive: true, force: true });
    }
});

describe("Magpie config", () => {
    it("exports canonical provider and environment constants", () => {
        assert.equal(MAGPIE_PROVIDER_ID, "magpie");
        assert.equal(MAGPIE_GATEWAY_URL_ENV, "MAGPIE_GATEWAY_URL");
        assert.equal(MAGPIE_GATEWAY_API_KEY_ENV, "MAGPIE_GATEWAY_API_KEY");
        assert.equal(MAGPIE_CATALOG_TTL_MS, 5 * 60 * 1000);
    });

    it("uses defaults when magpie.json is missing", () => {
        const config = getConfig(temporaryDirectory());
        assert.deepEqual(config, {
            webSearch: { enabled: true, mode: "auto" },
            remoteCompaction: { models: [] },
        });
    });

    it("validates and preserves configured values", () => {
        const directory = temporaryDirectory();
        writeFileSync(
            join(directory, "magpie.json"),
            JSON.stringify({
                webSearch: { enabled: false, mode: "tool", model: "codex/gpt-6-luna" },
                remoteCompaction: { models: ["codex/*", "gemini/**"] },
            }),
        );
        assert.deepEqual(getConfig(directory), {
            webSearch: { enabled: false, mode: "tool", model: "codex/gpt-6-luna" },
            remoteCompaction: { models: ["codex/*", "gemini/**"] },
        });
    });

    it("rejects invalid configuration", () => {
        assert.throws(() => parseMagpieConfig({ webSearch: { mode: "invalid" } }));
        assert.throws(() => parseMagpieConfig({ remoteCompaction: { models: "codex/*" } }));
        assert.throws(() => parseMagpieConfig({ webSearch: { model: "   " } }));
        assert.throws(() => parseMagpieConfig([]));
        assert.throws(() => parseMagpieConfig(null), /magpie\.json must contain an object/);

        const directory = temporaryDirectory();
        writeFileSync(join(directory, "magpie.json"), "null");
        assert.throws(() => getConfig(directory), /magpie\.json must contain an object/);
    });

    it("matches model globs case-sensitively", () => {
        assert.equal(matchesModelGlobs("codex/gpt-6-luna", ["codex/*"]), true);
        assert.equal(matchesModelGlobs("CODEX/gpt-6-luna", ["codex/*"]), false);
        assert.equal(matchesModelGlobs("codex/a/b", ["codex/*"]), false);
        assert.equal(matchesModelGlobs("codex/a/b", ["codex/**"]), true);
        assert.equal(matchesModelGlobs("anything/at/all", ["**"]), true);
    });

    it("normalizes root, subpath, HTTP/HTTPS, and /v1 endpoints strictly", () => {
        assert.equal(normalizeMagpieEndpoint("https://gw.example.com/"), "https://gw.example.com");
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com///"),
            "https://gw.example.com",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com/v1"),
            "https://gw.example.com",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com/v1/"),
            "https://gw.example.com",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com//v1/"),
            "https://gw.example.com",
        );
        assert.equal(
            normalizeMagpieEndpoint(normalizeMagpieEndpoint("https://gw.example.com//v1/")),
            "https://gw.example.com",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com/api/v1"),
            "https://gw.example.com/api",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com/api/v1/"),
            "https://gw.example.com/api",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com/api//v1/"),
            "https://gw.example.com/api",
        );
        assert.equal(
            normalizeMagpieEndpoint(normalizeMagpieEndpoint("https://gw.example.com/api//v1/")),
            "https://gw.example.com/api",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com/apiv1"),
            "https://gw.example.com/apiv1",
        );
        assert.equal(
            normalizeMagpieEndpoint("https://gw.example.com/apiv1/"),
            "https://gw.example.com/apiv1",
        );
        assert.equal(normalizeMagpieEndpoint("http://localhost:8080/v1/"), "http://localhost:8080");
        assert.equal(
            normalizeMagpieEndpoint("http://127.0.0.1:8080/sub/v1"),
            "http://127.0.0.1:8080/sub",
        );
        assert.equal(normalizeMagpieEndpoint("http://[::1]:8080/v1/"), "http://[::1]:8080");
        assert.equal(
            normalizeMagpieEndpoint("  https://gw.example.com/v1/  "),
            "https://gw.example.com",
        );

        assert.throws(() => normalizeMagpieEndpoint(""));
        assert.throws(() => normalizeMagpieEndpoint("   "));
        assert.throws(() => normalizeMagpieEndpoint("not-a-url"));
        assert.equal(normalizeMagpieEndpoint("http://gw.example.com"), "http://gw.example.com");
        assert.equal(
            normalizeMagpieEndpoint("http://100.64.1.2:3425/v1"),
            "http://100.64.1.2:3425",
        );
        assert.equal(
            normalizeMagpieEndpoint("http://magpie.ts.net:3425"),
            "http://magpie.ts.net:3425",
        );
        assert.throws(() => normalizeMagpieEndpoint("ftp://localhost/v1"));
        assert.throws(() => normalizeMagpieEndpoint("ws://localhost:8080/v1"));
        assert.throws(() => normalizeMagpieEndpoint("https://user:pass@gw.example.com"));
        assert.throws(() => normalizeMagpieEndpoint("https://user@gw.example.com"));
        assert.throws(() => normalizeMagpieEndpoint("https://gw.example.com?foo=bar"));
        assert.throws(() => normalizeMagpieEndpoint("https://gw.example.com#section"));
    });

    it("joins normalized endpoint and path cleanly", () => {
        assert.equal(
            joinMagpieUrl("https://gw.example.com/v1/", "/v1/models"),
            "https://gw.example.com/v1/models",
        );
        assert.equal(
            joinMagpieUrl("https://gw.example.com/api/v1", "v1/responses"),
            "https://gw.example.com/api/v1/responses",
        );
        assert.equal(joinMagpieUrl("http://[::1]:8080/", "/v1"), "http://[::1]:8080/v1");
    });
});
