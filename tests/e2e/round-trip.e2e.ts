import { describe, expect, it } from "vitest";
import { stopRigsAfterEachTest, startRig } from "./support/rig.ts";

stopRigsAfterEachTest();

describe("a plain request", () => {
  it("carries a GET to the Origin and its answer back, with the identity headers", async () => {
    const rig = await startRig({
      origin: (_request, response) => {
        response
          .writeHead(200, { "content-type": "text/plain", "x-from-origin": "yes" })
          .end("hello from the origin");
      },
    });

    const answer = await rig.visit({
      path: "/hello?token=abc&next=https://x.example.test/y",
      headers: { accept: "text/plain", "x-tunnel-user": "Visitor@Example.test" },
    });

    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe("text/plain");
    expect(answer.headers["x-from-origin"]).toBe("yes");
    expect(answer.body.toString()).toBe("hello from the origin");
    expect(answer.complete).toBe(true);

    const seen = rig.origin.requests[0]!;
    expect(seen.method).toBe("GET");
    expect(seen.url).toBe("/hello?token=abc&next=https://x.example.test/y");
    expect(seen.headers["host"]).toBe(`${rig.name}.t.example.test`);
    expect(seen.headers["x-forwarded-host"]).toBe(`${rig.name}.t.example.test`);
    expect(seen.headers["x-forwarded-proto"]).toBe("https");
    expect(seen.headers["x-tunnel-user"]).toBe("Visitor@Example.test");
    expect(seen.headers["x-tunnel-request-id"]).toMatch(/^[0-9a-f]{16}$/);
    expect(seen.headers["x-tunnel-ingress"]).toBeUndefined();
    expect(seen.headers["accept-encoding"]).toBeUndefined();

    const logged = await rig.bridge.waitForLog("the stream log", (line) => line.event === "stream");
    expect(logged).toMatchObject({ status: 200, closeReason: "complete" });
    await rig.cli.waitForLine("the request line", (line) => line.startsWith("GET /hello 200 "));
  });

  it("keeps cookies and repeated headers as the bridge and CLI define them", async () => {
    const rig = await startRig({
      origin: (_request, response) => {
        response.writeHead(200, [
          ["set-cookie", "kept=1; Path=/; HttpOnly"],
          ["set-cookie", "dropped=1; Domain=example.test"],
          ["set-cookie", "__Host-tunnel-session=x"],
          ["x-repeated", "one"],
          ["x-repeated", "two"],
        ]);
        response.end("ok");
      },
    });

    const answer = await rig.visit({ path: "/cookies", headers: { cookie: "a=1; b=2" } });

    expect(rig.origin.requests[0]!.headers["cookie"]).toBe("a=1; b=2");
    expect(answer.headers["set-cookie"]).toEqual(["kept=1; Path=/; HttpOnly"]);
    expect(answer.headers["x-repeated"]).toBe("one, two");
  });

  it("answers HEAD and bodiless statuses without inventing a body", async () => {
    const rig = await startRig({
      origin: (request, response) => {
        if (request.url === "/nothing") response.writeHead(204).end();
        else response.writeHead(200, { "content-length": "5" }).end();
      },
    });

    const head = await rig.visit({ method: "HEAD", path: "/headed" });
    const nothing = await rig.visit({ path: "/nothing" });

    expect([head.status, head.headers["content-length"], head.body.length]).toEqual([200, "5", 0]);
    expect([nothing.status, nothing.body.length]).toEqual([204, 0]);
  });

  it("clears its presence and exits cleanly on Ctrl-C", async () => {
    const rig = await startRig();
    const held = rig.cli.generation();

    await rig.cli.interrupt();

    expect(rig.cli.lines).toContain(`REGISTRY cleared ${held}`);
    expect(rig.cli.lines.at(-1)).toBe("exit: Ok(Shutdown)");
  });
});
