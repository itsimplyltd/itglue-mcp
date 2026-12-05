import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Second single-file bundle (the shared write change card). vite-plugin-singlefile
// supports one entry per build, so this is a separate config:
// ui/change-card.html -> ui/dist-change/change-card.html, embedded by
// scripts/embed-ui.mjs as src/generated/change-card-html.ts.
export default defineConfig({
  root: "ui",
  plugins: [viteSingleFile()],
  build: {
    outDir: "dist-change",
    emptyOutDir: true,
    target: "esnext",
    assetsInlineLimit: 100000000,
    rollupOptions: { input: "ui/change-card.html" },
  },
});
