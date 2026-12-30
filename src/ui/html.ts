import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_RESOURCE_BYTES } from "endogent/contracts";

function resolveCandidateHtmlPaths(): string[] {
  const override = process.env.MARSHAI_UI_HTML_PATH?.trim();
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates: string[] = [];
  if (override) {
    candidates.push(path.resolve(override));
  }
  // Compiled runtime: dist/ui/html.js -> dist/ui/dashboard.html
  candidates.push(path.join(selfDir, "dashboard.html"));
  // Bundled single-file runtime (e.g. .mcpb server/dist/index.js -> server/dist/ui/dashboard.html)
  candidates.push(path.join(selfDir, "ui", "dashboard.html"));
  // Dev runtime via tsx: src/ui/html.ts -> dist/ui/dashboard.html
  candidates.push(path.resolve(selfDir, "..", "..", "dist", "ui", "dashboard.html"));
  return candidates;
}

/** Loads the self-contained single-file dashboard HTML bundle. */
export function loadDashboardHtml(): string {
  const candidates = resolveCandidateHtmlPaths();
  for (const candidate of candidates) {
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    if (stat.size === 0 || stat.size > MAX_RESOURCE_BYTES) {
      throw new Error(
        `Dashboard HTML at "${candidate}" has invalid size (${stat.size} bytes; expected 1..${MAX_RESOURCE_BYTES}).`
      );
    }
    return fs.readFileSync(candidate, "utf8");
  }
  throw new Error(
    `Dashboard UI bundle not found. Looked in: ${candidates.join(", ")}. Run "pnpm build" first.`
  );
}
