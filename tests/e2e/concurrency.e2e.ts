import { randomBytes } from "node:crypto";
import { FrameType } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { digest } from "./support/pattern.ts";
import { startRig, stopRigsAfterEachTest } from "./support/rig.ts";
import { visit } from "./support/visitor.ts";

stopRigsAfterEachTest();

const MAX_STREAMS = 8;

describe("concurrency", () => {
  it("answers the ninth concurrent stream busy and finishes the other eight", async () => {
    const waiting: (() => void)[] = [];
    const rig = await startRig({
      origin: async (_request, response) => {
        await new Promise<void>((release) => waiting.push(release));
        response.writeHead(200).end("late but fine");
      },
    });

    const admitted = Array.from({ length: MAX_STREAMS }, (_, n) =>
      visit(rig.bridge.url, { path: `/held/${n}` }),
    );
    await rig.origin.waitForRequests(MAX_STREAMS);

    const ninth = await rig.visit({ path: "/one-too-many" });

    expect(ninth.status).toBe(503);
    expect(ninth.headers["retry-after"]).toBe("2");
    expect(ninth.body.toString()).toContain("Busy");
    expect(rig.origin.requests).toHaveLength(MAX_STREAMS);
    await rig.cli.waitForLine("the busy warning", (line) => line.includes("rejected a request"));

    waiting.forEach((release) => release());
    const answers = await Promise.all(admitted);
    expect(answers.map((answer) => answer.status)).toEqual(Array(MAX_STREAMS).fill(200));
    expect(answers.every((answer) => answer.body.toString() === "late but fine")).toBe(true);
  });

  it("serves many parallel streams of mixed sizes without crossing their bytes", async () => {
    const workers = 6;
    const requestsPerWorker = 6;
    const rig = await startRig({
      // Both directions are paced to 400 KB/s of protocol time; this keeps the run short.
      speedup: 5,
      origin: (request, response) => {
        if (request.method === "POST") {
          response.writeHead(200).end(digest(request.body));
          return;
        }
        const size = Number(new URL(request.url, "http://origin").searchParams.get("size"));
        response.writeHead(200).end(Buffer.alloc(size, request.url.length % 251));
      },
    });

    const failures: string[] = [];
    await Promise.all(
      Array.from({ length: workers }, async (_, worker) => {
        for (let n = 0; n < requestsPerWorker; n += 1) {
          // At most two workers upload at once, the CLI's cap, and the rest download.
          if (worker < 2) {
            const body = randomBytes(110_000 + n);
            const answer = await visit(rig.bridge.url, { method: "POST", path: "/up", body });
            if (answer.status !== 200 || answer.body.toString() !== digest(body)) {
              failures.push(`upload ${worker}/${n}: ${answer.status}`);
            }
            continue;
          }
          const size = 1000 + ((worker * 31 + n * 7919) % 150_000);
          const path = `/down/${worker}/${n}?size=${size}`;
          const answer = await visit(rig.bridge.url, { path });
          const expected = Buffer.alloc(size, path.length % 251);
          if (answer.status !== 200 || !answer.body.equals(expected)) {
            failures.push(`download ${path}: ${answer.status} ${answer.body.length}`);
          }
        }
      }),
    );

    expect(failures).toEqual([]);
    expect(rig.origin.requests).toHaveLength(workers * requestsPerWorker);
  });

  it("drops redelivered request frames, so the Origin sees each request once", async () => {
    const rig = await startRig({
      origin: (request, response) => {
        response.writeHead(200).end(digest(request.body));
      },
    });
    rig.bridge.faults.duplicateRequestFrames = true;
    const upload = randomBytes(250_000);

    const posted = await rig.visit({ method: "POST", path: "/dup-post", body: upload });
    const fetched = await rig.visit({ path: "/dup-get" });

    const sent = rig.bridge.trace.filter(
      (frame) => frame.direction === "to_cli" && frame.type === FrameType.REQ_HEAD,
    );
    expect(sent).toHaveLength(4);
    expect(posted.status).toBe(200);
    expect(posted.body.toString()).toBe(digest(upload));
    expect(fetched.status).toBe(200);
    expect(rig.origin.requests.map((request) => request.url)).toEqual(["/dup-post", "/dup-get"]);
    await rig.cli.waitForLine("the upload's request line", (line) =>
      line.startsWith("POST /dup-post 200"),
    );
  });
});
