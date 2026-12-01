// Correctness coverage for check mode. Stubs ChatFactory so we can
// control what the "verifier" returns for each item and assert the
// report structure.

import type { Mock } from "vitest";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatParams, Model } from "../types";
import type { ZodType, ZodTypeDef } from "zod";
import type Engine from "../enums/engine";
import type RateLimiter from "../rate_limiter";

// Per-test knobs the stub reads. Map from the translated value to
// whatever verify-output shape we want the model to "return".
type Verdict = { valid: boolean; fixedTranslation?: string; issue?: string };
let verdicts: Map<string, Verdict> = new Map();

function makeFakeChat(): {
    startChat: Mock;
    sendMessage: Mock;
    resetChatHistory: Mock;
    rollbackLastMessage: Mock;
    signalInvalid: Mock;
} {
    const sendMessage = vi.fn(
        async (
            message: string,
            format?: ZodType<any, ZodTypeDef, any>,
        ): Promise<string> => {
            if (!format) return "ACK";

            // Parse the verify-prompt's backticked JSON block.
            const block = message.match(/```json\n([\s\S]*?)\n```/);
            if (!block) return "";
            type Item = { id: number; original: string; translated: string };
            const items = JSON.parse(block[1]) as Item[];

            const results = items.map((it) => {
                const verdict = verdicts.get(it.translated) ?? { valid: true };
                return {
                    fixedTranslation: verdict.fixedTranslation ?? "",
                    id: it.id,
                    issue: verdict.issue ?? "",
                    valid: verdict.valid,
                };
            });

            return JSON.stringify({ items: results });
        },
    );

    return {
        resetChatHistory: vi.fn(),
        rollbackLastMessage: vi.fn(),
        sendMessage,
        signalInvalid: vi.fn(),
        startChat: vi.fn(),
    };
}

vi.mock("../chats/chat_factory", () => ({
    __esModule: true,
    default: {
        newChat: vi.fn(
            (
                _engine: Engine,
                _model: Model,
                _rateLimiter: RateLimiter,
                _apiKey?: string,
                _host?: string,
                _chatParams?: ChatParams,
            ) => makeFakeChat(),
        ),
    },
}));

vi.mock("../utils", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../utils")>();
    return {
        ...actual,
        delay: vi.fn(() => Promise.resolve()),
        printExecutionTime: vi.fn(),
        printInfo: vi.fn(),
        printProgress: vi.fn(),
        printWarn: vi.fn(),
    };
});

// eslint-disable-next-line import/first
import Engine_ from "../enums/engine";
// eslint-disable-next-line import/first
import PromptMode from "../enums/prompt_mode";
// eslint-disable-next-line import/first
import { check } from "../check";
// eslint-disable-next-line import/first
import POAdapter from "../formats/po_adapter";

process.env.OPENAI_API_KEY = "test";

// ASCII Record Separator — must match KEY_DELIMITER in po_adapter.ts.
const SEP = "\x1e";

const baseCheckOptions = {
    apiKey: "test",
    batchMaxTokens: 4096,
    batchSize: 4,
    chatParams: {},
    concurrency: 1,
    continueOnError: true,
    engine: Engine_.ChatGPT,
    inputLanguageCode: "en",
    model: "gpt-4.1",
    outputLanguageCode: "fr",
    promptMode: PromptMode.JSON,
    rateLimitMs: 0,
    templatedStringPrefix: "{{",
    templatedStringSuffix: "}}",
    verbose: false,
};

beforeEach(() => {
    verdicts = new Map();
});

