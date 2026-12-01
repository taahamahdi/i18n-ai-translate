import type { MockedFunction } from "vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type TranslationContext from "../interfaces/translation_context";

const fr = (v: string): string => `${v}_fr`;
const es = (v: string): string => `${v}_es`;

// Values the fake pipeline leaves out, like the real pipelines do
// for keys that exhausted their retries.
const SKIPPED_VALUE = "__skipped__";

function fakeTranslateCtx(ctx: TranslationContext): Object {
    const translateFn = ctx.options.outputLanguageCode === "fr" ? fr : es;
    return Object.fromEntries(
        Object.entries(ctx.flatInput)
            .filter(([, v]) => v !== SKIPPED_VALUE)
            .map(([k, v]) => [k, translateFn(v as string)]),
    );
}

// These tests exercise the translate / translateFile / translateDirectory
// orchestration around the pipelines, not the pipelines themselves.
// Stubbing the CSV and JSON pipelines keeps the tests fast and
// deterministic. End-to-end coverage of the real pipelines lives in
// concurrency.spec.ts.
vi.mock("../generate_json/generate", () => ({
    __esModule: true,
    default: class GenerateTranslationJSON {
        translateJSON(ctx: TranslationContext): Object {
            return fakeTranslateCtx(ctx);
        }
    },
}));

vi.mock("../generate_csv/generate", () => ({
    __esModule: true,
    default: (ctx: TranslationContext) => fakeTranslateCtx(ctx),
}));

// eslint-disable-next-line import/first
import fs from "fs";
// eslint-disable-next-line import/first
import os from "os";
// eslint-disable-next-line import/first
import path from "path";

// eslint-disable-next-line import/first
import * as utils from "../utils";
// eslint-disable-next-line import/first
import { translate, translateDiff } from "../translate";
// eslint-disable-next-line import/first
import {
    translateDirectory,
    translateDirectoryDiff,
} from "../translate_directory";
// eslint-disable-next-line import/first
import { translateFile, translateFileDiff } from "../translate_file";
// eslint-disable-next-line import/first
import Engine from "../enums/engine";
// eslint-disable-next-line import/first
import PromptMode from "../enums/prompt_mode";
// eslint-disable-next-line import/first
import RateLimiter from "../rate_limiter";
// eslint-disable-next-line import/first
import { po } from "gettext-parser";
// eslint-disable-next-line import/first
import {
    createCache,
    getCachedTranslation,
    setCachedTranslation,
} from "../cache";

const mkCaseDir = (): string =>
    fs.mkdtempSync(path.join(os.tmpdir(), "i18n-case-"));

// Minimal PO file: a header plus one msgid/msgstr per pair. Source
// files pass "" for the msgstr; target files carry existing values.
const poFile = (lang: string, pairs: Array<[string, string]>): string =>
    [
        "msgid \"\"",
        "msgstr \"\"",
        "\"Content-Type: text/plain; charset=UTF-8\\n\"",
        `"Language: ${lang}\\n"`,
        "",
        ...pairs.flatMap(([id, str]) => [
            `msgid "${id}"`,
            `msgstr "${str}"`,
            "",
        ]),
    ].join("\n");

describe.each(Object.values(PromptMode))(
    "translate (promptMode=%s)",
    (promptMode) => {
        it("translates a flat JSON object", async () => {
            const result = await translate({
                engine: Engine.ChatGPT,
                inputJSON: { hello: "Hello" },
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputLanguageCode: "fr",
                promptMode,
                rateLimitMs: 0,
            } as any);

            expect(result).toEqual({ hello: fr("Hello") });
        });

        it("translates a nested JSON object", async () => {
            const result = await translate({
                engine: Engine.ChatGPT,
                inputJSON: { greeting: { text: "Hello" } },
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputLanguageCode: "fr",
                promptMode,
                rateLimitMs: 0,
            } as any);

            expect(result).toEqual({ greeting: { text: fr("Hello") } });
        });

        it("de-duplicates identical strings and includes them all in output", async () => {
            const input = { a: "Hello", b: "Hello", c: { d: "Hello" } };

            const result = await translate({
                engine: Engine.ChatGPT,
                inputJSON: input,
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputLanguageCode: "fr",
                promptMode,
                rateLimitMs: 0,
            } as any);

            expect(result).toEqual({
                a: fr("Hello"),
                b: fr("Hello"),
                c: { d: fr("Hello") },
            });
        });

        it("keeps the other keys when a de-duplicated key is skipped", async () => {
            const input = {
                a: SKIPPED_VALUE,
                b: SKIPPED_VALUE,
                c: "Hello",
                d: "Line one\nLine two",
            };

            const result = await translate({
                engine: Engine.ChatGPT,
                inputJSON: input,
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputLanguageCode: "fr",
                promptMode,
                rateLimitMs: 0,
            } as any);

            expect(result).toEqual({
                c: fr("Hello"),
                d: fr("Line one\nLine two"),
            });
        });
    },
);

