import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyEntry, createCopyEntryState } from "../src/worktree-setup.js";

const EXPECTED_FICLONE_FLAGS =
  fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL;

function errnoError(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("worktree warm-up copy-on-write cloning and fallback", () => {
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
    fs.rmSync(root, { recursive: true, force: true });
  });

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

  it("uses COPYFILE_FICLONE_FORCE | COPYFILE_EXCL fast path, preserves modes, and atomically replaces hard links", () => {
    writeSource("bin/tool.sh", "#!/bin/sh\necho ok\n", 0o755);
    writeSource("readonly.txt", "locked", 0o444);
    const sentinel = path.join(root, "sentinel");
    fs.writeFileSync(sentinel, "original-sentinel");
    fs.mkdirSync(path.join(target, "bin"), { recursive: true });
    fs.linkSync(sentinel, path.join(target, "bin/tool.sh"));

    const calls: Array<{ src: string; dest: string; flags: number | undefined }> = [];
    const copyFileSync = vi.fn((src: string, dest: string, flags?: number) => {
      calls.push({ src, dest, flags });
      // Intentionally write with a different mode to verify post-clone chmod restores exact source mode.
      fs.writeFileSync(dest, fs.readFileSync(src), { flag: "wx", mode: 0o600 });
    });

    const state = createCopyEntryState();
    copyEntry(source, target, "bin/tool.sh", state, { copyFileSync, platform: "linux" });
    copyEntry(source, target, "readonly.txt", state, { copyFileSync, platform: "linux" });

    expect(state.ficloneSupported).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls.every(c => c.flags === EXPECTED_FICLONE_FLAGS)).toBe(true);

    const copiedTool = path.join(target, "bin/tool.sh");
    expect(fs.readFileSync(copiedTool, "utf8")).toBe("#!/bin/sh\necho ok\n");
    expect(fs.lstatSync(copiedTool).mode & 0o777).toBe(0o755);
    expect(fs.lstatSync(copiedTool).nlink).toBe(1);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("original-sentinel");
    expect(fs.lstatSync(sentinel).nlink).toBe(1);

    const copiedReadonly = path.join(target, "readonly.txt");
    expect(fs.readFileSync(copiedReadonly, "utf8")).toBe("locked");
    expect(fs.lstatSync(copiedReadonly).mode & 0o777).toBe(0o444);
    expect(listTempFiles(target)).toEqual([]);
  });

  it.each(["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL"])(
    "circuit-breaks ficlone after first %s and falls back cleanly to O_NOFOLLOW fd copy",
    code => {
      writeSource("dir/a.sh", "alpha", 0o755);
      writeSource("dir/b.txt", "beta", 0o640);
      writeSource("dir/c.ro", "gamma", 0o444);

      const copyFileSync = vi.fn((_src: string, dest: string) => {
        // Leave a partial temp file behind to verify cleanup before fd fallback opens with "wx".
        fs.writeFileSync(dest, "partial");
        throw errnoError(code);
      });

      const state = createCopyEntryState();
      copyEntry(source, target, "dir", state, { copyFileSync, platform: "linux" });

      expect(copyFileSync).toHaveBeenCalledTimes(1);
      expect(state.ficloneSupported).toBe(false);
      expect(fs.readFileSync(path.join(target, "dir/a.sh"), "utf8")).toBe("alpha");
      expect(fs.lstatSync(path.join(target, "dir/a.sh")).mode & 0o777).toBe(0o755);
      expect(fs.readFileSync(path.join(target, "dir/b.txt"), "utf8")).toBe("beta");
      expect(fs.lstatSync(path.join(target, "dir/b.txt")).mode & 0o777).toBe(0o640);
      expect(fs.readFileSync(path.join(target, "dir/c.ro"), "utf8")).toBe("gamma");
      expect(fs.lstatSync(path.join(target, "dir/c.ro")).mode & 0o777).toBe(0o444);
      expect(listTempFiles(target)).toEqual([]);
    }
  );

  it("falls back on per-file EPERM without circuit-breaking and rethrows fatal copy errors", () => {
    writeSource("first.txt", "one");
    writeSource("second.txt", "two");
    const copyFileSync = vi.fn((_src: string, dest: string) => {
      fs.writeFileSync(dest, "partial");
      throw errnoError("EPERM");
    });
    const state = createCopyEntryState();
    copyEntry(source, target, "first.txt", state, { copyFileSync, platform: "linux" });
    expect(state.ficloneSupported).toBe(true);
    expect(fs.readFileSync(path.join(target, "first.txt"), "utf8")).toBe("one");

    const fatalCopy = vi.fn((_src: string, dest: string) => {
      fs.writeFileSync(dest, "partial");
      throw errnoError("ENOSPC");
    });
    expect(() =>
      copyEntry(source, target, "second.txt", state, { copyFileSync: fatalCopy, platform: "linux" })
    ).toThrow(/ENOSPC/);
    expect(fs.existsSync(path.join(target, "second.txt"))).toBe(false);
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
    expect(fs.lstatSync(path.join(target, "big-1.bin")).mode & 0o777).toBe(0o751);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("untouched");
    expect(fs.readFileSync(path.join(target, "small.txt"), "utf8")).toBe("tiny");
    expect(fs.lstatSync(path.join(target, "small.txt")).mode & 0o777).toBe(0o640);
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
    expect(fs.lstatSync(path.join(target, "a.bin")).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(target, "b.bin")).equals(payloadB)).toBe(true);
    expect(fs.lstatSync(path.join(target, "b.bin")).mode & 0o777).toBe(0o640);
    expect(listTempFiles(target)).toEqual([]);
  });

  it("does not invoke macOS clonefile fast path after cross-device EXDEV", () => {
    writeSource("cross.bin", Buffer.alloc(1024, 0x61));
    const copyFileSync = vi.fn(() => {
      throw errnoError("EXDEV");
    });
    const darwinCloneFile = vi.fn(() => true);

    const state = createCopyEntryState();
    copyEntry(source, target, "cross.bin", state, {
      platform: "darwin",
      darwinCloneMinBytes: 512,
      copyFileSync,
      darwinCloneFile,
    });

    expect(copyFileSync).toHaveBeenCalledTimes(1);
    expect(darwinCloneFile).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(target, "cross.bin")).equals(Buffer.alloc(1024, 0x61))).toBe(true);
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
    expect(fs.lstatSync(path.join(target, "multi-2.bin")).mode & 0o777).toBe(0o755);
  });

  it.runIf(process.platform === "darwin")(
    "clones >= 512 KiB files via real APFS /bin/cp -c -P -n with CoW isolation and hardlink safety",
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
      copyEntry(source, target, "cache", state);

      expect(state.ficloneSupported).toBe(false);
      expect(state.darwinCloneSupported).toBe(true);

      const dstBig = path.join(target, "cache/bundle.bin");
      const srcStat = fs.lstatSync(srcBig);
      const dstStat = fs.lstatSync(dstBig);
      expect(dstStat.isFile()).toBe(true);
      expect(dstStat.nlink).toBe(1);
      expect(dstStat.ino).not.toBe(srcStat.ino);
      expect(dstStat.mode & 0o777).toBe(0o755);
      expect(fs.readFileSync(dstBig).equals(payload)).toBe(true);
      expect(fs.readFileSync(sentinel, "utf8")).toBe("keep-me");
      expect(fs.readFileSync(path.join(target, "cache/meta.json"), "utf8")).toBe('{"ok":true}');
      expect(fs.lstatSync(path.join(target, "cache/meta.json")).mode & 0o777).toBe(0o640);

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

  it("refuses TOCTOU source swap, source symlink swap, symlink temp output, hardlink temp output, and size mismatch", () => {
    const outside = path.join(root, "outside");
    fs.writeFileSync(outside, "SECRET");

    // 1. Source replaced with a symlink mid-clone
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

    // 2. Source replaced with a different regular file (new inode, same size) mid-clone
    const src2 = writeSource("swap-inode.txt", "123456");
    expect(() =>
      copyEntry(source, target, "swap-inode.txt", createCopyEntryState(), {
        platform: "linux",
        copyFileSync: (_src, dest) => {
          fs.unlinkSync(src2);
          fs.writeFileSync(src2, "abcdef");
          fs.writeFileSync(dest, "abcdef", { flag: "wx" });
        },
      })
    ).toThrow(/File changed during read/);
    expect(fs.existsSync(path.join(target, "swap-inode.txt"))).toBe(false);
    expect(listTempFiles(target)).toEqual([]);

    // 3. Clone helper creates a symlink at temp (e.g. /bin/cp -c -P on a swapped leaf symlink)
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

    // 4. Clone helper creates a hard link to source instead of an independent CoW inode
    writeSource("temp-hardlink.txt", "same-inode");
    expect(() =>
      copyEntry(source, target, "temp-hardlink.txt", createCopyEntryState(), {
        platform: "linux",
        copyFileSync: (src, dest) => {
          fs.linkSync(src, dest);
        },
      })
    ).toThrow(/Unsafe copy output/);
    expect(fs.existsSync(path.join(target, "temp-hardlink.txt"))).toBe(false);
    expect(listTempFiles(target)).toEqual([]);

    // 5. Clone helper writes a truncated temp file
    writeSource("temp-size.txt", "full-payload");
    expect(() =>
      copyEntry(source, target, "temp-size.txt", createCopyEntryState(), {
        platform: "linux",
        copyFileSync: (_src, dest) => {
          fs.writeFileSync(dest, "short", { flag: "wx" });
        },
      })
    ).toThrow(/Unsafe copy output/);
    expect(fs.existsSync(path.join(target, "temp-size.txt"))).toBe(false);
    expect(listTempFiles(target)).toEqual([]);
  });
});
