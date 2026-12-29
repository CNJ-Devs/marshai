import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface McpIcon {
  src: string;
  mimeType: string;
  sizes: string[];
  theme: "light" | "dark";
}

const MAX_ICON_BYTES = 64 * 1024;

const FALLBACK_ICON_DARK_SVG = `<svg viewBox="0 0 64 64" width="64" height="64" fill="none" xmlns="http://www.w3.org/2000/svg">
  <path d="M32 5L55 18.2V45.8L32 59L9 45.8V18.2L32 5Z" fill="#161B22" stroke="#30363D" stroke-width="2.2"/>
  <path d="M25.5 32H30C34 32 35 23 39.5 23H45" stroke="#F0F6FC" stroke-width="3.2" stroke-linecap="round"/>
  <path d="M29 32C34 32 35 41 39.5 41H45" stroke="#6E7681" stroke-width="2.6" stroke-linecap="round" stroke-dasharray="2 4.5"/>
  <path d="M20.5 23.5L22.5 29.5L28.5 32L22.5 34.5L20.5 40.5L18.5 34.5L12.5 32L18.5 29.5L20.5 23.5Z" fill="#818CF8"/>
  <circle cx="45.5" cy="23" r="3.6" fill="#818CF8"/>
  <circle cx="45.5" cy="41" r="3.1" stroke="#6E7681" stroke-width="2.2" fill="#161B22"/>
</svg>
`;

const FALLBACK_ICON_LIGHT_SVG = `<svg viewBox="0 0 64 64" width="64" height="64" fill="none" xmlns="http://www.w3.org/2000/svg">
  <path d="M32 5L55 18.2V45.8L32 59L9 45.8V18.2L32 5Z" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="2.2"/>
  <path d="M25.5 32H30C34 32 35 23 39.5 23H45" stroke="#0F172A" stroke-width="3.2" stroke-linecap="round"/>
  <path d="M29 32C34 32 35 41 39.5 41H45" stroke="#94A3B8" stroke-width="2.6" stroke-linecap="round" stroke-dasharray="2 4.5"/>
  <path d="M20.5 23.5L22.5 29.5L28.5 32L22.5 34.5L20.5 40.5L18.5 34.5L12.5 32L18.5 29.5L20.5 23.5Z" fill="#4338CA"/>
  <circle cx="45.5" cy="23" r="3.6" fill="#4338CA"/>
  <circle cx="45.5" cy="41" r="3.1" stroke="#94A3B8" stroke-width="2.2" fill="#F8FAFC"/>
</svg>
`;

function defaultAssetDirs(): string[] {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(selfDir) === "ui") {
    // Compiled (dist/ui/icons.js) or dev (src/ui/icons.ts) -> <pkgRoot>/assets
    return [path.resolve(selfDir, "..", "..", "assets")];
  }
  // Single-file bundle (e.g., <root>/dist/index.js) -> <root>/assets
  return [path.resolve(selfDir, "..", "assets")];
}

function readSvgAsset(filename: string, fallbackSvg: string, assetDirs: readonly string[]): string {
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  for (const dir of assetDirs) {
    let fd: number | undefined;
    try {
      const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        continue;
      }
      const candidate = path.join(dir, filename);
      const leafStat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!leafStat || leafStat.isSymbolicLink() || !leafStat.isFile()) {
        continue;
      }
      fd = fs.openSync(candidate, openFlags);
      const fdStat = fs.fstatSync(fd);
      if (
        !fdStat.isFile() ||
        fdStat.dev !== leafStat.dev ||
        fdStat.ino !== leafStat.ino ||
        fdStat.size <= 0 ||
        fdStat.size > MAX_ICON_BYTES
      ) {
        continue;
      }
      const buf = Buffer.allocUnsafe(fdStat.size);
      const bytesRead = fs.readSync(fd, buf, 0, fdStat.size, 0);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      if (text.trimStart().startsWith("<svg")) {
        return text;
      }
    } catch {
      // Optional disk asset errors (ENOTDIR/EACCES/ELOOP/etc.) must never block MCP startup.
      continue;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }
  }
  return fallbackSvg;
}

function toSvgDataUri(svgText: string): string {
  return `data:image/svg+xml;base64,${Buffer.from(svgText, "utf8").toString("base64")}`;
}

/** Builds MarshAI's standard MCP dark/light SVG data-URI icon list from package assets (with embedded fallback). */
export function buildMarshaiMcpIcons(assetDirs: readonly string[] = defaultAssetDirs()): McpIcon[] {
  const darkSvg = readSvgAsset("icon-dark.svg", FALLBACK_ICON_DARK_SVG, assetDirs);
  const lightSvg = readSvgAsset("icon-light.svg", FALLBACK_ICON_LIGHT_SVG, assetDirs);
  return [
    {
      src: toSvgDataUri(darkSvg),
      mimeType: "image/svg+xml",
      sizes: ["any"],
      theme: "dark",
    },
    {
      src: toSvgDataUri(lightSvg),
      mimeType: "image/svg+xml",
      sizes: ["any"],
      theme: "light",
    },
  ];
}

let cachedIcons: readonly McpIcon[] | undefined;

/** Returns cached MarshAI MCP `icons` (dark primary + light variant) as defensive copies. */
export function getMarshaiMcpIcons(): McpIcon[] {
  if (!cachedIcons) {
    cachedIcons = buildMarshaiMcpIcons();
  }
  return cachedIcons.map((icon) => ({
    ...icon,
    sizes: [...icon.sizes],
  }));
}