describe("translate with a cache", () => {
    it("serves cached hits without calling the model and records misses", async () => {
        const cache = createCache();
        // Seed a value the fake pipeline would otherwise render as
        // "Hello_fr"; a sentinel proves the cache short-circuited it.
        setCachedTranslation(cache, "en", "fr", "", "Hello", "CACHED_HELLO");

        const result = await translate({
            cache,
            engine: Engine.ChatGPT,
            inputJSON: { greeting: "Hello", other: "World" },
            inputLanguageCode: "en",
            model: "gpt-4o",
            outputLanguageCode: "fr",
            promptMode: PromptMode.JSON,
            rateLimitMs: 0,
        } as any);

        // greeting came from the cache; other went through the model.
        expect(result).toEqual({ greeting: "CACHED_HELLO", other: fr("World") });

        // The freshly translated miss is now cached for next time.
        expect(getCachedTranslation(cache, "en", "fr", "", "World")).toBe(
            fr("World"),
        );
    });

    it("does not reuse a cached entry across a different context", async () => {
        const cache = createCache();
        setCachedTranslation(cache, "en", "fr", "", "Hello", "CACHED_HELLO");

        const result = await translate({
            cache,
            context: "a formal banking app",
            engine: Engine.ChatGPT,
            inputJSON: { greeting: "Hello" },
            inputLanguageCode: "en",
            model: "gpt-4o",
            outputLanguageCode: "fr",
            promptMode: PromptMode.JSON,
            rateLimitMs: 0,
        } as any);

        // Different context → cache miss → model translation, not the sentinel.
        expect(result).toEqual({ greeting: fr("Hello") });
    });
});

describe.each(Object.values(PromptMode))(
    "translateDiff (promptMode=%s)",
    (promptMode) => {
        it("only touches added / changed keys", async () => {
            const before = { greeting: "Hello", unchanged: "Stay" };
            const after = { added: "New", greeting: "Hi" };

            const out = await translateDiff({
                engine: Engine.ChatGPT,
                inputJSONAfter: after,
                inputJSONBefore: before,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                toUpdateJSONs: {
                    fr: { greeting: "Bonjour", unchanged: "Rester" },
                },
            } as any);

            const frOut = out.fr!;
            expect(frOut).toEqual({ added: fr("New"), greeting: fr("Hi") });
        });

        it("preserves existing translations for keys that were not added/modified/deleted", async () => {
            // Regression test for the data-loss bug where translateDiff
            // wiped existing target keys on any diff run.
            const before = { keepA: "A", keepB: "B" };
            const after = { added: "New", keepA: "A", keepB: "B" };

            const out = await translateDiff({
                engine: Engine.ChatGPT,
                inputJSONAfter: after,
                inputJSONBefore: before,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                toUpdateJSONs: {
                    fr: { keepA: "Pre-existing A", keepB: "Pre-existing B" },
                },
            } as any);

            expect(out.fr).toEqual({
                added: fr("New"),
                keepA: "Pre-existing A",
                keepB: "Pre-existing B",
            });
        });

        it("only touches added / changed keys with nested objects", async () => {
            const before = { greeting: { text: "Hello" }, unchanged: "Stay" };
            const after = { added: "New", greeting: { text: "Hi" } };

            const out = await translateDiff({
                engine: Engine.ChatGPT,
                inputJSONAfter: after,
                inputJSONBefore: before,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                toUpdateJSONs: {
                    fr: { greeting: { text: "Bonjour" }, unchanged: "Rester" },
                },
            } as any);

            const frOut = out.fr!;
            expect(frOut).toEqual({
                added: fr("New"),
                greeting: { text: fr("Hi") },
            });
        });

        it("prunes removed keys", async () => {
            const before = { greeting: "Hello", unused: "Unused" };
            const after = { greeting: "Hi" };

            const out = await translateDiff({
                engine: Engine.ChatGPT,
                inputJSONAfter: after,
                inputJSONBefore: before,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                toUpdateJSONs: {
                    fr: { greeting: "Bonjour", unused: "Obsolete" },
                },
            } as any);

            const frOut = out.fr!;
            expect(frOut).toEqual({ greeting: fr("Hi") }); // 'unused' pruned
        });

        it("handles empty input gracefully", async () => {
            const out = await translateDiff({
                engine: Engine.ChatGPT,
                inputJSONAfter: {},
                inputJSONBefore: {},
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                toUpdateJSONs: { fr: {} },
            } as any);

            expect(out).toEqual({ fr: {} });
        });

        it("handles multiple languages", async () => {
            const before = { greeting: "Hello" };
            const after = { added: "New", greeting: "Hi" };

            const out = await translateDiff({
                engine: Engine.ChatGPT,
                inputJSONAfter: after,
                inputJSONBefore: before,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                toUpdateJSONs: {
                    es: { greeting: "Hola" },
                    fr: { greeting: "Bonjour" },
                },
            } as any);

            expect(out.fr).toEqual({ added: fr("New"), greeting: fr("Hi") });
            expect(out.es).toEqual({ added: es("New"), greeting: es("Hi") });
        });
    },
);

