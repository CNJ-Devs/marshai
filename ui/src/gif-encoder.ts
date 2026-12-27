// Zero-dependency GIF89a animated encoder for MarshAI Legion Graph replay export.
// Exact palette fast path (<= 255 colors) with 6x6x6 uniform quantization fallback,
// variable-width LSB-first LZW compression, and NETSCAPE2.0 looping.

export interface GifFrameInput {
  rgba: Uint8ClampedArray;
  delayCs: number; // Delay in centiseconds (1/100s)
}

class ByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCap = 65536) {
    this.buf = new Uint8Array(initialCap);
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    let next = this.buf.length;
    while (next < this.len + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
  }

  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  u16(v: number): void {
    this.ensure(2);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >> 8) & 0xff;
  }

  ascii(s: string): void {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i += 1) {
      this.buf[this.len++] = s.charCodeAt(i) & 0xff;
    }
  }

  bytes(arr: Uint8Array): void {
    this.ensure(arr.length);
    this.buf.set(arr, this.len);
    this.len += arr.length;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

interface BuiltPalette {
  palette: Uint8Array;
  colorBits: number;
  transparentIndex: number;
  mapRgba: (rgba: Uint8ClampedArray) => Uint8Array;
}

function buildPalette(frames: readonly GifFrameInput[]): BuiltPalette {
  const exact = new Map<number, number>();
  let overflow = false;

  for (let f = 0; f < frames.length && !overflow; f += 1) {
    const data = frames[f]!.rgba;
    let lastRgb = -1;
    for (let i = 0; i < data.length; i += 4) {
      const rgb = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
      if (rgb === lastRgb) continue;
      lastRgb = rgb;
      if (!exact.has(rgb)) {
        if (exact.size >= 255) {
          overflow = true;
          break;
        }
        exact.set(rgb, exact.size);
      }
    }
  }

  if (!overflow) {
    const count = Math.max(1, exact.size);
    const needed = count + 1; // Reserve 1 slot for transparency if needed.
    const colorBits = Math.max(1, Math.min(8, Math.ceil(Math.log2(Math.max(2, needed)))));
    const tableSize = 1 << colorBits;
    const palette = new Uint8Array(tableSize * 3);
    for (const [rgb, idx] of exact) {
      palette[idx * 3] = (rgb >> 16) & 0xff;
      palette[idx * 3 + 1] = (rgb >> 8) & 0xff;
      palette[idx * 3 + 2] = rgb & 0xff;
    }
    return {
      palette,
      colorBits,
      transparentIndex: count,
      mapRgba(rgba: Uint8ClampedArray): Uint8Array {
        const pixels = new Uint8Array(rgba.length >> 2);
        let lastRgb = -1;
        let lastIdx = 0;
        for (let i = 0, p = 0; i < rgba.length; i += 4, p += 1) {
          const rgb = (rgba[i]! << 16) | (rgba[i + 1]! << 8) | rgba[i + 2]!;
          if (rgb === lastRgb) {
            pixels[p] = lastIdx;
          } else {
            lastRgb = rgb;
            lastIdx = exact.get(rgb) ?? 0;
            pixels[p] = lastIdx;
          }
        }
        return pixels;
      },
    };
  }

  // Fallback: 6x6x6 uniform RGB cube (216 colors) in a 256-entry table.
  const colorBits = 8;
  const tableSize = 256;
  const palette = new Uint8Array(tableSize * 3);
  const levels = [0, 51, 102, 153, 204, 255];
  let idx = 0;
  for (let r = 0; r < 6; r += 1) {
    for (let g = 0; g < 6; g += 1) {
      for (let b = 0; b < 6; b += 1) {
        palette[idx * 3] = levels[r]!;
        palette[idx * 3 + 1] = levels[g]!;
        palette[idx * 3 + 2] = levels[b]!;
        idx += 1;
      }
    }
  }
  const lut = new Uint8Array(256);
  for (let c = 0; c < 256; c += 1) {
    lut[c] = Math.round((c * 5) / 255);
  }
  return {
    palette,
    colorBits,
    transparentIndex: 255,
    mapRgba(rgba: Uint8ClampedArray): Uint8Array {
      const pixels = new Uint8Array(rgba.length >> 2);
      for (let i = 0, p = 0; i < rgba.length; i += 4, p += 1) {
        pixels[p] = lut[rgba[i]!]! * 36 + lut[rgba[i + 1]!]! * 6 + lut[rgba[i + 2]!]!;
      }
      return pixels;
    },
  };
}

function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  const HASH_SIZE = 5003;
  const htab = new Int32Array(HASH_SIZE).fill(-1);
  const codetab = new Int32Array(HASH_SIZE);

  const out: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;
  let codeSize = minCodeSize + 1;
  let maxCode = 1 << codeSize;
  let nextCode = endCode + 1;

  const emit = (code: number) => {
    bitBuf |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      out.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  const resetTable = () => {
    htab.fill(-1);
    nextCode = endCode + 1;
    codeSize = minCodeSize + 1;
    maxCode = 1 << codeSize;
  };

  emit(clearCode);
  if (indices.length === 0) {
    emit(endCode);
    if (bitCount > 0) out.push(bitBuf & 0xff);
    return new Uint8Array(out);
  }

  let prefix = indices[0]!;
  for (let i = 1; i < indices.length; i += 1) {
    const k = indices[i]!;
    const key = (prefix << 8) | k;
    let slot = ((prefix << 4) ^ k) % HASH_SIZE;
    if (slot < 0) slot += HASH_SIZE;
    const step = slot === 0 ? 1 : HASH_SIZE - slot;

    let found = -1;
    while (htab[slot] !== -1) {
      if (htab[slot] === key) {
        found = codetab[slot]!;
        break;
      }
      slot -= step;
      if (slot < 0) slot += HASH_SIZE;
    }

    if (found !== -1) {
      prefix = found;
    } else {
      emit(prefix);
      if (nextCode < 4096) {
        if (nextCode >= maxCode && codeSize < 12) {
          codeSize += 1;
          maxCode = 1 << codeSize;
        }
        htab[slot] = key;
        codetab[slot] = nextCode++;
      } else {
        emit(clearCode);
        resetTable();
      }
      prefix = k;
    }
  }

  emit(prefix);
  emit(endCode);
  if (bitCount > 0) out.push(bitBuf & 0xff);
  return new Uint8Array(out);
}

/**
 * Encodes RGBA animation frames into a looping GIF89a byte array.
 */
export function encodeGif89a(
  frames: readonly GifFrameInput[],
  width: number,
  height: number
): Uint8Array {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid GIF dimensions: ${width}x${height}`);
  }
  if (frames.length === 0) {
    throw new Error("Cannot encode GIF with zero frames.");
  }
  const expectedLen = width * height * 4;
  for (const frame of frames) {
    if (frame.rgba.length !== expectedLen) {
      throw new Error(
        `GIF frame RGBA length mismatch: expected ${expectedLen}, got ${frame.rgba.length}`
      );
    }
  }

  const { palette, colorBits, mapRgba } = buildPalette(frames);
  const w = new ByteWriter(Math.max(4096, width * height));

  // Header
  w.ascii("GIF89a");

  // Logical Screen Descriptor
  w.u16(width);
  w.u16(height);
  const gctPacked = 0x80 | ((colorBits - 1) << 4) | (colorBits - 1);
  w.u8(gctPacked);
  w.u8(0); // bg color index
  w.u8(0); // pixel aspect ratio

  // Global Color Table
  w.bytes(palette);

  // NETSCAPE2.0 Application Extension (infinite loop)
  w.u8(0x21);
  w.u8(0xff);
  w.u8(11);
  w.ascii("NETSCAPE2.0");
  w.u8(3);
  w.u8(1);
  w.u16(0); // loop forever
  w.u8(0);

  const minCodeSize = Math.max(2, colorBits);

  for (const frame of frames) {
    const indices = mapRgba(frame.rgba);
    const delayCs = Math.max(2, Math.min(65535, Math.round(frame.delayCs || 10)));

    // Graphic Control Extension
    w.u8(0x21);
    w.u8(0xf9);
    w.u8(4);
    w.u8(0x04); // disposal method 1 (do not dispose)
    w.u16(delayCs);
    w.u8(0); // no transparent index
    w.u8(0);

    // Image Descriptor
    w.u8(0x2c);
    w.u16(0);
    w.u16(0);
    w.u16(width);
    w.u16(height);
    w.u8(0); // no local color table

    // LZW Image Data sub-blocks
    w.u8(minCodeSize);
    const compressed = lzwEncode(indices, minCodeSize);
    for (let offset = 0; offset < compressed.length; offset += 255) {
      const end = Math.min(offset + 255, compressed.length);
      const chunkLen = end - offset;
      w.u8(chunkLen);
      w.bytes(compressed.subarray(offset, end));
    }
    w.u8(0); // block terminator
  }

  // GIF Trailer
  w.u8(0x3b);
  return w.finish();
}
