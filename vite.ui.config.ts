import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(ROOT, "dist", "ui");

function renameOutputToDashboardHtml(): Plugin {
  return {
    name: "marshai-rename-dashboard-html",
    closeBundle() {
      const from = path.join(OUT_DIR, "index.html");
      const to = path.join(OUT_DIR, "dashboard.html");
      if (fs.existsSync(from)) {
        fs.renameSync(from, to);
      }
    },
  };
}

export default defineConfig({
  root: path.join(ROOT, "ui"),
  plugins: [react(), viteSingleFile(), renameOutputToDashboardHtml()],
  build: {
    outDir: OUT_DIR,
    emptyOutDir: false,
    target: "es2022",
    assetsInlineLimit: 100_000_000,
    rollupOptions: {
      input: path.join(ROOT, "ui", "index.html"),
    },
  },
});