describe.each(Object.values(PromptMode))(
    "translateFile (promptMode=%s)",
    (promptMode) => {
        it("creates a sibling file with translated JSON", async () => {
            const dir = mkCaseDir();
            const inputPath = path.join(dir, "en.json");
            const outputPath = path.join(dir, "fr.json");

            fs.writeFileSync(inputPath, JSON.stringify({ cat: "Cat" }));

            await translateFile({
                engine: Engine.ChatGPT,
                forceLanguageName: "fr",
                inputFilePath: inputPath,
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputFilePath: outputPath,
                promptMode,
                rateLimitMs: 0,
            } as any);

            const translated = JSON.parse(fs.readFileSync(outputPath, "utf-8"));
            expect(translated).toEqual({ cat: fr("Cat") });
        });

        it("handles empty input file gracefully", async () => {
            const dir = mkCaseDir();
            const inputPath = path.join(dir, "en.json");
            const outputPath = path.join(dir, "fr.json");

            fs.writeFileSync(inputPath, JSON.stringify({}));

            await translateFile({
                engine: Engine.ChatGPT,
                forceLanguageName: "fr",
                inputFilePath: inputPath,
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputFilePath: outputPath,
                promptMode,
                rateLimitMs: 0,
            } as any);

            const translated = JSON.parse(fs.readFileSync(outputPath, "utf-8"));
            expect(translated).toEqual({});
        });
    },
);

describe.each(Object.values(PromptMode))(
    "translateFileDiff (promptMode=%s)",
    (promptMode) => {
        it("updates only the changed keys in-place", async () => {
            const dir = mkCaseDir();
            const beforePath = path.join(dir, "before_en.json");
            const afterPath = path.join(dir, "after_en.json");
            const frPath = path.join(dir, "fr.json");

            fs.writeFileSync(beforePath, JSON.stringify({ key: "Old" }));
            fs.writeFileSync(
                afterPath,
                JSON.stringify({ added: "Yes", key: "New" }),
            );
            fs.writeFileSync(frPath, JSON.stringify({ key: "Ancien" }));

            await translateFileDiff({
                engine: Engine.ChatGPT,
                inputAfterFileOrPath: afterPath,
                inputBeforeFileOrPath: beforePath,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
            } as any);

            const out = JSON.parse(fs.readFileSync(frPath, "utf-8"));
            expect(out).toEqual({ added: fr("Yes"), key: fr("New") });
        });

        it("prunes removed keys", async () => {
            const dir = mkCaseDir();
            const beforePath = path.join(dir, "before_en.json");
            const afterPath = path.join(dir, "after_en.json");
            const frPath = path.join(dir, "fr.json");

            fs.writeFileSync(
                beforePath,
                JSON.stringify({ key: "Old", unused: "Unused" }),
            );
            fs.writeFileSync(afterPath, JSON.stringify({ key: "New" }));
            fs.writeFileSync(
                frPath,
                JSON.stringify({ key: "Ancien", unused: "Obsolete" }),
            );

            await translateFileDiff({
                engine: Engine.ChatGPT,
                inputAfterFileOrPath: afterPath,
                inputBeforeFileOrPath: beforePath,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
            } as any);

            const out = JSON.parse(fs.readFileSync(frPath, "utf-8"));
            expect(out).toEqual({ key: fr("New") }); // 'unused' pruned
        });

        it("handles multiple languages", async () => {
            const dir = mkCaseDir();
            const beforePath = path.join(dir, "before_en.json");
            const afterPath = path.join(dir, "after_en.json");
            const frPath = path.join(dir, "fr.json");
            const esPath = path.join(dir, "es.json");

            fs.writeFileSync(beforePath, JSON.stringify({ key: "Old" }));
            fs.writeFileSync(
                afterPath,
                JSON.stringify({ added: "Yes", key: "New" }),
            );
            fs.writeFileSync(frPath, JSON.stringify({ key: "Ancien" }));
            fs.writeFileSync(esPath, JSON.stringify({ key: "Viejo" }));

            await translateFileDiff({
                engine: Engine.ChatGPT,
                inputAfterFileOrPath: afterPath,
                inputBeforeFileOrPath: beforePath,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
            } as any);

            const frOut = JSON.parse(fs.readFileSync(frPath, "utf-8"));
            const esOut = JSON.parse(fs.readFileSync(esPath, "utf-8"));

            expect(frOut).toEqual({ added: fr("Yes"), key: fr("New") });
            expect(esOut).toEqual({ added: es("Yes"), key: es("New") });
        });

        it("skips targets listed in --exclude-languages", async () => {
            const dir = mkCaseDir();
            const beforePath = path.join(dir, "before_en.json");
            const afterPath = path.join(dir, "after_en.json");
            const frPath = path.join(dir, "fr.json");
            const esPath = path.join(dir, "es.json");

            fs.writeFileSync(beforePath, JSON.stringify({ key: "Old" }));
            fs.writeFileSync(
                afterPath,
                JSON.stringify({ added: "Yes", key: "New" }),
            );
            fs.writeFileSync(frPath, JSON.stringify({ key: "Ancien" }));
            fs.writeFileSync(esPath, JSON.stringify({ key: "Viejo" }));

            await translateFileDiff({
                engine: Engine.ChatGPT,
                excludeLanguages: ["fr"],
                inputAfterFileOrPath: afterPath,
                inputBeforeFileOrPath: beforePath,
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
            } as any);

            // fr was excluded, so it retains its original content;
            // es is still translated.
            const frOut = JSON.parse(fs.readFileSync(frPath, "utf-8"));
            const esOut = JSON.parse(fs.readFileSync(esPath, "utf-8"));

            expect(frOut).toEqual({ key: "Ancien" });
            expect(esOut).toEqual({ added: es("Yes"), key: es("New") });
        });
    },
);

