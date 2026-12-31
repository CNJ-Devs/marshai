import { antigravityAdapter } from "exogent/adapters";
import {
  buildEnv,
  CliAdapter,
  splitExtras,
  stripOptionBeforeTail,
  takeOption,
  takeToggle,
  withEffort,
  type CliContext,
} from "./cli.js";
import type {
  AdapterHealth,
  ExecutorProfileConfig,
  ParsedFinalOutput,
} from "../types.js";
import {
  checkCliVersion,
  isolatedHealth,
  firstNonEmptyLine,
  isAuthFailureText,
  isTransientProbeError,
  runCliProbe,
} from "./healthcheck.js";
import {
  parseJsonEnvelopeOutput,
  tryParseJsonObject,
} from "./parse.js";

function summarizeAgyUsagePayload(stdout: string): {
  parsed: boolean;
  status?: string;
  isError: boolean;
  summary?: string;
  errorText?: string;
} {
  const obj = tryParseJsonObject(stdout);
  if (!obj) {
    return { parsed: false, isError: false };
  }

  const status = typeof obj.status === "string" ? obj.status : undefined;
  const hasExplicitError =
    typeof obj.error === "string" && obj.error.trim().length > 0;
  const isError =
    obj.is_error === true || status === "ERROR" || hasExplicitError;
  const errorText =
    typeof obj.error === "string" && obj.error.trim()
      ? obj.error.trim()
      : isError && typeof obj.response === "string" && obj.response.trim()
        ? firstNonEmptyLine(obj.response)
        : undefined;

  let summary: string | undefined;
  if (!isError && typeof obj.response === "string" && obj.response.trim()) {
    const first = firstNonEmptyLine(obj.response);
    if (first) {
      // Condense tab-separated quota table rows (e.g. "Gemini Models\tWeekly Limit Remaining\t72%\t...")
      const cols = first.split("\t").map((c) => c.trim()).filter(Boolean);
      summary =
        cols.length >= 3
          ? `Authenticated (${cols[0]}: ${cols[1]} ${cols[2]})`
          : `Authenticated (${first.slice(0, 80)})`;
    }
  }

  return { parsed: true, status, isError, summary, errorText };
}

export class AntigravityAdapter extends CliAdapter {
  readonly kind = "antigravity" as const;
  async healthcheck(profile: ExecutorProfileConfig): Promise<AdapterHealth> {
    if (profile.trustProfile === "isolated-app") return isolatedHealth(profile);
    const ver = await checkCliVersion(profile, ["--version"], this.spawnFn);
    if (ver.status === "unavailable") {
      return ver;
    }

    const probe = await runCliProbe(
      profile.command,
      ["usage", "--json"],
      buildEnv(profile),
      8000,
      this.spawnFn
    );
    const combined = `${probe.stdout}\n${probe.stderr}`.trim();
    const line = firstNonEmptyLine(combined);
    const usagePayload = summarizeAgyUsagePayload(probe.stdout);

    if (probe.exitCode === 0 && usagePayload.parsed && !usagePayload.isError) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: usagePayload.summary || "Authenticated",
      };
    }

    const diagnosticText = usagePayload.errorText || combined;
    const diagnosticLine = usagePayload.errorText || line;

    if (probe.exitCode === 0 && !isAuthFailureText(diagnosticText)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message: "Authenticated",
      };
    }

    if (isAuthFailureText(diagnosticText)) {
      return {
        status: "needs_auth",
        available: false,
        version: ver.version,
        message: diagnosticLine || "Not authenticated; sign in via Antigravity",
      };
    }

    if (isTransientProbeError(diagnosticText, probe.timedOut)) {
      return {
        status: "ready",
        available: true,
        version: ver.version,
        message:
          "CLI installed; auth probe inconclusive (offline or rate-limited)",
      };
    }

    return {
      status: "needs_auth",
      available: false,
      version: ver.version,
      message: diagnosticLine || "Antigravity CLI needs authentication",
    };
  }

  protected invocation(ctx: CliContext) {
    const args = [...antigravityAdapter.buildInvocation(ctx).args];
    // agy wrappers expect the two-token -p form before the profile terminator.
    const prompt = args.pop()!.slice("--print=".length);
    const resume = takeOption(args, "--resume");
    const model = takeOption(args, "--model");
    const effort = takeOption(args, "--effort");
    const schema = takeOption(args, "--json-schema");
    const sandbox = takeToggle(args, "--sandbox");
    if (ctx.inheritSandbox) {
      takeOption(args, "--mode");
    } else if (sandbox.length) {
      const modeIndex = args.indexOf("--mode");
      args.splice(modeIndex >= 0 ? modeIndex + 2 : 0, 0, "--sandbox");
    }
    args.splice(args.indexOf("--output-format"), 0, ...resume);
    // When Exogent elided --effort because the model embeds a matching tier suffix,
    // drop any conflicting --effort flag from profile extraArgs before the terminator.
    const baseExtra =
      ctx.effort && effort.length === 0
        ? stripOptionBeforeTail(ctx.extraArgs, "--effort")
        : ctx.extraArgs;
    const [extra, tail] = splitExtras(withEffort(baseExtra, effort));
    args.push(...schema, ...model, ...extra, "-p", prompt, ...tail);
    return { args };
  }

  parseFinalOutput(input: {
    stdout: string;
    stderr: string;
    outputPath: string;
  }): ParsedFinalOutput {
    return parseJsonEnvelopeOutput(input.stdout);
  }
}
