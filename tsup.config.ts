import { build, defineConfig } from "tsup";
import { createRequire } from "node:module";
import { cp } from "node:fs/promises";

export default defineConfig({
  entry: { cli: "src/cli.ts" },
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  esbuildPlugins: [
    {
      name: "excel-runtime",
      setup(builder) {
        builder.onResolve({ filter: /^exceljs$/ }, () => ({
          path: "./excel-runtime.cjs",
          external: true,
        }));
      },
    },
  ],
  onSuccess: async () => {
    // Ship Excel and its transitive dependencies together, loaded only for workbook operations.
    await build({
      config: false,
      entry: { "excel-runtime": createRequire(import.meta.url).resolve("exceljs") },
      format: ["cjs"],
      platform: "node",
      target: "node22",
      noExternal: [/.*/],
    });
    await cp("src/workflows/assets", "dist/assets", { recursive: true });
  },
  sourcemap: true,
  dts: false,
  splitting: false,
  banner: { js: "#!/usr/bin/env node" },
});