describe.each(Object.values(PromptMode))(
    "translateDirectory (promptMode=%s)",
    (promptMode) => {
        it("replicates the directory hierarchy for the target language", async () => {
            const dir = mkCaseDir();
            const enDir = path.join(dir, "en");
            fs.mkdirSync(enDir, { recursive: true });

            const enFile = path.join(enDir, "app.json");
            fs.writeFileSync(enFile, JSON.stringify({ welcome: "Welcome" }));

            await translateDirectory({
                baseDirectory: dir,
                engine: Engine.ChatGPT,
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputLanguageCode: "fr",
                promptMode,
                rateLimitMs: 0,
            } as any);

            const frFile = path.join(dir, "fr", "app.json");
            const frJSON = JSON.parse(fs.readFileSync(frFile, "utf-8"));
            expect(frJSON).toEqual({ welcome: fr("Welcome") });
        });

        it("handles nested directories", async () => {
            const dir = mkCaseDir();
            const enDir = path.join(dir, "en", "nested");
            fs.mkdirSync(enDir, { recursive: true });

            const enFile = path.join(enDir, "app.json");
            fs.writeFileSync(enFile, JSON.stringify({ greeting: "Hello" }));

            await translateDirectory({
                baseDirectory: dir,
                engine: Engine.ChatGPT,
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputLanguageCode: "fr",
                promptMode,
                rateLimitMs: 0,
            } as any);

            const frFile = path.join(dir, "fr", "nested", "app.json");
            const frJSON = JSON.parse(fs.readFileSync(frFile, "utf-8"));
            expect(frJSON).toEqual({ greeting: fr("Hello") });
        });

        it("handles multiple files with various amounts of nesting", async () => {
            const dir = mkCaseDir();
            const enDir = path.join(dir, "en");
            fs.mkdirSync(enDir, { recursive: true });

            // ── layout ────────────────────────────────────────────
            // base/en/app.json          { welcome: "Welcome" }
            // base/en/nested/app.json  { greeting: "Hello" }
            const enFile1 = path.join(enDir, "app.json");
            const enFile2 = path.join(enDir, "nested", "app.json");
            fs.mkdirSync(path.dirname(enFile2), { recursive: true });
            fs.writeFileSync(enFile1, JSON.stringify({ welcome: "Welcome" }));
            fs.writeFileSync(enFile2, JSON.stringify({ greeting: "Hello" }));

            await translateDirectory({
                baseDirectory: dir,
                engine: Engine.ChatGPT,
                inputLanguageCode: "en",
                model: "gpt-4o",
                outputLanguageCode: "fr",
                promptMode,
                rateLimitMs: 0,
            } as any);

            const frFile1 = path.join(dir, "fr", "app.json");
            const frFile2 = path.join(dir, "fr", "nested", "app.json");

            const frJSON1 = JSON.parse(fs.readFileSync(frFile1, "utf-8"));
            const frJSON2 = JSON.parse(fs.readFileSync(frFile2, "utf-8"));

            expect(frJSON1).toEqual({ welcome: fr("Welcome") });
            expect(frJSON2).toEqual({ greeting: fr("Hello") });
        });
    },
);

