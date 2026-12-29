import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { build as viteBuild } from "vite";

export interface McpbManifest {
  manifest_version: "0.3";
  name: string;
  display_name: string;
  version: string;
  description: string;
  author: {
    name: string;
    url: string;
  };
  homepage: string;
  repository: {
    type: "git";
    url: string;
  };
  license: string;
  icon: string;
  server: {
    type: "node";
    entry_point: string;
    mcp_config: {
      command: string;
      args: string[];
      env: Record<string, string>;
    };
  };
  tools: Array<{ name: string; description: string }>;
  compatibility: {
    platforms: Array<"darwin" | "win32" | "linux">;
    runtimes: {
      node: string;
    };
  };
}

export interface BuildMcpbResult {
  manifestPath: string;
  archivePath: string;
  fileCount: number;
  bytes: number;
  manifest: McpbManifest;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  data: Buffer;
  mode: number;
}

function validateZipEntryName(raw: string): string {
  if (!raw || raw.includes("\0")) {
    throw new Error(`Unsafe ZIP entry path: "${raw}"`);
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`Absolute or drive-prefixed ZIP entry path disallowed: "${raw}"`);
  }
  const normalized = raw.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Unsafe ZIP entry path segment in "${raw}"`);
    }
  }
  return normalized;
}

/**
 * Pure-Node standard ZIP archive builder (UTF-8 filenames, deflate compression, CRC32).
 * Enforces strict Zip Slip & duplicate-entry guards and avoids external `zip` binaries.
 */
export function createZipBuffer(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  const seenNames = new Set<string>();
  let offset = 0;

  // Deterministic DOS timestamp (2026-01-01 00:00:00) for reproducible builds.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of entries) {
    const normalizedName = validateZipEntryName(entry.name);
    if (seenNames.has(normalizedName)) {
      throw new Error(`Duplicate ZIP entry path: "${normalizedName}"`);
    }
    seenNames.add(normalizedName);

    const nameBuf = Buffer.from(normalizedName, "utf8");
    const checksum = crc32(entry.data);
    const deflated = zlib.deflateRawSync(entry.data, { level: 6 });
    const useDeflate = deflated.length < entry.data.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? deflated : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(((0o100000 | (entry.mode & 0o777)) << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function assertContainedNoSymlinks(canonicalRoot: string, relPath: string): string {
  const segments = relPath.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Error(`Empty relative asset path disallowed`);
  }
  let cursor = canonicalRoot;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === "." || seg === ".." || seg.includes("\0")) {
      throw new Error(`Disallowed path segment "${seg}" in "${relPath}"`);
    }
    cursor = path.join(cursor, seg);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      throw new Error(`Required MCPB asset missing: ${relPath}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink disallowed in MCPB bundle: ${path.relative(canonicalRoot, cursor)}`);
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new Error(`Expected directory at ${path.relative(canonicalRoot, cursor)}`);
    }
    const canonicalCursor = fs.realpathSync.native(cursor);
    const rel = path.relative(canonicalRoot, canonicalCursor);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`Path escapes repository root: ${relPath}`);
    }
  }
  return fs.realpathSync.native(cursor);
}

export function collectFilesSafe(
  rootDir: string,
  relBase: string,
  archivePrefix: string,
  options?: { excludeTopLevel?: Set<string> }
): ZipEntry[] {
  const canonicalRoot = fs.realpathSync.native(rootDir);
  const absBase = assertContainedNoSymlinks(canonicalRoot, relBase);
  const baseStat = fs.lstatSync(absBase);

  const entries: ZipEntry[] = [];
  if (baseStat.isFile()) {
    entries.push({
      name: archivePrefix,
      data: fs.readFileSync(absBase),
      mode: baseStat.mode & 0o777,
    });
    return entries;
  }
  if (!baseStat.isDirectory()) {
    throw new Error(`Unsupported file type in MCPB bundle: ${relBase}`);
  }

  const walk = (dirAbs: string, relDir: string, depth: number) => {
    const items = fs
      .readdirSync(dirAbs, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (depth === 0 && options?.excludeTopLevel?.has(item.name)) {
        continue;
      }
      const childAbs = path.join(dirAbs, item.name);
      const childRel = relDir ? `${relDir}/${item.name}` : item.name;
      if (item.isSymbolicLink()) {
        throw new Error(`Symlink disallowed in MCPB bundle: ${relBase}/${childRel}`);
      }
      if (item.isDirectory()) {
        walk(childAbs, childRel, depth + 1);
      } else if (item.isFile()) {
        const canonicalChild = fs.realpathSync.native(childAbs);
        const relFromRoot = path.relative(canonicalRoot, canonicalChild);
        if (
          relFromRoot === ".." ||
          relFromRoot.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relFromRoot)
        ) {
          throw new Error(`Path escapes repository root: ${relBase}/${childRel}`);
        }
        const stat = fs.lstatSync(childAbs);
        entries.push({
          name: `${archivePrefix}/${childRel}`,
          data: fs.readFileSync(childAbs),
          mode: stat.mode & 0o777,
        });
      }
    }
  };

  walk(absBase, "", 0);
  return entries;
}

export function buildMcpbManifest(pkg: {
  name: string;
  version: string;
  description: string;
  license?: string;
  homepage?: string;
}): McpbManifest {
  return {
    manifest_version: "0.3",
    name: pkg.name,
    display_name: "MarshAI",
    version: pkg.version,
    description: pkg.description,
    author: {
      name: "CNJ-Devs",
      url: "https://github.com/CNJ-Devs",
    },
    homepage: pkg.homepage ?? "https://github.com/CNJ-Devs/marshai#readme",
    repository: {
      type: "git",
      url: "https://github.com/CNJ-Devs/marshai",
    },
    license: pkg.license ?? "MIT",
    icon: "icon.svg",
    server: {
      type: "node",
      entry_point: "server/dist/index.js",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/dist/index.js"],
        env: {
          MARSHAI_HOST: "claude",
        },
      },
    },
    tools: [
      { name: "marshai_list", description: "List executors, routing policy, strategy, and health checks." },
      { name: "marshai_run", description: "Dispatch a coding or analysis task to a local CLI executor." },
      { name: "marshai_resume", description: "Resume an existing executor session with follow-up instructions." },
      { name: "marshai_review", description: "Run an independent non-interactive code review." },
      { name: "marshai_status", description: "Inspect status, structured result, or recent tasks." },
      { name: "marshai_cancel", description: "Terminate a running background MarshAI task." },
      { name: "marshai_mission", description: "Manage persistent multi-agent missions and Legion workers." },
      { name: "marshai_wargame", description: "Run, compare, revise and promote isolated candidate solutions." },
      { name: "marshai_board", description: "Read, post, or wait on a Legion shared message board." },
      { name: "marshai_dashboard", description: "Open the live MarshAI visual dashboard." },
    ],
    compatibility: {
      platforms: ["darwin", "win32", "linux"],
      runtimes: {
        node: ">=20.0.0",
      },
    },
  };
}

/**
 * Bundles `dist/index.js` + runtime dependencies (`@modelcontextprotocol/sdk`, `zod`) into a
 * self-contained Node ESM entrypoint so Claude Desktop can run `.mcpb` without `node_modules/`.
 */
async function bundleStandaloneServerEntry(repoRoot: string): Promise<Buffer> {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "marshai-mcpb-bundle-"));
  const nodeBuiltins = new Set([
    ...builtinModules,
    ...builtinModules.map((m) => (m.startsWith("node:") ? m : `node:${m}`)),
  ]);
  try {
    await viteBuild({
      root: repoRoot,
      configFile: false,
      logLevel: "silent",
      ssr: {
        noExternal: true,
        target: "node",
      },
      build: {
        ssr: path.join(repoRoot, "dist", "index.js"),
        target: "node20",
        outDir: tmpOut,
        emptyOutDir: true,
        minify: false,
        rollupOptions: {
          external: (id) => nodeBuiltins.has(id),
          output: {
            format: "es",
            entryFileNames: "index.js",
            inlineDynamicImports: true,
          },
        },
      },
    });
    const bundledPath = path.join(tmpOut, "index.js");
    const raw = fs.readFileSync(bundledPath, "utf8");
    const withoutShebang = raw.startsWith("#!") ? raw.slice(raw.indexOf("\n") + 1) : raw;
    const withHeader = `#!/usr/bin/env node\n${withoutShebang}`;
    return Buffer.from(withHeader, "utf8");
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
}

