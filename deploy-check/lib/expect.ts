export interface Reply {
  status: number;
  /** In wire order, so repeated headers such as `set-cookie` stay separate. */
  headers: [name: string, value: string][];
  body: string;
  bytes: number;
  elapsedMs: number;
}

export interface Expectation {
  status?: number | number[];
  headers?: Record<string, string | RegExp>;
  headersAbsent?: string[];
  bodyIncludes?: string;
}

export function headerValues(reply: Reply, name: string): string[] {
  const wanted = name.toLowerCase();
  return reply.headers.filter(([key]) => key.toLowerCase() === wanted).map(([, value]) => value);
}

/** The first way the reply misses the expectation, or `undefined` when it meets it. */
export function matchReply(reply: Reply, expected: Expectation): string | undefined {
  if (expected.status !== undefined) {
    const allowed = [expected.status].flat();
    if (!allowed.includes(reply.status)) {
      return `status ${reply.status}, expected ${allowed.join(" or ")}`;
    }
  }
  for (const [name, wanted] of Object.entries(expected.headers ?? {})) {
    const [actual] = headerValues(reply, name);
    if (actual === undefined) return `header ${name} is missing`;
    const matches = typeof wanted === "string" ? actual === wanted : wanted.test(actual);
    if (!matches) {
      const wantedText = typeof wanted === "string" ? `"${wanted}"` : String(wanted);
      return `header ${name} is "${actual}", expected ${wantedText}`;
    }
    return `header ${name} is "${actual}", expected ${JSON.stringify(wanted)}`.replace(/\{\}$/, "");
  }
  for (const name of expected.headersAbsent ?? []) {
    if (headerValues(reply, name).length > 0) return `header ${name} is present`;
  }
  if (expected.bodyIncludes !== undefined && !reply.body.includes(expected.bodyIncludes)) {
    return `body lacks "${expected.bodyIncludes}"`;
  }
  return undefined;
}