describe.each(Object.values(PromptMode))(
    "translateDirectoryDiff (promptMode=%s)",
    (promptMode) => {
        it("preserves existing target keys for untouched source entries", async () => {
            // Regression test for the data-loss bug where directory diff
            // wiped untouched keys from pre-existing target files.
            const dir = mkCaseDir();
            const enBefore = path.join(dir, "en_before");
            const enAfter = path.join(dir, "en_after");
            const frDir = path.join(dir, "fr");

            fs.mkdirSync(enBefore, { recursive: true });
            fs.mkdirSync(enAfter, { recursive: true });
            fs.mkdirSync(frDir, { recursive: true });

            // keepA + keepB are unchanged; 'added' is new. Existing fr
            // values for keepA/keepB must survive the diff.
            fs.writeFileSync(
                path.join(enBefore, "app.json"),
                JSON.stringify({ keepA: "A", keepB: "B" }),
            );

            fs.writeFileSync(
                path.join(enAfter, "app.json"),
                JSON.stringify({ added: "New", keepA: "A", keepB: "B" }),
            );

            fs.writeFileSync(
                path.join(frDir, "app.json"),
                JSON.stringify({
                    keepA: "Pre-existing A",
                    keepB: "Pre-existing B",
                }),
            );

            await translateDirectoryDiff({
                baseDirectory: dir,
                engine: Engine.ChatGPT,
                inputFolderNameAfter: "en_after",
                inputFolderNameBefore: "en_before",
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
            } as any);

            const updated = JSON.parse(
                fs.readFileSync(path.join(frDir, "app.json"), "utf-8"),
            );

            expect(updated).toEqual({
                added: fr("New"),
                keepA: "Pre-existing A",
                keepB: "Pre-existing B",
            });
        });

        it("writes translations for changed keys and prunes removed keys", async () => {
            const dir = mkCaseDir();

            // ── layout ────────────────────────────────────────────
            // base/en_before/app.json  { hello: "Hello", unused: "Unused" }
            // base/en_after /app.json  { hello: "Hi", bye: "Bye"          }
            // base/fr       /app.json  { hello: "Bonjour", unused: "Obso" }
            const enBefore = path.join(dir, "en_before");
            const enAfter = path.join(dir, "en_after");
            const frDir = path.join(dir, "fr");

            fs.mkdirSync(enBefore, { recursive: true });
            fs.mkdirSync(enAfter, { recursive: true });
            fs.mkdirSync(frDir, { recursive: true });

            const beforeFile = path.join(enBefore, "app.json");
            const afterFile = path.join(enAfter, "app.json");
            const frFile = path.join(frDir, "app.json");

            fs.writeFileSync(
                beforeFile,
                JSON.stringify({ hello: "Hello", unused: "Unused" }),
            );

            fs.writeFileSync(
                afterFile,
                JSON.stringify({ bye: "Bye", hello: "Hi" }),
            );

            fs.writeFileSync(
                frFile,
                JSON.stringify({ hello: "Bonjour", unused: "Obso" }),
            );

            await translateDirectoryDiff({
                baseDirectory: dir,
                engine: Engine.ChatGPT,
                inputFolderNameAfter: "en_after",
                inputFolderNameBefore: "en_before",
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                verbose: true,
            } as any);

            const updated = JSON.parse(fs.readFileSync(frFile, "utf-8"));
            expect(updated).toEqual({ bye: fr("Bye"), hello: fr("Hi") }); // 'unused' pruned
        });

        it("handles nested directories and multiple files", async () => {
            const dir = mkCaseDir();

            // ── layout ────────────────────────────────────────────
            // base/en_before/app.json          { welcome: "Welcome" }
            // base/en_after /app.json          { greeting: "Hello"   }
            // base/en_after /nested/app.json   { farewell: "Goodbye" }
            // base/fr       /app.json          { welcome: "Bienvenue" }

            const enBefore = path.join(dir, "en_before");
            const enAfter = path.join(dir, "en_after");
            const frDir = path.join(dir, "fr");

            fs.mkdirSync(enBefore, { recursive: true });
            fs.mkdirSync(enAfter, { recursive: true });
            fs.mkdirSync(frDir, { recursive: true });
            fs.mkdirSync(path.join(enAfter, "nested"), { recursive: true });

            const beforeFile = path.join(enBefore, "app.json");
            const afterFile = path.join(enAfter, "app.json");
            const afterNestedFile = path.join(enAfter, "nested", "app.json");
            const frFile = path.join(frDir, "app.json");
            const frNestedFile = path.join(frDir, "nested", "app.json");

            fs.writeFileSync(
                beforeFile,
                JSON.stringify({ welcome: "Welcome" }),
            );
            fs.writeFileSync(afterFile, JSON.stringify({ greeting: "Hello" }));
            fs.writeFileSync(
                afterNestedFile,
                JSON.stringify({ farewell: "Goodbye" }),
            );

            fs.writeFileSync(frFile, JSON.stringify({ welcome: "Bienvenue" }));

            await translateDirectoryDiff({
                baseDirectory: dir,
                engine: Engine.ChatGPT,
                inputFolderNameAfter: "en_after",
                inputFolderNameBefore: "en_before",
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                verbose: true,
            } as any);

            const updated = JSON.parse(fs.readFileSync(frFile, "utf-8"));
            const updatedNested = JSON.parse(
                fs.readFileSync(frNestedFile, "utf-8"),
            );

            expect(updated).toEqual({ greeting: fr("Hello") });
            expect(updatedNested).toEqual({ farewell: fr("Goodbye") });
        });

        it("handles multiple languages in the directory", async () => {
            const dir = mkCaseDir();

            // ── layout ────────────────────────────────────────────
            // base/en_before/app.json  { hello: "Hello" }
            // base/en_after /app.json  { hello: "Hi"     }
            // base/fr       /app.json  { hello: "Bonjour" }
            // base/es       /app.json  { hello: "Hola"    }

            const enBefore = path.join(dir, "en_before");
            const enAfter = path.join(dir, "en_after");
            const frDir = path.join(dir, "fr");
            const esDir = path.join(dir, "es");

            fs.mkdirSync(enBefore, { recursive: true });
            fs.mkdirSync(enAfter, { recursive: true });
            fs.mkdirSync(frDir, { recursive: true });
            fs.mkdirSync(esDir, { recursive: true });

            const beforeFile = path.join(enBefore, "app.json");
            const afterFile = path.join(enAfter, "app.json");
            const frFile = path.join(frDir, "app.json");
            const esFile = path.join(esDir, "app.json");

            fs.writeFileSync(beforeFile, JSON.stringify({ hello: "Hello" }));
            fs.writeFileSync(afterFile, JSON.stringify({ hello: "Hi" }));
            fs.writeFileSync(frFile, JSON.stringify({ hello: "Bonjour" }));
            fs.writeFileSync(esFile, JSON.stringify({ hello: "Hola" }));

            await translateDirectoryDiff({
                baseDirectory: dir,
                engine: Engine.ChatGPT,
                inputFolderNameAfter: "en_after",
                inputFolderNameBefore: "en_before",
                inputLanguageCode: "en",
                model: "gpt-4o",
                promptMode,
                rateLimitMs: 0,
                verbose: true,
            } as any);

            const updatedFr = JSON.parse(fs.readFileSync(frFile, "utf-8"));
            const updatedEs = JSON.parse(fs.readFileSync(esFile, "utf-8"));

            expect(updatedFr).toEqual({ hello: fr("Hi") });
            expect(updatedEs).toEqual({ hello: es("Hi") });
        });
    },
);

