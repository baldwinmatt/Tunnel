export type CodecErrorCode = "truncated_frame" | "too_large" | "bad_head" | "bad_ack" | "bad_frame";

export class CodecError extends Error {
  constructor(
    readonly code: CodecErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CodecError";
  }
}

export function badHead(message: string): CodecError {
  return new CodecError("bad_head", message);
}

export function isU32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}
