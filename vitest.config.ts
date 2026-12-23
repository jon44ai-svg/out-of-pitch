import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    fileParallelism: false, // timing tests need an uncontended machine
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/ui/**", "src/main.ts", "src/engines/ort.ts"],
      reporter: ["text", "json-summary"],
    },
  },
});
