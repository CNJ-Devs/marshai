import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getMarshaiHome } from "./config.js";

const CommandRunResultSchema = z.object({
  command: z.string(),
  passed: z.boolean(),
  notes: z.string(),
});

/** Canonical Zod validator for MarshAI structured task results (SSOT shared by parsers and store). */
export const StructuredTaskResultSchema = z.object({
  status: z.enum(["completed", "partial", "blocked", "failed"]),
  summary: z.string(),
  changed_files: z.array(z.string()),
  commands_run: z.array(CommandRunResultSchema),
  blockers: z.array(z.string()),
  next_steps: z.array(z.string()),
});

/** Embedded canonical JSON schema for MarshAI structured task results. */
export const TASK_RESULT_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "MarshAITaskResult",
  type: "object",
  additionalProperties: false,
  required: [
    "status",
    "summary",
    "changed_files",
    "commands_run",
    "blockers",
    "next_steps",
  ],
  properties: {
    status: {
      type: "string",
      enum: ["completed", "partial", "blocked", "failed"],
      description: "Overall execution outcome.",
    },
    summary: {
      type: "string",
      description:
        "1-2 concise, objective factual sentences summarizing what was accomplished or why execution stopped. Avoid step-by-step narration or conversational prose.",
    },
    changed_files: {
      type: "array",
      items: {
        type: "string",
      },
      description: "Relative paths of files created, modified, or deleted.",
    },
    commands_run: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["command", "passed", "notes"],
        properties: {
          command: {
            type: "string",
          },
          passed: {
            type: "boolean",
          },
          notes: {
            type: "string",
          },
        },
      },
      description: "Verification commands executed and their observed outcomes.",
    },
    blockers: {
      type: "array",
      items: {
        type: "string",
      },
      description:
        "Unresolved blockers, missing prerequisites, or ambiguous requirements.",
    },
    next_steps: {
      type: "array",
      items: {
        type: "string",
      },
      description: "Recommended follow-up actions for the orchestrator or human.",
    },
  },
} as const;

export const TASK_RESULT_SCHEMA_MINIFIED = JSON.stringify(TASK_RESULT_SCHEMA);
export const TASK_RESULT_SCHEMA_JSON = `${JSON.stringify(TASK_RESULT_SCHEMA, null, 2)}\n`;
export const TASK_RESULT_SCHEMA_HASH = crypto
  .createHash("sha256")
  .update(TASK_RESULT_SCHEMA_MINIFIED)
  .digest("hex")
  .slice(0, 12);

export function getRuntimeSchemaPath(marshaiHome = getMarshaiHome()): string {
  return path.join(
    marshaiHome,
    "schemas",
    `task-result.${TASK_RESULT_SCHEMA_HASH}.json`
  );
}

/** Verifies that a schema file exists and is readable before passing it to an executor CLI. */
export function assertSchemaFileReadable(schemaPath: string): void {
  try {
    fs.accessSync(schemaPath, fs.constants.R_OK);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Output schema file is not readable at "${schemaPath}": ${reason}. Verify permissions or pass use_output_schema: false to explicitly opt out of structured output enforcement.`
    );
  }
}

/** Materializes the embedded task-result schema into MARSHAI_HOME atomically so execution survives repo moves/rebuilds. */
export function ensureRuntimeSchemaFile(marshaiHome = getMarshaiHome()): string {
  const schemaPath = getRuntimeSchemaPath(marshaiHome);
  try {
    fs.accessSync(schemaPath, fs.constants.R_OK);
    return schemaPath;
  } catch {
    // Materialize below if missing or unreadable.
  }

  try {
    fs.mkdirSync(path.dirname(schemaPath), { recursive: true });
    const tmpPath = `${schemaPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, TASK_RESULT_SCHEMA_JSON, "utf8");
    fs.renameSync(tmpPath, schemaPath);
    fs.accessSync(schemaPath, fs.constants.R_OK);
    return schemaPath;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to prepare MarshAI output schema file at "${schemaPath}": ${reason}. Check write permissions for MARSHAI_HOME ("${marshaiHome}") or pass use_output_schema: false to explicitly opt out of structured output enforcement.`
    );
  }
}
