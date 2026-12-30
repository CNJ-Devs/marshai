import { claudeAdapter } from "exogent/adapters";
import { CliAdapter, takeOption, withEffort, type CliContext } from "./cli.js";
import type {
  AdapterHealth,
  ExecutorProfileConfig,
  ParsedFinalOutput,
} from "../types.js";
import { checkLoginStatus } from "./healthcheck.js";
import { loadTaskResultSchemaText, parseJsonEnvelopeOutput } from "./parse.js";

export class ClaudeAdapter extends CliAdapter {
  readonly kind = "claude" as const;
  private schemaText?: string;

  healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    return checkLoginStatus(this.kind, profile, this.spawnFn);
  }

  protected invocation(ctx: CliContext) {
    const native = claudeAdapter.buildInvocation(ctx);
    const args = [...native.args];
    // A custom JSON schema can be a boolean, which the native object-only
    // outputSchema option would otherwise treat as disabled.
    if (this.customSchemaPath !== undefined && ctx.turn.outputSchema) {
      this.schemaText ??= loadTaskResultSchemaText(this.customSchemaPath);
      args[args.indexOf("--json-schema") + 1] = this.schemaText;
    }
    const resume = takeOption(args, "--resume");
    const model = takeOption(args, "--model");
    const effort = takeOption(args, "--effort");
    if (ctx.inheritSandbox) takeOption(args, "--permission-mode");
    args.splice(1, 0, ...resume);
    args.splice(args.length - Number(ctx.ephemeral), 0, ...model);
    args.push(...withEffort(ctx.extraArgs, effort));
    return { args, stdin: native.stdin };
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
  }): ParsedFinalOutput {
    return parseJsonEnvelopeOutput(input.stdout);
  }
}
