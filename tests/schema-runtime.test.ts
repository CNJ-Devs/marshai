import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { inspectServerRuntime, MARSHAI_VERSION } from "../src/runtime.js";
import {
  ensureRuntimeSchemaFile,
  getRuntimeSchemaPath,
  TASK_RESULT_SCHEMA,
} from "../src/schema.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "marshai-schema-runtime-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("schema materialization & runtime inspection", () => {
  it("keeps embedded TASK_RESULT_SCHEMA identical to schemas/task-result.schema.json", () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      ".."
    );
    const fileSchema = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "schemas", "task-result.schema.json"), "utf8")
    ) as unknown;

    expect(TASK_RESULT_SCHEMA).toEqual(fileSchema);
  });

  it("materializes schema atomically under MARSHAI_HOME and errors clearly if unwritable", () => {
    const home = makeTempDir();
    const expectedPath = getRuntimeSchemaPath(home);

    const first = ensureRuntimeSchemaFile(home);
    const second = ensureRuntimeSchemaFile(home);

    expect(first).toBe(expectedPath);
    expect(second).toBe(expectedPath);
    expect(JSON.parse(fs.readFileSync(first, "utf8"))).toEqual(TASK_RESULT_SCHEMA);

    const blockingFile = path.join(makeTempDir(), "not-a-directory");
    fs.writeFileSync(blockingFile, "occupied", "utf8");

    expect(() => ensureRuntimeSchemaFile(blockingFile)).toThrow(
      /use_output_schema: false/
    );
  });

  it("detects healthy, missing entrypoint, and version mismatch server states", () => {
    const healthy = inspectServerRuntime();
    expect(healthy.version).toBe(MARSHAI_VERSION);
    expect(healthy.stale).toBe(false);

    const pkgDir = makeTempDir();
    const entry = path.join(pkgDir, "dist", "index.js");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "// entry", "utf8");
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ version: MARSHAI_VERSION }),
      "utf8"
    );

    expect(
      inspectServerRuntime({ entrypoint: entry, packageRoot: pkgDir })
    ).toMatchObject({
      stale: false,
      version: MARSHAI_VERSION,
      entrypoint: path.resolve(entry),
      package_root: path.resolve(pkgDir),
    });

    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ version: "9.9.9" }),
      "utf8"
    );
    expect(
      inspectServerRuntime({ entrypoint: entry, packageRoot: pkgDir })
    ).toMatchObject({
      stale: true,
      reason: "version_mismatch",
      disk_version: "9.9.9",
    });

    const missing = inspectServerRuntime({
      entrypoint: path.join(pkgDir, "moved", "dist", "index.js"),
      packageRoot: path.join(pkgDir, "moved"),
    });
    expect(missing.stale).toBe(true);
    expect(missing.reason).toBe("entrypoint_missing");
    expect(missing.warning).toContain("no longer exists on disk");
  });
});
