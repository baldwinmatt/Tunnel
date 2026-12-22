const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const IPV6 = /\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){3,7}\b/i;

export interface AccessLog {
  /** Names present in the file, in order for W3C and from the first record for JSON. */
  fields: string[];
  rows: Record<string, string>[];
}

/** Standard logging v2 delivers JSON lines here (`edge-logs-stack.ts`); W3C with a `#Fields:` header is also read. */
export function parseAccessLog(text: string): AccessLog {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const header = lines.find((line) => line.startsWith("#Fields:"));
  if (header !== undefined) {
    const fields = header.slice("#Fields:".length).trim().split(/\s+/);
    const rows = lines
      .filter((line) => !line.startsWith("#"))
      .map((line) => {
        const values = line.includes("\t") ? line.split("\t") : line.split(/\s+/);
        return Object.fromEntries(fields.map((field, index) => [field, values[index] ?? ""]));
      });
    return { fields, rows };
  }
  const rows = lines.map((line) => {
    const record = JSON.parse(line) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, String(value)]));
  });
  return { fields: Object.keys(rows[0] ?? {}), rows };
}

/**
 * The first way the log breaks the privacy rule of spec section 9, or `undefined`: only the
 * allow-listed fields, and a URI stem with no query string and no address.
 */
export function checkAccessLog(text: string, allowedFields: readonly string[]): string | undefined {
  let log: AccessLog;
  try {
    log = parseAccessLog(text);
  } catch {
    return "the log object is neither W3C with a #Fields header nor JSON lines";
  }
  if (log.rows.length === 0) return "the log object holds no records";
  const unexpected = log.rows.flatMap((row) =>
    Object.keys(row).filter((field) => !allowedFields.includes(field)),
  );
  if (unexpected.length > 0)
    return `fields outside the allow-list: ${[...new Set(unexpected)].join(", ")}`;
  const missing = allowedFields.filter((field) => !log.fields.includes(field));
  if (missing.length > 0) return `fields missing from the log: ${missing.join(", ")}`;
  for (const row of log.rows) {
    const stem = row["cs-uri-stem"] ?? "";
    if (stem.includes("?")) return "a cs-uri-stem holds a query string";
    if (IPV4.test(stem) || IPV6.test(stem)) return "a cs-uri-stem holds an address";
  }
  return undefined;
}
