import { badHead, isU32 } from "./errors.ts";

const textEncoder = new TextEncoder();
// ignoreBOM keeps a leading U+FEFF as data; the default would strip it and break byte-exact round trips.
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const MAJOR_UINT = 0;
const MAJOR_NEGINT = 1;
const MAJOR_BYTES = 2;
const MAJOR_TEXT = 3;
const MAJOR_ARRAY = 4;
const MAJOR_MAP = 5;
const MAJOR_TAG = 6;
const MAJOR_SIMPLE = 7;

const MAX_SKIP_DEPTH = 16;

/** Writes the subset heads need (uint, text, array, map) in definite, shortest form. */
export class CborWriter {
  private readonly chunks: Uint8Array[] = [];

  uint(value: number): this {
    return this.writeHeader(MAJOR_UINT, value);
  }

  text(value: string): this {
    const bytes = textEncoder.encode(value);
    this.writeHeader(MAJOR_TEXT, bytes.length);
    this.chunks.push(bytes);
    return this;
  }

  arrayHeader(length: number): this {
    return this.writeHeader(MAJOR_ARRAY, length);
  }

  mapHeader(length: number): this {
    return this.writeHeader(MAJOR_MAP, length);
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

  private writeHeader(major: number, argument: number): this {
    if (!isU32(argument)) {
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

/** Reads that subset, and skips any other item so unknown head keys can be ignored. */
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
    const bytes = this.consume(length);
    try {
      return textDecoder.decode(bytes);
    } catch {
      throw badHead("text is not valid UTF-8");
    }
  }

  skip(depth = 0): void {
    if (depth > MAX_SKIP_DEPTH) throw badHead("nesting too deep");
    const { major, argument } = this.readLead();
    switch (major) {
      case MAJOR_UINT:
      case MAJOR_NEGINT:
        return;
      case MAJOR_BYTES:
      case MAJOR_TEXT:
        this.consume(argument);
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

  private readLead(): { major: number; argument: number } {
    const lead = this.consume(1)[0]!;
    const major = lead >> 5;
    const additional = lead & 0x1f;
    if (additional < 24) return { major, argument: additional };
    if (additional === 31) throw badHead("indefinite length is not supported");
    if (major === MAJOR_SIMPLE) {
      // Simple values and floats carry no argument; the additional info only sets how many bytes follow.
      const trailingBytes = { 24: 1, 25: 2, 26: 4, 27: 8 }[additional];
      if (trailingBytes === undefined) throw badHead("reserved CBOR encoding");
      this.consume(trailingBytes);
      return { major, argument: 0 };
    }
    switch (additional) {
      case 24:
        return { major, argument: this.consume(1)[0]! };
      case 25:
        return { major, argument: this.viewOfNext(2).getUint16(0) };
      case 26:
        return { major, argument: this.viewOfNext(4).getUint32(0) };
      case 27: {
        const argument = this.viewOfNext(8).getBigUint64(0);
        if (argument > BigInt(Number.MAX_SAFE_INTEGER)) throw badHead("integer too large");
        return { major, argument: Number(argument) };
      }
      default:
        throw badHead("reserved CBOR encoding");
    }
  }

  private viewOfNext(length: number): DataView {
    const bytes = this.consume(length);
    return new DataView(bytes.buffer, bytes.byteOffset, length);
  }

  private consume(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw badHead("truncated CBOR");
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }
}
