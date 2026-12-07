import { spawn } from "node:child_process";
import type { AdapterHealth, ExecutorProfileConfig } from "../types.js";

/** Runs a quick CLI version probe with a 5-second timeout. */
export function checkCliVersion(
  profile: ExecutorProfileConfig,
  args: string[] = ["--version"]
): Promise<AdapterHealth> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result: AdapterHealth) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child = spawn(profile.command, args, {
      env: { ...process.env, ...profile.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        available: false,
        message: `Timed out checking "${profile.command} ${args.join(" ")}"`,
      });
    }, 5000);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      finish({
        available: false,
        message: err.message,
      });
    });

    child.on("close", (code) => {
      const output = (stdout || stderr).trim().split(/\r?\n/)[0] || "";
      if (code === 0) {
        finish({
          available: true,
          version: output || undefined,
        });
      } else {
        finish({
          available: false,
          message: output || `Exited with code ${code ?? "unknown"}`,
        });
      }
    });
  });
}
