import { describe, expect, it } from "vitest";
import { checkAccessLog, parseAccessLog } from "../lib/access-log.ts";

const fields = ["timestamp", "cs-method", "cs-uri-stem", "sc-status"];
const record = (stem: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    timestamp: "1",
    "cs-method": "GET",
    "cs-uri-stem": stem,
    "sc-status": 200,
    ...extra,
  });

describe("checkAccessLog", () => {
  it("accepts JSON records with exactly the allow-listed fields", () => {
    expect(
      checkAccessLog([record("/echo"), record("/_tunnel/grant")].join("\n"), fields),
    ).toBeUndefined();
  });

  it("accepts a W3C file whose #Fields header matches", () => {
    const text = `#Version: 1.0\n#Fields: ${fields.join(" ")}\n1\tGET\t/echo\t200\n`;
    expect(parseAccessLog(text).rows[0]).toMatchObject({ "cs-uri-stem": "/echo" });
    expect(checkAccessLog(text, fields)).toBeUndefined();
  });

  it("names a field outside the allow-list", () => {
    expect(checkAccessLog(record("/", { "c-ip": "x" }), fields)).toMatch(
      /outside the allow-list: c-ip/,
    );
  });

  it("names a field the log lacks", () => {
    expect(checkAccessLog(record("/"), [...fields, "time-taken"])).toMatch(/missing.*time-taken/);
  });

  it("refuses a query string in a stem", () => {
    expect(checkAccessLog(record("/a?b=1"), fields)).toMatch(/query string/);
  });

  it.each(["/203.0.113.7/x", "/2001:db8:0:0:1:2:3:4"])(
    "refuses an address in the stem %s",
    (stem) => {
      expect(checkAccessLog(record(stem), fields)).toMatch(/address/);
    },
  );

  it("does not take a version-like path for an address", () => {
    expect(checkAccessLog(record("/v1.2/items"), fields)).toBeUndefined();
  });

  it("reports a line that is not JSON without echoing it", () => {
    expect(checkAccessLog("not json at all secret-value", fields)).toBe(
      "the log object is neither W3C with a #Fields header nor JSON lines",
    );
  });

  it("refuses an empty object", () => {
    expect(checkAccessLog("", fields)).toMatch(/no records/);
  });
});
