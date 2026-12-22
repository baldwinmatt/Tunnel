const MIN_SECRET_LENGTH = 6;

/** Shapes that carry a credential whatever its value. */
const SECRET_SHAPES: RegExp[] = [
  /(__Host-tunnel-(?:session|nonce)=)[^;\s]+/g,
  /(authorization:\s*(?:bearer|basic)\s+)\S+/gi,
  /([?&](?:g|grant|token|code|X-Amz-[A-Za-z-]+)=)[^&\s]+/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}\b/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
];

/** Applied to every line that reaches the terminal or a results file. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH) out = out.split(secret).join("[redacted]");
  }
  for (const shape of SECRET_SHAPES) {
    out = out.replace(shape, (...match) => {
      const prefix = typeof match[1] === "string" ? match[1] : "";
      return `${prefix}[redacted]`;
    });
  }
  return out;
}
