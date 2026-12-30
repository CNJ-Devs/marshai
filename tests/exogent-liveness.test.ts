import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as exogent from "exogent/process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureProcessStartTime,
  inspectRecordedProcess,
  inspectTaskProcessState,
  probeLocalProcess,
} from "../src/liveness.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

function linuxProcess(stat: string | undefined, boot?: string) {
  const read = fs.readFileSync;
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
    if (file === `/proc/${process.pid}/stat`) {
      if (stat) return `${process.pid} (a ) b) ${stat} ${"0 ".repeat(18)}9007199254740993 0`;
    } else if (file === "/proc/sys/kernel/random/boot_id") {
      if (boot) return boot;
    } else {
      return read(file, options);
    }
    throw Object.assign(new Error(), { code: stat ? "EACCES" : "ENOENT" });
  });
  syncBuiltinESMExports();
}

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

describe("Exogent process identity compatibility", () => {
  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "round-trips the current process through the persisted task and lease format",
    () => {
      const pid = process.pid;
      const token = exogent.captureProcessStartTime(pid);
      const parsed = token && exogent.parseProcessStartFingerprint(token);
      const expected = parsed && parsed.platform === "linux" ? `linux:${parsed.ticks}` : token;
      const startedAt = captureProcessStartTime(pid);
      expect(startedAt).toBeDefined();
      if (token) expect(startedAt).toBe(expected);
      expect(probeLocalProcess(pid)).toMatchObject({ alive: true, startedAt, canSignal: true });
      expect(inspectRecordedProcess({ pid, pidStartedAt: startedAt })).toEqual({
        status: "alive_verified", canSignal: true,
      });
      expect(inspectRecordedProcess({ pid })).toEqual({ status: "alive_unverified", canSignal: true });
    }
  );

  it.each([0, 1, -2, 1.5, 2 ** 31])("never probes or signals unsafe PID %s", pid => {
    const signal = vi.spyOn(process, "kill");
    expect(captureProcessStartTime(pid)).toBeUndefined();
    expect(inspectRecordedProcess({ pid })).toEqual({ status: "unknown" });
    expect(signal).not.toHaveBeenCalled();
  });

  it("preserves tick-only Linux leases while respecting boot IDs when present", () => {
    const pid = process.pid;
    const observedStartedAt = "linux:current:9007199254740993";
    linuxProcess("S", "current");
    const legacy = "linux:9007199254740993";
    expect(captureProcessStartTime(pid)).toBe(legacy);
    expect(inspectRecordedProcess({ pid, pidStartedAt: legacy })).toEqual({
      status: "alive_verified", canSignal: true,
    });
    for (const pidStartedAt of ["linux:9007199254740992", "linux:previous:9007199254740993"]) {
      expect(inspectRecordedProcess({ pid, pidStartedAt })).toEqual({ status: "dead", reason: "pid_reused" });
    }
    expect(inspectRecordedProcess({ pid, pidStartedAt: observedStartedAt })).toEqual({
      status: "alive_verified", canSignal: true,
    });
  });

  it("keeps restricted Linux procfs usable without manufacturing a boot ID", () => {
    const pid = process.pid;
    linuxProcess("S");
    expect(captureProcessStartTime(pid)).toBe("linux:9007199254740993");
    expect(inspectRecordedProcess({ pid, pidStartedAt: "linux:9007199254740993" })).toEqual({
      status: "alive_verified", canSignal: true,
    });
    expect(inspectRecordedProcess({ pid, pidStartedAt: "linux:boot:9007199254740993" }).status).toBe("alive_unverified");
  });

  it("does not authorize signalling on readable metadata alone", () => {
    linuxProcess("S", "current");
    const pidStartedAt = "linux:9007199254740993";
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error(), { code: "EPERM" });
    });
    expect(inspectRecordedProcess({ pid: process.pid, pidStartedAt })).toEqual({
      status: "alive_verified", canSignal: false,
    });
  });

  it.each(["unknown", "permission_denied"] as const)(
    "keeps a detached lease when owner metadata is %s",
    status => {
      linuxProcess(undefined);
      const signal = vi.spyOn(process, "kill").mockImplementation(() => {
        if (status === "permission_denied") throw Object.assign(new Error(), { code: "EPERM" });
        return true;
      });
      const owner = inspectTaskProcessState({ detached: true, ownerPid: process.pid, pid: 42 });
      expect(owner).toEqual({ status: "alive_unverified", canSignal: status === "unknown" });
      expect(signal).not.toHaveBeenCalledWith(42, 0);
    }
  );

  it("retains zombie evidence even without a recorded fingerprint", () => {
    linuxProcess("Z");
    expect(inspectRecordedProcess({ pid: process.pid })).toEqual({ status: "dead", reason: "zombie" });
  });

  it("rechecks signal permission in case a process exits after metadata was read", () => {
    linuxProcess("S", "current");
    vi.spyOn(process, "kill").mockReturnValueOnce(true).mockImplementation(() => {
      throw Object.assign(new Error(), { code: "ESRCH" });
    });
    expect(inspectRecordedProcess({ pid: process.pid })).toEqual({ status: "dead", reason: "exited" });
  });
});
