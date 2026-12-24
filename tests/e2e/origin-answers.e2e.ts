import { describe, expect, it } from "vitest";
import { startRig, stopRigsAfterEachTest } from "./support/rig.ts";
import { closed, open } from "./support/visitor.ts";

stopRigsAfterEachTest();

describe("what the Origin answers", () => {
  it("passes an Origin 500 through untouched", async () => {
    const rig = await startRig({
      origin: (_request, response) => {
        response
          .writeHead(500, { "content-type": "text/plain", "x-origin-error": "boom" })
          .end("the origin broke");
      },
    });

    const answer = await rig.visit({ path: "/broken" });

    expect(answer.status).toBe(500);
    expect(answer.headers["x-origin-error"]).toBe("boom");
    expect(answer.body.toString()).toBe("the origin broke");
    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({ status: 500, closeReason: "complete" });
  });

  it("turns an Origin that refuses the connection into the bridge's error page", async () => {
    const rig = await startRig({ originRefuses: true });

    const answer = await rig.visit({ path: "/anything" });

    expect(answer.status).toBe(502);
    expect(answer.body.toString()).toContain("Something went wrong");
    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({ status: 502, closeReason: "cli_error" });
    await rig.cli.waitForLine("the rejection warning", (line) =>
      line.includes("rejected with internal"),
    );
  });

  it("aborts the Visitor's transfer when the Origin dies after sending headers", async () => {
    let die = (): void => undefined;
    const rig = await startRig({
      origin: (_request, response) => {
        response.writeHead(200, { "content-length": "1000" });
        response.write("only a little of it");
        die = () => response.destroy();
      },
    });

    const answer = await open(rig.bridge.url, { path: "/dies" }).response;
    const ended = closed(answer);
    answer.resume();
    // Only now: an Origin that fails before the CLI has published RES_HEAD gets the error page instead.
    die();
    await ended;

    expect(answer.statusCode).toBe(200);
    expect(answer.complete).toBe(false);
    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({ status: 200, closeReason: "cli_error" });
  });

  it("gives an error page, and keeps serving, when the Origin's response head is too big for a frame", async () => {
    const rig = await startRig({
      origin: (request, response) => {
        if (request.url === "/fat-head") response.writeHead(200, { "x-fat": "x".repeat(110_000) });
        else response.writeHead(200);
        response.end("ok");
      },
    });

    const fat = await rig.visit({ path: "/fat-head" });
    const after = await rig.visit({ path: "/fine" });

    expect(fat.status).toBeGreaterThanOrEqual(400);
    expect(fat.body.toString()).toContain("Something went wrong");
    expect(after.status).toBe(200);
  });
});
