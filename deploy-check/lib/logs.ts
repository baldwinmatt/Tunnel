export interface LogMarkers {
  /** Sent in the URI stem: proves the request reached the log being searched. */
  stem: string;
  /** Sent only in the query string: must never appear. */
  query: string;
  /** The stem must occur more often than this, for logs that other traffic also writes to. */
  stemCountAbove?: number;
}

export type LogVerdict =
  { status: "PASS" | "FAIL"; reason: string } | { status: "PENDING"; reason: string };

export function classifyLogSearch(texts: readonly string[], marks: LogMarkers): LogVerdict {
  const all = texts.join("\n");
  if (all.includes(marks.query)) return { status: "FAIL", reason: "the query string was logged" };
  const stemCount = all.split(marks.stem).length - 1;
  if (stemCount <= (marks.stemCountAbove ?? 0)) {
    return {
      status: "PENDING",
      reason: "the request is not in the log yet, so absence proves nothing",
    };
  }
  return { status: "PASS", reason: "request logged without its query string" };
}
