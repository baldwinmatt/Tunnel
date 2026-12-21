import { CodecError } from "./errors.ts";

/**
 * Minimal CBOR (RFC 8949) covering what heads use: unsigned ints, text,
 * arrays and maps, all definite-length and shortest-form. Reading also skips
 * any other item so unknown head keys can be ignored.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const MAJOR_UINT = 0;
const MAJOR_NEGINT = 1;
const MAJOR_BYTES = 2;
const MAJOR_TEXT = 3;
const MAJOR_ARRAY = 4;
const MAJOR_MAP = 5;
const MAJOR_TAG = 6;
const MAJOR_SIMPLE = 7;

const MAX_SKIP_DEPTH = 16;

export class CborWriter {
  private readonly chunks: Uint8Array[] = [];

  uint(value: number): this {
    return this.item(MAJOR_UINT, value);
  }

  text(value: string): this {
    const bytes = textEncoder.encode(value);
    this.item(MAJOR_TEXT, bytes.length);
    this.chunks.push(bytes);
    return this;
  }

  arrayHeader(length: number): this {
    return this.item(MAJOR_ARRAY, length);
  }

  mapHeader(length: number): this {
    return this.item(MAJOR_MAP, length);
  }

  finish(): Uint8Array {
    const total = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  private item(major: number, argument: number): this {
    if (!Number.isSafeInteger(argument) || argument < 0 || argument > 0xffff_ffff) {
      throw new RangeError(`CBOR argument out of range: ${argument}`);
    }
    const lead = major << 5;
    if (argument < 24) {
      this.chunks.push(Uint8Array.of(lead | argument));
    } else if (argument <= 0xff) {
      this.chunks.push(Uint8Array.of(lead | 24, argument));
    } else if (argument <= 0xffff) {
      this.chunks.push(Uint8Array.of(lead | 25, argument >>> 8, argument & 0xff));
    } else {
      const bytes = new Uint8Array(5);
      bytes[0] = lead | 26;
      new DataView(bytes.buffer).setUint32(1, argument);
      this.chunks.push(bytes);
    }
    return this;
  }
}

export class CborReader {
  private offset = 0;
  private readonly view: DataView;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  mapHeader(): number {
    return this.expectMajor(MAJOR_MAP, "map");
  }

  arrayHeader(): number {
    return this.expectMajor(MAJOR_ARRAY, "array");
  }

  uint(): number {
    return this.expectMajor(MAJOR_UINT, "unsigned integer");
  }

  text(): string {
    const length = this.expectMajor(MAJOR_TEXT, "text");
    const bytes = this.take(length);
    try {
      return textDecoder.decode(bytes);
    } catch {
      throw badHead("text is not valid UTF-8");
    }
  }

  skip(depth = 0): void {
    if (depth > MAX_SKIP_DEPTH) throw badHead("nesting too deep");
    const { major, argument, additional } = this.readLead();
    switch (major) {
      case MAJOR_UINT:
      case MAJOR_NEGINT:
        return;
      case MAJOR_BYTES:
      case MAJOR_TEXT:
        this.take(argument);
        return;
      case MAJOR_ARRAY:
        for (let index = 0; index < argument; index++) this.skip(depth + 1);
        return;
      case MAJOR_MAP:
        for (let index = 0; index < argument * 2; index++) this.skip(depth + 1);
        return;
      case MAJOR_TAG:
        this.skip(depth + 1);
        return;
      case MAJOR_SIMPLE:
        if (additional === 31) throw badHead("break outside an indefinite item");
        return;
    }
  }

  expectEnd(): void {
    if (this.offset !== this.bytes.length) throw badHead("trailing bytes after head");
  }

  private expectMajor(expected: number, label: string): number {
    const { major, argument } = this.readLead();
    if (major !== expected) throw badHead(`expected ${label}`);
    return argument;
  }

  private readLead(): { major: number; argument: number; additional: number } {
    const lead = this.take(1)[0]!;
    const major = lead >> 5;
    const additional = lead & 0x1f;
    if (additional < 24) return { major, argument: additional, additional };
    if (additional === 31) throw badHead("indefinite length is not supported");
    if (major === MAJOR_SIMPLE) {
      // Floats carry their width in the additional info, not an argument.
      const floatWidth = { 25: 2, 26: 4, 27: 8 }[additional];
      if (floatWidth !== undefined) {
        this.take(floatWidth);
        return { major, argument: 0, additional };
      }
      if (additional === 24) {
        this.take(1);
        return { major, argument: 0, additional };
      }
      throw badHead("reserved CBOR encoding");
    }
    switch (additional) {
      case 24:
        return { major, argument: this.take(1)[0]!, additional };
      case 25:
        return { major, argument: this.viewAt(2).getUint16(0), additional };
      case 26:
        return { major, argument: this.viewAt(4).getUint32(0), additional };
      case 27:
        return { major, argument: Number(this.viewAt(8).getBigUint64(0)), additional };
      default:
        throw badHead("reserved CBOR encoding");
    }
  }

  private viewAt(length: number): DataView {
    const start = this.offset;
    this.take(length);
    return new DataView(this.view.buffer, this.view.byteOffset + start, length);
  }

  private take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw badHead("truncated CBOR");
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }
}

function badHead(message: string): CodecError {
  return new CodecError("bad_head", message);
}