describe("PO format end-to-end (mocked pipeline)", () => {
    it("translateFile writes a translated .po sibling", async () => {
        const dir = mkCaseDir();
        const inputPath = path.join(dir, "en.po");
        const outputPath = path.join(dir, "fr.po");

        fs.writeFileSync(
            inputPath,
            poFile("en", [
                ["Cat", ""],
                ["Dog", ""],
            ]),
        );

        await translateFile({
            engine: Engine.ChatGPT,
            forceLanguageName: "fr",
            inputFilePath: inputPath,
            inputLanguageCode: "en",
            model: "gpt-4o",
            outputFilePath: outputPath,
            promptMode: PromptMode.JSON,
            rateLimitMs: 0,
        } as any);

        const parsed = po.parse(fs.readFileSync(outputPath, "utf-8"));
        expect(parsed.translations[""].Cat.msgstr[0]).toBe(fr("Cat"));
        expect(parsed.translations[""].Dog.msgstr[0]).toBe(fr("Dog"));
    });

    it("translateFileDiff updates changed keys and preserves existing msgstr", async () => {
        const dir = mkCaseDir();
        const beforePath = path.join(dir, "before_en.po");
        const afterPath = path.join(dir, "after_en.po");
        const frPath = path.join(dir, "fr.po");

        fs.writeFileSync(beforePath, poFile("en", [["Cat", ""]]));
        fs.writeFileSync(
            afterPath,
            poFile("en", [
                ["Cat", ""],
                ["Dog", ""],
            ]),
        );
        fs.writeFileSync(frPath, poFile("fr", [["Cat", "Chat"]]));

        await translateFileDiff({
            engine: Engine.ChatGPT,
            inputAfterFileOrPath: afterPath,
            inputBeforeFileOrPath: beforePath,
            inputLanguageCode: "en",
            model: "gpt-4o",
            promptMode: PromptMode.JSON,
            rateLimitMs: 0,
        } as any);

        const parsed = po.parse(fs.readFileSync(frPath, "utf-8"));
        // 'Cat' was unchanged in the source, so its existing translation
        // survives; 'Dog' is new and gets translated.
        expect(parsed.translations[""].Cat.msgstr[0]).toBe("Chat");
        expect(parsed.translations[""].Dog.msgstr[0]).toBe(fr("Dog"));
    });

    it("translateDirectory replicates a .po file for the target language", async () => {
        const dir = mkCaseDir();
        const enDir = path.join(dir, "en");
        fs.mkdirSync(enDir, { recursive: true });

        fs.writeFileSync(
            path.join(enDir, "app.po"),
            poFile("en", [["Cat", ""]]),
        );

        await translateDirectory({
            baseDirectory: dir,
            engine: Engine.ChatGPT,
            inputLanguageCode: "en",
            model: "gpt-4o",
            outputLanguageCode: "fr",
            promptMode: PromptMode.JSON,
            rateLimitMs: 0,
        } as any);

        const parsed = po.parse(
            fs.readFileSync(path.join(dir, "fr", "app.po"), "utf-8"),
        );

        expect(parsed.translations[""].Cat.msgstr[0]).toBe(fr("Cat"));
    });

    it("translateDirectoryDiff preserves existing .po msgstr and adds new keys", async () => {
        const dir = mkCaseDir();
        const enBefore = path.join(dir, "en_before");
        const enAfter = path.join(dir, "en_after");
        const frDir = path.join(dir, "fr");

        fs.mkdirSync(enBefore, { recursive: true });
        fs.mkdirSync(enAfter, { recursive: true });
        fs.mkdirSync(frDir, { recursive: true });

        fs.writeFileSync(
            path.join(enBefore, "app.po"),
            poFile("en", [["Cat", ""]]),
        );

        fs.writeFileSync(
            path.join(enAfter, "app.po"),
            poFile("en", [
                ["Cat", ""],
                ["Dog", ""],
            ]),
        );

        fs.writeFileSync(
            path.join(frDir, "app.po"),
            poFile("fr", [["Cat", "Chat"]]),
        );

        await translateDirectoryDiff({
            baseDirectory: dir,
            engine: Engine.ChatGPT,
            inputFolderNameAfter: "en_after",
            inputFolderNameBefore: "en_before",
            inputLanguageCode: "en",
            model: "gpt-4o",
            promptMode: PromptMode.JSON,
            rateLimitMs: 0,
        } as any);

        const parsed = po.parse(
            fs.readFileSync(path.join(frDir, "app.po"), "utf-8"),
        );

        expect(parsed.translations[""].Cat.msgstr[0]).toBe("Chat");
        expect(parsed.translations[""].Dog.msgstr[0]).toBe(fr("Dog"));
    });
});