/**
 * Builds a self-contained Anthropic Desktop Extension (`.mcpb`) archive and `manifest.json`
 * with runtime dependencies bundled into `server/dist/index.js` (boots without `node_modules/`).
 */
export async function buildMcpbBundle(
  repoRoot: string,
  options?: { outDir?: string }
): Promise<BuildMcpbResult> {
  const canonicalRoot = fs.realpathSync.native(repoRoot);
  const pkgPath = assertContainedNoSymlinks(canonicalRoot, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    name: string;
    version: string;
    description: string;
    license?: string;
    homepage?: string;
    type?: string;
  };

  assertContainedNoSymlinks(canonicalRoot, "dist/index.js");

  const manifest = buildMcpbManifest(pkg);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const minimalServerPkg = `${JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      type: pkg.type ?? "module",
    },
    null,
    2
  )}\n`;

  const bundledEntry = await bundleStandaloneServerEntry(canonicalRoot);

  const entries: ZipEntry[] = [
    { name: "manifest.json", data: Buffer.from(manifestText, "utf8"), mode: 0o644 },
    ...collectFilesSafe(canonicalRoot, "assets/icon-dark.svg", "icon.svg"),
    { name: "server/package.json", data: Buffer.from(minimalServerPkg, "utf8"), mode: 0o644 },
    { name: "server/dist/index.js", data: bundledEntry, mode: 0o755 },
    ...collectFilesSafe(canonicalRoot, "dist/ui/dashboard.html", "server/dist/ui/dashboard.html"),
    ...collectFilesSafe(canonicalRoot, "schemas", "server/schemas"),
    ...collectFilesSafe(canonicalRoot, "strategies", "server/strategies"),
  ];

  const zipBuf = createZipBuffer(entries);
  const outDir = options?.outDir ?? path.join(canonicalRoot, "dist", "mcpb");
  fs.mkdirSync(outDir, { recursive: true });
  const manifestPath = path.join(outDir, "manifest.json");
  const archivePath = path.join(outDir, `marshai-v${pkg.version}.mcpb`);
  fs.writeFileSync(manifestPath, manifestText, "utf8");
  fs.writeFileSync(archivePath, zipBuf);

  return {
    manifestPath,
    archivePath,
    fileCount: entries.length,
    bytes: zipBuf.length,
    manifest,
  };
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  void buildMcpbBundle(repoRoot)
    .then((result) => {
      console.log(
        `[build:mcpb] Built ${path.relative(repoRoot, result.archivePath)} (${result.fileCount} files, ${result.bytes} bytes)`
      );
    })
    .catch((err) => {
      console.error("[build:mcpb] Failed:", err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
