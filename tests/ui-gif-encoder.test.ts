import { describe, expect, it } from "vitest";
import { encodeGif89a } from "../ui/src/gif-encoder.js";

function makeSolidFrame(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = 255;
  }
  return rgba;
}

describe("encodeGif89a", () => {
  it("encodes valid GIF89a header, trailer, and NETSCAPE2.0 loop for multi-frame animations", () => {
    const w = 16;
    const h = 12;
    const frames = [
      { rgba: makeSolidFrame(w, h, 15, 17, 23), delayCs: 20 },
      { rgba: makeSolidFrame(w, h, 129, 140, 248), delayCs: 20 },
      { rgba: makeSolidFrame(w, h, 52, 211, 153), delayCs: 30 },
    ];
    const bytes = encodeGif89a(frames, w, h);

    // Header "GIF89a"
    expect(String.fromCharCode(...bytes.slice(0, 6))).toBe("GIF89a");
    // Logical screen dimensions (little endian)
    expect(bytes[6]! | (bytes[7]! << 8)).toBe(w);
    expect(bytes[8]! | (bytes[9]! << 8)).toBe(h);
    // Trailer 0x3b
    expect(bytes[bytes.length - 1]).toBe(0x3b);
    // Loop extension present
    const ascii = Buffer.from(bytes).toString("latin1");
    expect(ascii).toContain("NETSCAPE2.0");
  });

  it("falls back to uniform 6x6x6 quantization when frames exceed 255 distinct colors", () => {
    const w = 32;
    const h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      rgba[i * 4] = (i * 7) % 256;
      rgba[i * 4 + 1] = (i * 13) % 256;
      rgba[i * 4 + 2] = (i * 29) % 256;
      rgba[i * 4 + 3] = 255;
    }
    const bytes = encodeGif89a([{ rgba, delayCs: 10 }], w, h);
    expect(String.fromCharCode(...bytes.slice(0, 6))).toBe("GIF89a");
    expect(bytes[bytes.length - 1]).toBe(0x3b);
    expect(bytes.length).toBeGreaterThan(800);
  });

  it("rejects invalid dimensions and empty frames", () => {
    expect(() => encodeGif89a([], 8, 8)).toThrow(/zero frames/i);
    expect(() => encodeGif89a([{ rgba: new Uint8ClampedArray(16), delayCs: 10 }], 0, 4)).toThrow(
      /Invalid GIF dimensions/
    );
    expect(() => encodeGif89a([{ rgba: new Uint8ClampedArray(4), delayCs: 10 }], 4, 4)).toThrow(
      /length mismatch/
    );
  });
});
