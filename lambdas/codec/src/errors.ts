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
