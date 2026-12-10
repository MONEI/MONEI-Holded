import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    environment: "node",
    include: ["service/test/**/*.test.ts", "e2e/test/**/*.test.ts"],
    // Integration files share one disk-backed DynamoDB Local; while the purge test writes 1,200
    // items, a route test that needs about 10 table calls can pass 5 s.
    testTimeout: 20_000,
  },
});