describe("RateLimiter", () => {
    const mockedDelay = utils.delay as MockedFunction<typeof utils.delay>;

    const delayBetweenCallsMs = 500;

    afterEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
    });

    it("returns immediately when no API call has been made", async () => {
        const rl = new RateLimiter(delayBetweenCallsMs, true);

        // Date.now() is irrelevant here, but stub anyway for determinism.
        vi.spyOn(Date, "now").mockReturnValue(1_000);

        await rl.wait();

        expect(mockedDelay).not.toHaveBeenCalled();
    });

    it("returns immediately when enough time has already passed since the last call", async () => {
        const now = 10_000;
        vi.spyOn(Date, "now").mockReturnValue(now);

        const rl = new RateLimiter(delayBetweenCallsMs, true);
        rl.lastAPICall = now - delayBetweenCallsMs - 50; // already past the window

        await rl.wait();

        expect(mockedDelay).not.toHaveBeenCalled();
    });

    it("waits the correct time when called too soon and verboseLogging = true", async () => {
        const now = 20_000;
        const timeRemaining = 125; // ms still to wait

        // Stub Date.now() for this test
        vi.spyOn(Date, "now").mockReturnValue(now);

        const rl = new RateLimiter(delayBetweenCallsMs, true);
        rl.lastAPICall = now - (delayBetweenCallsMs - timeRemaining);

        await rl.wait();

        expect(mockedDelay).toHaveBeenCalledTimes(1);
        expect(mockedDelay).toHaveBeenCalledWith(timeRemaining);
    });

    it("does not log when verboseLogging = false", async () => {
        const now = 30_000;
        const timeRemaining = 200;

        vi.spyOn(Date, "now").mockReturnValue(now);

        const rl = new RateLimiter(delayBetweenCallsMs, false);
        rl.lastAPICall = now - (delayBetweenCallsMs - timeRemaining);

        await rl.wait();

        expect(mockedDelay).toHaveBeenCalledWith(timeRemaining);
    });

    it("acquire() spaces concurrent callers by delayBetweenCallsMs", async () => {
        const start = 100_000;
        vi.spyOn(Date, "now").mockReturnValue(start);

        const rl = new RateLimiter(delayBetweenCallsMs, false);
        const callers = 5;

        // Kick off N acquires in the same synchronous turn.
        await Promise.all(Array.from({ length: callers }, () => rl.acquire()));

        // Caller 0 fires immediately; callers 1..N-1 each wait delayBetweenCallsMs
        // more than the previous one.
        expect(mockedDelay).toHaveBeenCalledTimes(callers - 1);
        for (let i = 1; i < callers; i++) {
            expect(mockedDelay).toHaveBeenNthCalledWith(
                i,
                delayBetweenCallsMs * i,
            );
        }
    });

    it("penalize() pushes every subsequent acquire forward", async () => {
        const start = 200_000;
        vi.spyOn(Date, "now").mockReturnValue(start);

        const rl = new RateLimiter(delayBetweenCallsMs, false);
        const penalty = 3_000;

        rl.penalize(penalty);
        await rl.acquire();

        expect(mockedDelay).toHaveBeenCalledTimes(1);
        expect(mockedDelay).toHaveBeenCalledWith(penalty);
    });

    it("penalize() is a no-op if the proposed slot is already further out", async () => {
        const start = 300_000;
        vi.spyOn(Date, "now").mockReturnValue(start);

        const rl = new RateLimiter(delayBetweenCallsMs, false);

        // Reserve a slot far in the future.
        await Promise.all([rl.acquire(), rl.acquire(), rl.acquire()]);
        mockedDelay.mockClear();

        // A small penalty should not override the larger existing reservation.
        rl.penalize(10);
        await rl.acquire();

        // Next caller should still wait the full 3 * delayBetweenCallsMs gap.
        expect(mockedDelay).toHaveBeenCalledWith(delayBetweenCallsMs * 3);
    });

    it("no TPM cap means acquire() returns immediately regardless of tokens", async () => {
        const start = 400_000;
        vi.spyOn(Date, "now").mockReturnValue(start);

        const rl = new RateLimiter(0, false); // no RPM cap, no TPM cap
        await rl.acquire(1_000_000);
        expect(mockedDelay).not.toHaveBeenCalled();
    });

    it("acquire(tokens) tracks usage and sleeps when TPM cap is reached", async () => {
        const start = 500_000;
        let clock = start;
        vi.spyOn(Date, "now").mockImplementation(() => clock);

        const rl = new RateLimiter(0, false, 100);

        // Consume 80 tokens; still under cap.
        await rl.acquire(80);
        expect(mockedDelay).not.toHaveBeenCalled();

        // Next call wants 50 more tokens; 80 + 50 > 100, so it must wait
        // for the first entry to fall out of the 60s window.
        mockedDelay.mockImplementationOnce(async (ms: number) => {
            // Simulate time passing while the limiter awaits.
            clock += ms;
            return Promise.resolve();
        });

        await rl.acquire(50);
        expect(mockedDelay).toHaveBeenCalledTimes(1);
    });

    it("TPM window prunes entries older than 60 seconds", async () => {
        let clock = 600_000;
        vi.spyOn(Date, "now").mockImplementation(() => clock);

        const rl = new RateLimiter(0, false, 100);
        await rl.acquire(80);

        // Advance the clock past the 60s window.
        clock += 61_000;

        // Now the 80-token entry is stale, so an 80-token call should
        // fit immediately without sleeping.
        mockedDelay.mockClear();
        await rl.acquire(80);
        expect(mockedDelay).not.toHaveBeenCalled();
    });

    it("a single call larger than the TPM cap fires anyway (no deadlock)", async () => {
        vi.spyOn(Date, "now").mockReturnValue(700_000);
        const rl = new RateLimiter(0, false, 100);

        // 500 tokens > 100 TPM; we can't satisfy this, but neither
        // should we hang. Fire it and let the provider 429 if it
        // actually cares.
        await rl.acquire(500);
        expect(mockedDelay).not.toHaveBeenCalled();
    });
});