describe("check mode", () => {
    it("returns an empty report when every translation passes verification", async () => {
        // Default verdict is { valid: true } for every translated value.
        const report = await check({
            ...baseCheckOptions,
            inputJSON: { greeting: "Hello", thanks: "Thanks" },
            targetJSON: { greeting: "Bonjour", thanks: "Merci" },
        } as any);

        expect(report.issues).toEqual([]);
        expect(report.totalKeys).toBe(2);
        expect(report.languageCode).toBe("fr");
    });

    it("surfaces keys the verifier flags as invalid", async () => {
        verdicts.set("Bad", {
            fixedTranslation: "Bien",
            issue: "This is a completely wrong translation",
            valid: false,
        });

        const report = await check({
            ...baseCheckOptions,
            inputJSON: { bad: "Bad_source", good: "Good" },
            targetJSON: { bad: "Bad", good: "Bien" },
        } as any);

        expect(report.issues).toHaveLength(1);
        expect(report.issues[0]).toMatchObject({
            issue: "This is a completely wrong translation",
            key: "bad",
            original: "Bad_source",
            suggestion: "Bien",
            translated: "Bad",
        });
    });

    it("does NOT rewrite or accept fixes — flagged items stay in the report", async () => {
        // Previously checkJSON routed through generateVerificationJSON
        // which "fixed" the item and returned failure="". Under the
        // corrected path the caller sees the issue regardless of what
        // fixedTranslation was.
        verdicts.set("Wrong", {
            fixedTranslation: "Fixed",
            issue: "wrong",
            valid: false,
        });

        const report = await check({
            ...baseCheckOptions,
            inputJSON: { only: "Only_source" },
            targetJSON: { only: "Wrong" },
        } as any);

        expect(report.issues).toHaveLength(1);
        expect(report.issues[0].translated).toBe("Wrong");
        expect(report.issues[0].suggestion).toBe("Fixed");
    });

    it("skips keys missing from the target file", async () => {
        verdicts.set("Bad", { issue: "no good", valid: false });

        const report = await check({
            ...baseCheckOptions,
            inputJSON: { a: "A", b: "B", c: "C" },
            targetJSON: { a: "Bad" /* b and c missing */ },
        } as any);

        expect(report.totalKeys).toBe(1);
        expect(report.issues).toHaveLength(1);
        expect(report.issues[0].key).toBe("a");
    });

    it("handles a mix of valid and invalid items in one batch", async () => {
        verdicts.set("Wrong1", { issue: "no", valid: false });
        verdicts.set("Wrong2", { issue: "also no", valid: false });
        // Good1, Good2 default to valid: true.

        const report = await check({
            ...baseCheckOptions,
            inputJSON: { k1: "K1", k2: "K2", k3: "K3", k4: "K4" },
            targetJSON: {
                k1: "Good1",
                k2: "Wrong1",
                k3: "Good2",
                k4: "Wrong2",
            },
        } as any);

        expect(report.issues.map((i) => i.key).sort()).toEqual(["k2", "k4"]);
    });
});

// cli_check routes PO files through the adapter: the source is read via
// `read` (keyed by msgid) and each target via `readTranslated` (keyed by
// the same msgid, valued by msgstr). These tests feed check() the exact
// flat maps that wiring produces, exercising the key-alignment contract.
describe("check mode with PO adapter input", () => {
    const sourcePO = [
        "msgid \"\"",
        "msgstr \"\"",
        "\"Content-Type: text/plain; charset=UTF-8\\n\"",
        "\"Language: en\\n\"",
        "",
        "msgid \"Hello\"",
        "msgstr \"\"",
        "",
        "msgctxt \"menu\"",
        "msgid \"Save\"",
        "msgstr \"\"",
        "",
    ].join("\n");

    const targetPO = (saveTranslation: string): string =>
        [
            "msgid \"\"",
            "msgstr \"\"",
            "\"Content-Type: text/plain; charset=UTF-8\\n\"",
            "\"Language: fr\\n\"",
            "",
            "msgid \"Hello\"",
            "msgstr \"Bonjour\"",
            "",
            "msgctxt \"menu\"",
            "msgid \"Save\"",
            `msgstr "${saveTranslation}"`,
            "",
        ].join("\n");

    it("aligns source msgid with target msgstr across the report", async () => {
        const sourceFlat = POAdapter.read(sourcePO).flat;
        const targetFlat = POAdapter.readTranslated!(targetPO("Sauvegarder"))
            .flat;

        const report = await check({
            ...baseCheckOptions,
            inputJSON: sourceFlat,
            targetJSON: targetFlat,
        } as any);

        // Both entries are present and keyed by the adapter's msgid keys.
        expect(report.totalKeys).toBe(2);
        expect(report.issues).toEqual([]);
    });

    it("flags a bad msgstr against its source msgid", async () => {
        // The verifier rejects the (deliberately wrong) Save translation.
        verdicts.set("Sauvegarder_wrong", {
            fixedTranslation: "Enregistrer",
            issue: "wrong word for the menu action",
            valid: false,
        });

        const sourceFlat = POAdapter.read(sourcePO).flat;
        const targetFlat = POAdapter.readTranslated!(
            targetPO("Sauvegarder_wrong"),
        ).flat;

        const report = await check({
            ...baseCheckOptions,
            inputJSON: sourceFlat,
            targetJSON: targetFlat,
        } as any);

        expect(report.issues).toHaveLength(1);
        expect(report.issues[0]).toMatchObject({
            key: `menu${SEP}Save`,
            original: "Save",
            suggestion: "Enregistrer",
            translated: "Sauvegarder_wrong",
        });
    });
});
