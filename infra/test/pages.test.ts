import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PAGES_DIR = fileURLToPath(new URL("../../pages/", import.meta.url));

/** `index.html` is the apex page; the rest are the objects the bridge reads by name. */
const PAGE_FILES = [
  "index.html",
  "nothing-serving.html",
  "busy.html",
  "timeout.html",
  "update-cli.html",
  "error.html",
];

const read = (name: string) => readFileSync(`${PAGES_DIR}${name}`, "utf8");

describe("static pages", () => {
  it("ships every page the Edge and the bridge serve", () => {
    const shipped = readdirSync(PAGES_DIR).filter((name) => name.endsWith(".html"));
    expect(shipped.sort()).toEqual([...PAGE_FILES].sort());
  });

  it.each(PAGE_FILES)("%s is accessible plain HTML with no scripts or third parties", (name) => {
    const html = read(name);
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('<html lang="en">');
    expect(html).toMatch(/<title>[^<]+<\/title>/);
    expect(html).toMatch(/<h1>[^<]+<\/h1>/);
    expect(html).toContain('name="viewport"');
    expect(html).not.toMatch(/<script|<iframe|<img|<form|\son\w+=/i);
    expect(html.match(/(?:href|src)="[^"]*"/g)).toEqual(['href="/_tunnel/assets/style.css"']);
  });

  it.each(PAGE_FILES)("%s holds no request id, email, domain or account value", (name) => {
    const html = read(name);
    expect(html).not.toMatch(/@|https?:|request.?id|\{\{|\$\{|\b\d{12}\b/i);
  });

  it("answers the same way for every not-active case", () => {
    expect(read("index.html").replace(/\s+/g, " ")).toBe(
      read("nothing-serving.html").replace(/\s+/g, " "),
    );
  });

  it("serves the one stylesheet from the shared assets path with no external imports", () => {
    const css = readFileSync(`${PAGES_DIR}_tunnel/assets/style.css`, "utf8");
    expect(css).not.toMatch(/@import|url\(/i);
  });
});
