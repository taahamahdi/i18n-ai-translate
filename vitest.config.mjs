import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        environment: "node",
        globals: true,
        coverage: {
            enabled: true,
            provider: "istanbul",
            reportsDirectory: "coverage",
            reporter: ["clover", "json", "lcov", "text"],
        },
        include: [
            "src/test/**/__tests__/**/*.?([mc])[jt]s?(x)",
            "src/test/**/?(*.)+(spec|test).?([mc])[jt]s?(x)",
        ],
        setupFiles: ["src/test/jest.setup.ts"],
    },
});
