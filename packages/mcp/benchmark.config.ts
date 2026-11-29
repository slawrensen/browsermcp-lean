import { defineConfig } from "tsup";

export default defineConfig({
  entry: { cli: "src/benchmark/cli.ts" },
  outDir: "dist/benchmark",
  format: ["esm"],
  target: "node24",
  clean: true,
});
