import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom", // fake browser page
    include: ["tests/ui/**/*.test.ts"],
    setupFiles: ["tests/ui/setup.ts"],
    restoreMocks: true,
  },
});
