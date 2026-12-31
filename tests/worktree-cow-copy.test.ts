import type { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLeasedWorktree } from "../src/worktree.js";
import {
  copyEntry,
  createCopyEntryState,
  inspectSetup,
  updateSetupTrust,
} from "../src/worktree-setup.js";
import { cleanupRepoTemplate, createTempTracker, gitCmd, initRepo } from "./runner-lifecycle-fixture.js";

const EXPECTED_FICLONE_FLAGS =
  fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL;

function errnoError(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function expectedMode(mode: number): number {
  const mask = typeof process.umask === "function" ? process.umask() : 0;
  return (mode & 0o777) & ~mask;
}

describe("worktree warm-up copy-on-write cloning and fallback", () => {
  const { makeTempDir, cleanupTempDirs } = createTempTracker();
  let root: string;
  let source: string;
  let target: string;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "marshai-cow-")));
    source = path.join(root, "source");
    target = path.join(root, "target");
    fs.mkdirSync(source);
    fs.mkdirSync(target);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupTempDirs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  afterAll(cleanupRepoTemplate);

  function writeSource(rel: string, content: string | Buffer, mode?: number): string {
    const file = path.join(source, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    if (mode !== undefined) fs.chmodSync(file, mode);
    return file;
  }

  function listTempFiles(dir: string): string[] {
    const found: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) found.push(...listTempFiles(full));
      else if (entry.name.endsWith(".tmp")) found.push(full);
    }
    return found;
  }

  it("uses /proc/self/fd/<fd> with COPYFILE_FICLONE_FORCE | COPYFILE_EXCL on Linux, respects umask via fchmodSync, and atomically replaces hard links", () => {
    const srcTool = writeSource("bin/tool.sh", "#!/bin/sh\necho ok\n", 0o755);
    const srcReadonly = writeSource("readonly.txt", "locked", 0o444);
    const srcWide = writeSource("wide.txt", "umask-check", 0o666);
    const sentinel = path.join(root, "sentinel");
    fs.writeFileSync(sentinel, "original-sentinel");
    fs.mkdirSync(path.join(target, "bin"), { recursive: true });
    fs.linkSync(sentinel, path.join(target, "bin/tool.sh"));

    const expectedInos = new Set([
      fs.lstatSync(srcTool).ino,
      fs.lstatSync(srcReadonly).ino,
      fs.lstatSync(srcWide).ino,
    ]);

    const calls: Array<{ src: string; dest: string; flags: number | undefined }> = [];
    const chmodSpy = vi.spyOn(fs, "chmodSync");
    const copyFileSync = vi.fn((src: string, dest: string, flags?: number) => {
      calls.push({ src, dest, flags });
      const match = /^\/proc\/self\/fd\/(\d+)$/.exec(src);
      expect(match).not.toBeNull();
      const fd = Number(match![1]);
      const st = fs.fstatSync(fd);
      expect(expectedInos.has(st.ino)).toBe(true);
      const buf = Buffer.alloc(st.size);
      // Read with explicit offset 0 so the pinned fd position stays untouched.
      if (st.size > 0) fs.readSync(fd, buf, 0, st.size, 0);
      // Write with wide mode 0o666 to verify adjustClonedMode restores umask-adjusted mode via fchmodSync.
      fs.writeFileSync(dest, buf, { flag: "wx", mode: 0o666 });
      const tmpFd = fs.openSync(dest, "r");
      try {
        fs.fchmodSync(tmpFd, 0o666);
      } finally {
        fs.closeSync(tmpFd);
      }
    });

    const state = createCopyEntryState();
    copyEntry(source, target, "bin/tool.sh", state, { copyFileSync, platform: "linux" });
    copyEntry(source, target, "readonly.txt", state, { copyFileSync, platform: "linux" });
    copyEntry(source, target, "wide.txt", state, { copyFileSync, platform: "linux" });

    expect(state.ficloneSupported).toBe(true);
    expect(state.umask).toBe(typeof process.umask === "function" ? process.umask() : 0);
    expect(state.copyBuffer).toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(calls.every(c => c.flags === EXPECTED_FICLONE_FLAGS)).toBe(true);
    expect(chmodSpy).not.toHaveBeenCalled();

    const copiedTool = path.join(target, "bin/tool.sh");
    expect(fs.readFileSync(copiedTool, "utf8")).toBe("#!/bin/sh\necho ok\n");
    expect(fs.lstatSync(copiedTool).mode & 0o777).toBe(expectedMode(0o755));
    expect(fs.lstatSync(copiedTool).nlink).toBe(1);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("original-sentinel");
    expect(fs.lstatSync(sentinel).nlink).toBe(1);

    expect(fs.lstatSync(path.join(target, "readonly.txt")).mode & 0o777).toBe(expectedMode(0o444));
    expect(fs.lstatSync(path.join(target, "wide.txt")).mode & 0o777).toBe(expectedMode(0o666));
    expect(listTempFiles(target)).toEqual([]);
  });

  it("falls back cleanly when /proc/self/fd/<fd> is unavailable (ENOENT) on Linux", () => {
    writeSource("no-proc.txt", "container-fallback", 0o644);
    const copyFileSync = vi.fn((src: string) => {
      expect(src).toMatch(/^\/proc\/self\/fd\/\d+$/);
      throw errnoError("ENOENT");
    });

    const state = createCopyEntryState();
    copyEntry(source, target, "no-proc.txt", state, { copyFileSync, platform: "linux" });

    expect(copyFileSync).toHaveBeenCalledTimes(1);
    expect(state.ficloneSupported).toBe(true);
    expect(fs.readFileSync(path.join(target, "no-proc.txt"), "utf8")).toBe("container-fallback");
    expect(listTempFiles(target)).toEqual([]);
  });

  it.each(["ENOSYS", "ENOTSUP", "EOPNOTSUPP"])(
    "globally circuit-breaks ficlone after first %s and falls back cleanly to O_NOFOLLOW fd copy",
    code => {
      writeSource("dir/a.sh", "alpha", 0o755);
      writeSource("dir/b.txt", "beta", 0o640);
      writeSource("dir/c.ro", "gamma", 0o444);

      const copyFileSync = vi.fn((_src: string, dest: string) => {
        fs.writeFileSync(dest, "partial");
        throw errnoError(code);
      });

      const state = createCopyEntryState();
      copyEntry(source, target, "dir", state, { copyFileSync, platform: "linux" });

      expect(copyFileSync).toHaveBeenCalledTimes(1);
      expect(state.ficloneSupported).toBe(false);
      expect(fs.readFileSync(path.join(target, "dir/a.sh"), "utf8")).toBe("alpha");
      expect(fs.lstatSync(path.join(target, "dir/a.sh")).mode & 0o777).toBe(expectedMode(0o755));
      expect(fs.readFileSync(path.join(target, "dir/b.txt"), "utf8")).toBe("beta");
      expect(fs.lstatSync(path.join(target, "dir/b.txt")).mode & 0o777).toBe(expectedMode(0o640));
      expect(fs.readFileSync(path.join(target, "dir/c.ro"), "utf8")).toBe("gamma");
      expect(fs.lstatSync(path.join(target, "dir/c.ro")).mode & 0o777).toBe(expectedMode(0o444));
      expect(listTempFiles(target)).toEqual([]);
    }
  );

  it("keys EXDEV breaker per (srcDev, dstDev) device pair without globally disabling ficlone", () => {
    const srcA = writeSource("a.txt", "one");
    writeSource("b.txt", "two");
    const copyFileSync = vi.fn((_src: string, dest: string) => {
      fs.writeFileSync(dest, "partial");
      throw errnoError("EXDEV");
    });
    const darwinCloneFile = vi.fn(() => true);

    const state = createCopyEntryState();
    const opts = { platform: "darwin" as const, darwinCloneMinBytes: 1, copyFileSync, darwinCloneFile };
    copyEntry(source, target, "a.txt", state, opts);
    copyEntry(source, target, "b.txt", state, opts);

    const pairKey = `${fs.lstatSync(srcA, { bigint: true }).dev}:${fs.lstatSync(target, { bigint: true }).dev}`;
    expect(copyFileSync).toHaveBeenCalledTimes(1);
    expect(darwinCloneFile).not.toHaveBeenCalled();
    expect(state.ficloneSupported).toBe(true);
    expect(state.exdevPairs.has(pairKey)).toBe(true);
    expect(fs.readFileSync(path.join(target, "a.txt"), "utf8")).toBe("one");
    expect(fs.readFileSync(path.join(target, "b.txt"), "utf8")).toBe("two");
    expect(listTempFiles(target)).toEqual([]);
  });

  it.each(["EAGAIN", "EBADF", "EINVAL", "EPERM"])(
    "falls back transparently to copyFromFd on per-file %s without tripping global breaker",
    code => {
      writeSource("transient.txt", `payload-${code}`, 0o755);
      const copyFileSync = vi.fn((_src: string, dest: string) => {
        fs.writeFileSync(dest, "partial");
        throw errnoError(code);
      });

      const state = createCopyEntryState();
      copyEntry(source, target, "transient.txt", state, { copyFileSync, platform: "linux" });

      expect(copyFileSync).toHaveBeenCalledTimes(1);
      expect(state.ficloneSupported).toBe(true);
      expect(fs.readFileSync(path.join(target, "transient.txt"), "utf8")).toBe(`payload-${code}`);
      expect(fs.lstatSync(path.join(target, "transient.txt")).mode & 0o777).toBe(expectedMode(0o755));
      expect(listTempFiles(target)).toEqual([]);
    }
  );

  it("falls back to copyFromFd on clone ENOSPC and surfaces fatal ENOSPC from copyFromFd with temp cleanup", () => {
    writeSource("diskfull.txt", "needs-space");
    const copyFileSync = vi.fn((_src: string, dest: string) => {
      fs.writeFileSync(dest, "partial");
      throw errnoError("ENOSPC");
    });
    const realWrite = fs.writeFileSync;
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (typeof file === "number") throw errnoError("ENOSPC");
      return realWrite(file, data, options);
    });

    const state = createCopyEntryState();
    expect(() =>
      copyEntry(source, target, "diskfull.txt", state, { copyFileSync, platform: "linux" })
    ).toThrow(/ENOSPC/);

    expect(copyFileSync).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalled();
    expect(fs.existsSync(path.join(target, "diskfull.txt"))).toBe(false);
    expect(listTempFiles(target)).toEqual([]);
  });

  it("uses macOS clonefile fast path for large same-device files after ENOSYS and skips small files", () => {
    const bigPayload = Buffer.alloc(1024, 0x43);
    writeSource("big-1.bin", bigPayload, 0o751);
    writeSource("small.txt", "tiny", 0o640);
    writeSource("big-2.bin", Buffer.alloc(1024, 0x44), 0o644);

    const sentinel = path.join(root, "darwin-sentinel");
    fs.writeFileSync(sentinel, "untouched");
    fs.linkSync(sentinel, path.join(target, "big-1.bin"));

    const copyFileSync = vi.fn(() => {
      throw errnoError("ENOSYS");
    });
    const darwinCloneFile = vi.fn((src: string, dest: string) => {
      fs.writeFileSync(dest, fs.readFileSync(src), { flag: "wx", mode: 0o600 });
      return true;
    });

    const state = createCopyEntryState();
    const opts = { platform: "darwin" as const, darwinCloneMinBytes: 512, copyFileSync, darwinCloneFile };
    copyEntry(source, target, "big-1.bin", state, opts);
    copyEntry(source, target, "small.txt", state, opts);
    copyEntry(source, target, "big-2.bin", state, opts);

    expect(copyFileSync).toHaveBeenCalledTimes(1);
    expect(darwinCloneFile).toHaveBeenCalledTimes(2);
    expect(state.ficloneSupported).toBe(false);
    expect(state.darwinCloneSupported).toBe(true);

    expect(fs.readFileSync(path.join(target, "big-1.bin")).equals(bigPayload)).toBe(true);
    expect(fs.lstatSync(path.join(target, "big-1.bin")).mode & 0o777).toBe(expectedMode(0o751));
    expect(fs.readFileSync(sentinel, "utf8")).toBe("untouched");
    expect(fs.readFileSync(path.join(target, "small.txt"), "utf8")).toBe("tiny");
    expect(fs.lstatSync(path.join(target, "small.txt")).mode & 0o777).toBe(expectedMode(0o640));
    expect(fs.readFileSync(path.join(target, "big-2.bin")).equals(Buffer.alloc(1024, 0x44))).toBe(true);
    expect(listTempFiles(target)).toEqual([]);
  });

  it("circuit-breaks macOS clonefile fast path on failure and falls back to O_NOFOLLOW fd copy", () => {
    const payloadA = Buffer.alloc(1024, 0x51);
    const payloadB = Buffer.alloc(1024, 0x52);
    writeSource("a.bin", payloadA, 0o755);
    writeSource("b.bin", payloadB, 0o640);

    const copyFileSync = vi.fn(() => {
      throw errnoError("ENOSYS");
    });
    const darwinCloneFile = vi.fn((_src: string, dest: string) => {
      fs.writeFileSync(dest, "partial");
      return false;
    });

    const state = createCopyEntryState();
    const opts = { platform: "darwin" as const, darwinCloneMinBytes: 512, copyFileSync, darwinCloneFile };
    copyEntry(source, target, "a.bin", state, opts);
    copyEntry(source, target, "b.bin", state, opts);

    expect(copyFileSync).toHaveBeenCalledTimes(1);
    expect(darwinCloneFile).toHaveBeenCalledTimes(1);
    expect(state.darwinCloneSupported).toBe(false);
    expect(fs.readFileSync(path.join(target, "a.bin")).equals(payloadA)).toBe(true);
    expect(fs.lstatSync(path.join(target, "a.bin")).mode & 0o777).toBe(expectedMode(0o755));
    expect(fs.readFileSync(path.join(target, "b.bin")).equals(payloadB)).toBe(true);
    expect(fs.lstatSync(path.join(target, "b.bin")).mode & 0o777).toBe(expectedMode(0o640));
    expect(listTempFiles(target)).toEqual([]);
  });

  it("shares the ficlone circuit-breaker across .worktreeinclude and .marshai/setup.json copy entries", async () => {
    const home = fs.realpathSync.native(makeTempDir());
    const repo = fs.realpathSync.native(makeTempDir());
    initRepo(repo);

    const writeRepo = (rel: string, text: string) => {
      const file = path.join(repo, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    writeRepo(".marshai/setup.json", JSON.stringify({ copy: ["cfg-a.txt", "cfg-b.txt"], setup: [] }));
    gitCmd(repo, "add", ".");
    gitCmd(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "setup");
    updateSetupTrust(home, repo, inspectSetup(repo)!);

    writeRepo(".worktreeinclude", "inc-a.txt\ninc-b.txt\n");
    writeRepo("inc-a.txt", "from-include-a");
    writeRepo("inc-b.txt", "from-include-b");
    writeRepo("cfg-a.txt", "from-config-a");
    writeRepo("cfg-b.txt", "from-config-b");

    const copySpy = vi.spyOn(fs, "copyFileSync").mockImplementation(() => {
      throw errnoError("ENOTSUP");
    });

    const wt = createLeasedWorktree(repo, "shared-breaker", home);
    try {
      const result = await wt.warmUp({});
      expect(result.setup?.status).toBe("completed");
      expect(copySpy).toHaveBeenCalledTimes(1);
      const wtPath = wt.lease.worktreePath;
      expect(fs.readFileSync(path.join(wtPath, "inc-a.txt"), "utf8")).toBe("from-include-a");
      expect(fs.readFileSync(path.join(wtPath, "inc-b.txt"), "utf8")).toBe("from-include-b");
      expect(fs.readFileSync(path.join(wtPath, "cfg-a.txt"), "utf8")).toBe("from-config-a");
      expect(fs.readFileSync(path.join(wtPath, "cfg-b.txt"), "utf8")).toBe("from-config-b");
    } finally {
      wt.lease.release();
    }
  });

  it("copies multi-chunk files above 256 KiB via reused fd buffer", () => {
    const large = Buffer.alloc(600 * 1024);
    for (let i = 0; i < large.length; i += 4096) large[i] = (i / 4096) & 0xff;
    writeSource("multi-1.bin", large, 0o644);
    writeSource("multi-2.bin", large, 0o755);

    const copyFileSync = vi.fn(() => {
      throw errnoError("ENOTSUP");
    });
    const state = createCopyEntryState();
    copyEntry(source, target, "multi-1.bin", state, { platform: "linux", copyFileSync });
    const firstBuf = state.copyBuffer;
    copyEntry(source, target, "multi-2.bin", state, { platform: "linux", copyFileSync });

    expect(firstBuf).toBeDefined();
    expect(state.copyBuffer).toBe(firstBuf);
    expect(fs.readFileSync(path.join(target, "multi-1.bin")).equals(large)).toBe(true);
    expect(fs.readFileSync(path.join(target, "multi-2.bin")).equals(large)).toBe(true);
    expect(fs.lstatSync(path.join(target, "multi-2.bin")).mode & 0o777).toBe(expectedMode(0o755));
  });

  it(
    "clones >= 512 KiB files cleanly on the host OS (real APFS /bin/cp -c -P -n on darwin) with CoW isolation and hardlink safety",
    () => {
      const payload = Buffer.alloc(512 * 1024, 0x4b);
      payload[0] = 0xde;
      payload[payload.length - 1] = 0xad;
      const srcBig = writeSource("cache/bundle.bin", payload, 0o755);
      writeSource("cache/meta.json", '{"ok":true}', 0o640);

      const sentinel = path.join(root, "apfs-sentinel");
      fs.writeFileSync(sentinel, "keep-me");
      fs.mkdirSync(path.join(target, "cache"), { recursive: true });
      fs.linkSync(sentinel, path.join(target, "cache/bundle.bin"));

      const state = createCopyEntryState();
      copyEntry(source, target, "cache/bundle.bin", state);

      if (process.platform === "darwin") {
        expect(state.ficloneSupported).toBe(false);
        expect(state.darwinCloneSupported).toBe(true);
        // Proves APFS /bin/cp -c -P -n succeeded and passed verification without falling back to copyFromFd.
        expect(state.copyBuffer).toBeUndefined();
      }

      copyEntry(source, target, "cache/meta.json", state);
      if (process.platform === "darwin") {
        expect(state.copyBuffer).toBeDefined();
      }

      const dstBig = path.join(target, "cache/bundle.bin");
      const srcStat = fs.lstatSync(srcBig);
      const dstStat = fs.lstatSync(dstBig);
      expect(dstStat.isFile()).toBe(true);
      expect(dstStat.nlink).toBe(1);
      expect(dstStat.ino).not.toBe(srcStat.ino);
      expect(dstStat.mode & 0o777).toBe(expectedMode(0o755));
      expect(fs.readFileSync(dstBig).equals(payload)).toBe(true);
      expect(fs.readFileSync(sentinel, "utf8")).toBe("keep-me");
      expect(fs.readFileSync(path.join(target, "cache/meta.json"), "utf8")).toBe('{"ok":true}');
      expect(fs.lstatSync(path.join(target, "cache/meta.json")).mode & 0o777).toBe(expectedMode(0o640));

      // Mutating the CoW clone must leave the original source bytes intact.
      const fd = fs.openSync(dstBig, "r+");
      try {
        fs.writeSync(fd, Buffer.from([0x00]), 0, 1, 0);
      } finally {
        fs.closeSync(fd);
      }
      expect(fs.readFileSync(srcBig)[0]).toBe(0xde);
      expect(listTempFiles(target)).toEqual([]);
    }
  );

  it("defeats same-inode swap-and-restore via ancestor ctimeNs check and falls back to pinned fd bytes", async () => {
    const original = Buffer.alloc(1024, 0x4f);
    const attacker = Buffer.alloc(1024, 0x58);
    const srcFile = writeSource("sub/secret.bin", original, 0o640);
    const parentDir = path.dirname(srcFile);
    const backup = path.join(root, "backup-same-inode.bin");
    const attackerFile = path.join(root, "attacker.bin");
    fs.linkSync(srcFile, backup);
    fs.writeFileSync(attackerFile, attacker);

    const beforeParentCtime = fs.lstatSync(parentDir, { bigint: true }).ctimeNs;
    const beforeIno = fs.lstatSync(srcFile, { bigint: true }).ino;
    // Ensure filesystem ctime advances even on Linux kernels with coarse ~4ms timer ticks.
    await new Promise((resolve) => setTimeout(resolve, 15));

    const darwinCloneFile = vi.fn((_src: string, dest: string) => {
      // Simulate swap-and-restore: swap out to attacker symlink, write attacker bytes, then restore exact same inode.
      fs.unlinkSync(srcFile);
      fs.symlinkSync(attackerFile, srcFile);
      fs.writeFileSync(dest, attacker, { flag: "wx" });
      fs.unlinkSync(srcFile);
      fs.linkSync(backup, srcFile);
      return true;
    });

    const state = createCopyEntryState();
    copyEntry(source, target, "sub/secret.bin", state, {
      platform: "darwin",
      darwinCloneMinBytes: 512,
      copyFileSync: () => {
        throw errnoError("ENOSYS");
      },
      darwinCloneFile,
    });

    expect(darwinCloneFile).toHaveBeenCalledTimes(1);
    expect(fs.lstatSync(srcFile, { bigint: true }).ino).toBe(beforeIno);
    expect(fs.lstatSync(parentDir, { bigint: true }).ctimeNs).not.toBe(beforeParentCtime);
    // Tainted clone was discarded; destination holds only the pinned fd's original bytes.
    expect(fs.readFileSync(path.join(target, "sub/secret.bin")).equals(original)).toBe(true);
    expect(listTempFiles(target)).toEqual([]);
  });

  it("discards mismatched clones (inode swap, hardlink temp, truncated temp) and falls back to pinned fd copy", () => {
    // 1. Source replaced with a different regular file mid-clone -> falls back to pinned original fd bytes.
    const src1 = writeSource("swap-inode.txt", "ORIGINAL-BYTES");
    copyEntry(source, target, "swap-inode.txt", createCopyEntryState(), {
      platform: "darwin",
      darwinCloneMinBytes: 1,
      copyFileSync: () => {
        throw errnoError("ENOSYS");
      },
      darwinCloneFile: (_src, dest) => {
        fs.unlinkSync(src1);
        fs.writeFileSync(src1, "REPLACED-BYTES");
        fs.writeFileSync(dest, "REPLACED-BYTES", { flag: "wx" });
        return true;
      },
    });
    expect(fs.readFileSync(path.join(target, "swap-inode.txt"), "utf8")).toBe("ORIGINAL-BYTES");
    expect(listTempFiles(target)).toEqual([]);

    // 2. Clone creates a hard link to source -> rejected and replaced by independent fd copy.
    const src2 = writeSource("temp-hardlink.txt", "same-inode");
    copyEntry(source, target, "temp-hardlink.txt", createCopyEntryState(), {
      platform: "linux",
      copyFileSync: (_src, dest) => {
        fs.linkSync(src2, dest);
      },
    });
    const dst2 = path.join(target, "temp-hardlink.txt");
    expect(fs.readFileSync(dst2, "utf8")).toBe("same-inode");
    expect(fs.lstatSync(dst2).nlink).toBe(1);
    expect(fs.lstatSync(dst2).ino).not.toBe(fs.lstatSync(src2).ino);
    expect(listTempFiles(target)).toEqual([]);

    // 3. Clone writes truncated temp -> discarded and replaced by full pinned fd copy.
    writeSource("temp-size.txt", "full-payload");
    copyEntry(source, target, "temp-size.txt", createCopyEntryState(), {
      platform: "linux",
      copyFileSync: (_src, dest) => {
        fs.writeFileSync(dest, "short", { flag: "wx" });
      },
    });
    expect(fs.readFileSync(path.join(target, "temp-size.txt"), "utf8")).toBe("full-payload");
    expect(listTempFiles(target)).toEqual([]);
  });

  it("refuses live symlink swaps on source or temp fail-closed and cleans up stray temp symlinks", () => {
    const outside = path.join(root, "outside");
    fs.writeFileSync(outside, "SECRET");

    // 1. Live symlink left at source mid-clone
    const src1 = writeSource("swap-symlink.txt", "123456");
    expect(() =>
      copyEntry(source, target, "swap-symlink.txt", createCopyEntryState(), {
        platform: "linux",
        copyFileSync: (_src, dest) => {
          fs.unlinkSync(src1);
          fs.symlinkSync(outside, src1);
          fs.writeFileSync(dest, "SECRET", { flag: "wx" });
        },
      })
    ).toThrow(/symlink/i);
    expect(fs.existsSync(path.join(target, "swap-symlink.txt"))).toBe(false);
    expect(listTempFiles(target)).toEqual([]);

    // 2. Live symlink created at temp (e.g. /bin/cp -c -P on a swapped leaf symlink)
    writeSource("temp-symlink.txt", Buffer.alloc(1024, 0x71));
    expect(() =>
      copyEntry(source, target, "temp-symlink.txt", createCopyEntryState(), {
        platform: "darwin",
        darwinCloneMinBytes: 512,
        copyFileSync: () => {
          throw errnoError("ENOSYS");
        },
        darwinCloneFile: (_src, dest) => {
          fs.symlinkSync(outside, dest);
          return true;
        },
      })
    ).toThrow(/symlink/i);
    expect(fs.existsSync(path.join(target, "temp-symlink.txt"))).toBe(false);
    expect(listTempFiles(target)).toEqual([]);
  });

  it("preserves exact 64-bit BigInt inodes > Number.MAX_SAFE_INTEGER without precision loss", () => {
    const bigIno = 1152921500312561454n;
    expect(BigInt(Number(bigIno))).not.toBe(bigIno);

    const srcFile = writeSource("big-ino.txt", "64bit-inode-content", 0o644);
    const realLstat = fs.lstatSync;
    const realFstat = fs.fstatSync;
    const realSrcIno = realLstat(srcFile, { bigint: true }).ino;

    const withBigIno = <T extends fs.Stats | fs.BigIntStats>(stat: T, bigint: boolean): T => {
      const patched = Object.create(Object.getPrototypeOf(stat), Object.getOwnPropertyDescriptors(stat));
      patched.ino = bigint ? bigIno : Number(bigIno);
      return patched as T;
    };

    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const res = realLstat(p, opts as never);
      if (res && String(p) === srcFile) return withBigIno(res, Boolean(opts?.bigint));
      return res;
    }) as typeof fs.lstatSync);

    vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number, opts?: { bigint?: boolean }) => {
      const res = realFstat(fd, opts as never);
      const actualBig = realFstat(fd, { bigint: true });
      if (actualBig.ino === realSrcIno) return withBigIno(res, Boolean(opts?.bigint));
      return res;
    }) as typeof fs.fstatSync);

    const copyFileSync = vi.fn((_src: string, dest: string) => {
      fs.writeFileSync(dest, fs.readFileSync(srcFile), { flag: "wx", mode: 0o644 });
    });

    const state = createCopyEntryState();
    copyEntry(source, target, "big-ino.txt", state, { platform: "linux", copyFileSync });

    expect(copyFileSync).toHaveBeenCalledTimes(1);
    expect(state.copyBuffer).toBeUndefined();
    expect(fs.readFileSync(path.join(target, "big-ino.txt"), "utf8")).toBe("64bit-inode-content");
    expect(listTempFiles(target)).toEqual([]);
  });

  it("defeats true ancestor directory swap-and-restore even when the leaf file itself is untouched", async () => {
    const original = Buffer.alloc(1024, 0x41);
    const attacker = Buffer.alloc(1024, 0x5a);
    const srcFile = writeSource("outer/inner/secret.bin", original, 0o640);
    const outerDir = path.join(source, "outer");
    const innerDir = path.join(outerDir, "inner");
    const savedInner = path.join(root, "saved-inner");
    const attackerInner = path.join(root, "attacker-inner");
    fs.mkdirSync(attackerInner);
    fs.writeFileSync(path.join(attackerInner, "secret.bin"), attacker);

    const beforeOuterCtime = fs.lstatSync(outerDir, { bigint: true }).ctimeNs;
    const beforeLeafCtime = fs.lstatSync(srcFile, { bigint: true }).ctimeNs;
    // Ensure filesystem ctime advances even on Linux kernels with coarse ~4ms timer ticks.
    await new Promise((resolve) => setTimeout(resolve, 15));

    const darwinCloneFile = vi.fn((_src: string, dest: string) => {
      // Rename the ancestor directory away and back without touching the leaf file itself.
      fs.renameSync(innerDir, savedInner);
      fs.symlinkSync(attackerInner, innerDir);
      fs.writeFileSync(dest, fs.readFileSync(path.join(innerDir, "secret.bin")), { flag: "wx" });
      fs.unlinkSync(innerDir);
      fs.renameSync(savedInner, innerDir);
      return true;
    });

    const state = createCopyEntryState();
    copyEntry(source, target, "outer/inner/secret.bin", state, {
      platform: "darwin",
      darwinCloneMinBytes: 512,
      copyFileSync: () => {
        throw errnoError("ENOSYS");
      },
      darwinCloneFile,
    });

    expect(darwinCloneFile).toHaveBeenCalledTimes(1);
    expect(fs.lstatSync(srcFile, { bigint: true }).ctimeNs).toBe(beforeLeafCtime);
    expect(fs.lstatSync(outerDir, { bigint: true }).ctimeNs).not.toBe(beforeOuterCtime);
    expect(state.copyBuffer).toBeDefined();
    expect(fs.readFileSync(path.join(target, "outer/inner/secret.bin")).equals(original)).toBe(true);
    expect(listTempFiles(target)).toEqual([]);
  });

  it("handles /bin/cp ETIMEDOUT by tripping darwinCloneSupported and falling back to copyFromFd", () => {
    const payloadA = Buffer.alloc(1024, 0x33);
    const payloadB = Buffer.alloc(1024, 0x34);
    writeSource("slow-a.bin", payloadA, 0o644);
    writeSource("slow-b.bin", payloadB, 0o644);

    const copyFileSync = vi.fn(() => {
      throw errnoError("ENOSYS");
    });
    const fakeSpawnSync = vi.fn(((cmd: string, args: readonly string[], opts: { timeout?: number }) => {
      expect(cmd).toBe("/bin/cp");
      expect(args.slice(0, 4)).toEqual(["-c", "-P", "-n", "--"]);
      expect(opts.timeout).toBe(10_000);
      fs.writeFileSync(args[5]!, "partial");
      return { error: errnoError("ETIMEDOUT"), status: null, signal: "SIGTERM", pid: 0, output: [], stdout: null, stderr: null };
    }) as unknown as typeof spawnSync);

    const state = createCopyEntryState();
    const opts = { platform: "darwin" as const, darwinCloneMinBytes: 512, copyFileSync, spawnSync: fakeSpawnSync };
    copyEntry(source, target, "slow-a.bin", state, opts);
    copyEntry(source, target, "slow-b.bin", state, opts);

    expect(fakeSpawnSync).toHaveBeenCalledTimes(1);
    expect(state.darwinCloneSupported).toBe(false);
    expect(fs.readFileSync(path.join(target, "slow-a.bin")).equals(payloadA)).toBe(true);
    expect(fs.readFileSync(path.join(target, "slow-b.bin")).equals(payloadB)).toBe(true);
    expect(listTempFiles(target)).toEqual([]);
  });

  it.each(["EPERM", "ENOTSUP"])(
    "suppresses %s from fchmodSync on cloned temp without falling back to copyFromFd",
    code => {
      const srcFile = writeSource("cifs.sh", "#!/bin/sh\n", 0o755);
      const copyFileSync = vi.fn((_src: string, dest: string) => {
        // Write with a different mode so adjustClonedMode invokes fchmodSync.
        fs.writeFileSync(dest, fs.readFileSync(srcFile), { flag: "wx", mode: 0o600 });
      });
      const fchmodSpy = vi.spyOn(fs, "fchmodSync").mockImplementation(() => {
        throw errnoError(code);
      });

      const state = createCopyEntryState();
      copyEntry(source, target, "cifs.sh", state, { platform: "linux", copyFileSync });

      expect(fchmodSpy).toHaveBeenCalledTimes(1);
      expect(state.copyBuffer).toBeUndefined();
      expect(fs.readFileSync(path.join(target, "cifs.sh"), "utf8")).toBe("#!/bin/sh\n");
      expect(listTempFiles(target)).toEqual([]);
    }
  );

  it("falls back to copyFromFd when snapshotPathSegments encounters ENOENT during realpathSync.native", () => {
    const srcFile = writeSource("vanish.bin", Buffer.alloc(1024, 0x22), 0o644);
    const realRealpath = fs.realpathSync.native;
    let seen = 0;
    vi.spyOn(fs.realpathSync, "native").mockImplementation(((p: fs.PathLike) => {
      if (String(p) === srcFile) {
        seen += 1;
        // Calls 1 & 2 are checkedPath in copyEntry and withFile; call 3 is snapshotPathSegments before clone.
        if (seen === 3) throw errnoError("ENOENT");
      }
      return realRealpath(p);
    }) as typeof fs.realpathSync.native);

    const copyFileSync = vi.fn(() => {
      throw errnoError("ENOSYS");
    });
    const darwinCloneFile = vi.fn(() => true);
    const state = createCopyEntryState();
    copyEntry(source, target, "vanish.bin", state, {
      platform: "darwin",
      darwinCloneMinBytes: 512,
      copyFileSync,
      darwinCloneFile,
    });

    expect(seen).toBeGreaterThanOrEqual(3);
    expect(darwinCloneFile).not.toHaveBeenCalled();
    expect(state.copyBuffer).toBeDefined();
    expect(fs.readFileSync(path.join(target, "vanish.bin")).equals(Buffer.alloc(1024, 0x22))).toBe(true);
    expect(listTempFiles(target)).toEqual([]);
  });
});
