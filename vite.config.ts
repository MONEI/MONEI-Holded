import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    environment: "node",
    include: ["service/test/**/*.test.ts"],
  },
});
