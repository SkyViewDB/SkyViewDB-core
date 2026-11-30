import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Integration tests start an embedded PostgreSQL, which takes a couple of seconds.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
