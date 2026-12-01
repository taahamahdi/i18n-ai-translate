import { vi } from "vitest";
import type * as utils from "../utils";

process.env.OPENAI_API_KEY = "test";

vi.mock("openai", () => ({
    default: function OpenAIMock() {},
}));
vi.mock("../chats/chat_factory", () => ({
    __esModule: true,
    default: { newChat: vi.fn(() => ({ startChat: vi.fn() })) },
}));

vi.mock("../utils", async (importOriginal) => {
    // Pull in the real module once so we can reuse its exports.
    const actualUtils = await importOriginal<typeof utils>();

    return {
        ...actualUtils,
        delay: vi.fn(() => Promise.resolve()),
        printExecutionTime: vi.fn(),
        printInfo: vi.fn(),
    };
});
