import { BatchGetItemCommand } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDynamoRegistry } from "../src/dynamo-registry.ts";
import { createLambdaSink } from "../src/lambda-sink.ts";
import { createMqttTransport, presignIotUrl, type MqttClientLike } from "../src/mqtt-transport.ts";
import { PAGE_LOAD_TIMEOUT_MS } from "../src/limits.ts";
import { createPageStore } from "../src/pages.ts";
import { createBucketPageLoader } from "../src/s3-pages.ts";
import { createSecretsLoader } from "../src/secrets-manager.ts";
import { ManualScheduler } from "./support/scheduler.ts";

describe("DynamoDB registry", () => {
  const tunnelItem = {
    pk: { S: "TUNNEL#demo" },
    visitors: { SS: ["a@example.test"] },
    generation: { S: "g1" },
    state: { S: "ready" },
    leaseExpiresAt: { N: "1800000090" },
    protocolVersion: { N: "1" },
  };

  it("reads the Tunnel item and the KILL item with one strongly consistent BatchGetItem of exactly those keys", async () => {
    const send = vi.fn().mockResolvedValue({ Responses: { "table-x": [tunnelItem] } });
    const { tunnel, killed } = await createDynamoRegistry({ send }, "table-x").read("demo");

    const command = send.mock.calls[0]![0] as BatchGetItemCommand;
    expect(command).toBeInstanceOf(BatchGetItemCommand);
    expect(command.input).toEqual({
      RequestItems: {
        "table-x": {
          Keys: [{ pk: { S: "TUNNEL#demo" } }, { pk: { S: "KILL" } }],
          ConsistentRead: true,
        },
      },
    });
    expect(killed).toBe(false);
    expect(tunnel).toEqual({
      visitors: new Set(["a@example.test"]),
      generation: "g1",
      state: "ready",
      leaseExpiresAt: 1_800_000_090,
      protocolVersion: 1,
    });
  });

  it("reports the kill flag whenever the KILL item is returned, whatever else is", async () => {
    const send = vi
      .fn()
      .mockResolvedValue({ Responses: { "table-x": [{ pk: { S: "KILL" } }, tunnelItem] } });
    const read = await createDynamoRegistry({ send }, "table-x").read("demo");
    expect(read.killed).toBe(true);
    expect(read.tunnel?.generation).toBe("g1");

    const alone = vi.fn().mockResolvedValue({ Responses: { "table-x": [{ pk: { S: "KILL" } }] } });
    expect(await createDynamoRegistry({ send: alone }, "table-x").read("demo")).toEqual({
      tunnel: undefined,
      killed: true,
    });
  });

  it("returns no presence fields for a claimed but idle Tunnel and undefined for an unclaimed name", async () => {
    const idle = createDynamoRegistry(
      {
        send: vi.fn().mockResolvedValue({ Responses: { t: [{ pk: { S: "TUNNEL#demo" } }] } }),
      },
      "t",
    );
    expect(await idle.read("demo")).toEqual({ tunnel: { visitors: new Set() }, killed: false });
    const missing = createDynamoRegistry(
      { send: vi.fn().mockResolvedValue({ Responses: { t: [] } }) },
      "t",
    );
    expect(await missing.read("demo")).toEqual({ tunnel: undefined, killed: false });
  });

  it("fails rather than report no kill flag when DynamoDB leaves a key unprocessed", async () => {
    const send = vi.fn().mockResolvedValue({
      Responses: { t: [tunnelItem] },
      UnprocessedKeys: { t: { Keys: [{ pk: { S: "KILL" } }] } },
    });
    await expect(createDynamoRegistry({ send }, "t").read("demo")).rejects.toThrow();
  });
});

describe("secrets loader", () => {
  const secretOutput = (value: object) => ({ SecretString: JSON.stringify(value) });

  it("parses current and previous, treating a missing previous as none", async () => {
    const send = vi.fn().mockResolvedValue(secretOutput({ current: "c".repeat(40) }));
    const load = createSecretsLoader({ send }, "arn:x", new ManualScheduler());
    expect(await load()).toEqual({ current: "c".repeat(40) });
    expect((send.mock.calls[0]![0] as GetSecretValueCommand).input).toEqual({ SecretId: "arn:x" });
  });

  it("caches for a few minutes, then reads again so a rotation reaches warm environments", async () => {
    const scheduler = new ManualScheduler();
    const send = vi.fn().mockResolvedValue(secretOutput({ current: "c".repeat(40), previous: "" }));
    const load = createSecretsLoader({ send }, "arn:x", scheduler);
    await load();
    await load();
    expect(send).toHaveBeenCalledTimes(1);
    scheduler.advanceTo(scheduler.now() + 5 * 60 * 1000);
    await load();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("fails when the secret has no current value", async () => {
    const send = vi.fn().mockResolvedValue(secretOutput({ previous: "x" }));
    await expect(createSecretsLoader({ send }, "arn:x", new ManualScheduler())()).rejects.toThrow();
  });
});

describe("page loading", () => {
  it("loads each page once per cold start and falls back to placeholders for missing ones", async () => {
    const send = vi.fn(async (command: GetObjectCommand) => {
      if (command.input.Key === "nothing-serving.html") {
        return { Body: { transformToString: async () => "<p>real offline</p>" } };
      }
      throw new Error("NoSuchKey");
    });
    const pages = createPageStore(
      createBucketPageLoader({ send } as never, "pages-bucket"),
      new ManualScheduler(),
    );
    expect(await pages.get("offline")).toBe("<p>real offline</p>");
    expect(await pages.get("busy")).toContain("Busy");
    await pages.get("offline");
    expect(send).toHaveBeenCalledTimes(5);
    expect((send.mock.calls[0]![0] as GetObjectCommand).input.Bucket).toBe("pages-bucket");
  });
});

describe("a pages bucket that does not answer", () => {
  it("serves the placeholder once the load times out, and does not retry", async () => {
    const scheduler = new ManualScheduler();
    const loadPages = vi.fn(() => new Promise<never>(() => undefined));
    const pages = createPageStore(loadPages, scheduler);

    const busy = pages.get("busy");
    scheduler.advanceTo(scheduler.now() + PAGE_LOAD_TIMEOUT_MS);
    scheduler.runDue();

    expect(await busy).toContain("Busy");
    expect(await pages.get("offline")).toContain("Not Active");
    expect(loadPages).toHaveBeenCalledTimes(1);
  });

  it("leaves no timer behind once the load answers", async () => {
    const scheduler = new ManualScheduler();
    const pages = createPageStore(() => Promise.resolve({ busy: "real" }), scheduler);

    expect(await pages.get("busy")).toBe("real");
    expect(scheduler.pendingTimers()).toBe(0);
  });
});

describe("missing page objects", () => {
  it.each([
    ["NoSuchKey", 404],
    ["AccessDenied", 403],
  ])("uses the placeholder when S3 answers %s", async (name, status) => {
    const send = vi.fn(async (_command: GetObjectCommand) => {
      throw Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
    });
    const pages = createPageStore(
      createBucketPageLoader({ send } as never, "b"),
      new ManualScheduler(),
    );
    expect(await pages.get("offline")).toContain("Not Active");
    expect(await pages.get("busy")).toContain("Busy");
  });
});

describe("page object names", () => {
  it("reads the object names the pages bucket ships", async () => {
    const send = vi.fn(async (_command: GetObjectCommand) => ({
      Body: { transformToString: async () => "x" },
    }));
    await createBucketPageLoader({ send } as never, "b")();
    const keys = send.mock.calls.map(([command]) => (command as GetObjectCommand).input.Key).sort();
    expect(keys).toEqual(
      ["nothing-serving.html", "busy.html", "timeout.html", "update-cli.html", "error.html"].sort(),
    );
  });

  it("maps each logical page to its object", async () => {
    const loaded = await createBucketPageLoader(
      {
        send: async (command: GetObjectCommand) => ({
          Body: { transformToString: async () => String(command.input.Key) },
        }),
      } as never,
      "b",
    )();
    expect(loaded).toEqual({
      offline: "nothing-serving.html",
      busy: "busy.html",
      timeout: "timeout.html",
      update: "update-cli.html",
      error: "error.html",
    });
  });
});

describe("MQTT transport", () => {
  const credentials = async () => ({
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret/key+example",
    sessionToken: "token+with/special==",
  });
  const now = () => new Date("2026-01-02T03:04:05Z");

  it("presigns a wss URL with the session token appended after the signature", async () => {
    const url = new URL(
      await presignIotUrl({ endpoint: "iot.example.test", region: "r-1", credentials, now }),
    );
    expect(url.protocol).toBe("wss:");
    expect(url.host).toBe("iot.example.test");
    expect(url.pathname).toBe("/mqtt");
    expect(url.searchParams.get("X-Amz-Credential")).toBe(
      "AKIDEXAMPLE/20260102/r-1/iotdevicegateway/aws4_request",
    );
    expect(url.searchParams.get("X-Amz-Date")).toBe("20260102T030405Z");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("token+with/special==");
    const names = [...url.searchParams.keys()];
    expect(names.at(-1)).toBe("X-Amz-Security-Token");
    expect(names.indexOf("X-Amz-Signature")).toBeLessThan(names.indexOf("X-Amz-Security-Token"));
    expect(url.search).not.toContain("X-Amz-SignedHeaders=host;");
  });

  function stubClient() {
    const handlers: Record<string, (...args: never[]) => void> = {};
    const client = {
      connected: true,
      on: vi.fn((event: string, handler: (...args: never[]) => void) => {
        handlers[event] = handler;
      }),
      publishAsync: vi.fn().mockResolvedValue(undefined),
      subscribeAsync: vi.fn().mockResolvedValue(undefined),
      unsubscribeAsync: vi.fn().mockResolvedValue(undefined),
      endAsync: vi.fn().mockResolvedValue(undefined),
    };
    return { client: client as unknown as MqttClientLike, handlers, mocks: client };
  }

  it("connects with a clean MQTT 3.1.1 session and the given client id, then publishes and routes at QoS 1", async () => {
    const { client, handlers, mocks } = stubClient();
    const connect = vi.fn().mockResolvedValue(client);
    const transport = await createMqttTransport({
      endpoint: "iot.example.test",
      region: "r-1",
      credentials,
      clientId: "br_abc",
      now,
      connect,
    });
    expect(connect.mock.calls[0]![1]).toMatchObject({
      clientId: "br_abc",
      protocolVersion: 4,
      clean: true,
      reconnectPeriod: 0,
    });

    const listener = { onMessage: vi.fn(), onLost: vi.fn() };
    const unsubscribe = await transport.subscribe("t/v1/demo/s/aa", listener);
    expect(mocks.subscribeAsync).toHaveBeenCalledWith("t/v1/demo/s/aa", { qos: 1 });
    (handlers.message as (t: string, p: Uint8Array) => void)("t/v1/demo/s/aa", new Uint8Array([1]));
    (handlers.message as (t: string, p: Uint8Array) => void)(
      "t/v1/demo/s/other",
      new Uint8Array([2]),
    );
    expect(listener.onMessage).toHaveBeenCalledTimes(1);

    await transport.publish("t/v1/demo/g/g/req", new Uint8Array([9]));
    expect(mocks.publishAsync).toHaveBeenCalledWith("t/v1/demo/g/g/req", Buffer.from([9]), {
      qos: 1,
    });

    await unsubscribe();
    expect(mocks.unsubscribeAsync).toHaveBeenCalledWith("t/v1/demo/s/aa");
    await transport.close();
    expect(mocks.endAsync).toHaveBeenCalledWith(true);
  });

  it("tells every subscriber, and reports itself disconnected, when the connection closes", async () => {
    const { client, handlers } = stubClient();
    const transport = await createMqttTransport({
      endpoint: "iot.example.test",
      region: "r-1",
      credentials,
      clientId: "br_abc",
      now,
      connect: vi.fn().mockResolvedValue(client),
    });
    const listener = { onMessage: vi.fn(), onLost: vi.fn() };
    await transport.subscribe("t/v1/demo/s/aa", listener);
    expect(transport.isConnected()).toBe(true);
    (handlers.close as () => void)();
    expect(listener.onLost).toHaveBeenCalledTimes(1);
    expect(transport.isConnected()).toBe(false);
  });

  it("reports a client the library already knows is disconnected", async () => {
    const { client } = stubClient();
    const transport = await createMqttTransport({
      endpoint: "iot.example.test",
      region: "r-1",
      credentials,
      clientId: "br_abc",
      now,
      connect: vi.fn().mockResolvedValue(client),
    });
    (client as { connected: boolean }).connected = false;
    expect(transport.isConnected()).toBe(false);
  });

  it("handles client errors without throwing and recovers through close", async () => {
    const { client, handlers } = stubClient();
    const transport = await createMqttTransport({
      endpoint: "iot.example.test",
      region: "r-1",
      credentials,
      clientId: "br_abc",
      now,
      connect: vi.fn().mockResolvedValue(client),
    });
    const listener = { onMessage: vi.fn(), onLost: vi.fn() };
    await transport.subscribe("t/v1/demo/s/aa", listener);

    const logged = vi.spyOn(console, "log");
    const warned = vi.spyOn(console, "error");
    expect(() =>
      (handlers.error as (error: Error) => void)(
        new Error("wss://iot.example.test/mqtt?X-Amz-Signature=abc"),
      ),
    ).not.toThrow();
    expect(logged).not.toHaveBeenCalled();
    expect(warned).not.toHaveBeenCalled();
    expect(listener.onLost).not.toHaveBeenCalled();

    (handlers.close as () => void)();
    expect(listener.onLost).toHaveBeenCalledTimes(1);
  });

  it("forgets a subscription whose SUBACK failed", async () => {
    const { client, handlers, mocks } = stubClient();
    mocks.subscribeAsync.mockRejectedValue(new Error("denied"));
    const transport = await createMqttTransport({
      endpoint: "iot.example.test",
      region: "r-1",
      credentials,
      clientId: "br_abc",
      now,
      connect: vi.fn().mockResolvedValue(client),
    });
    const listener = { onMessage: vi.fn(), onLost: vi.fn() };
    await expect(transport.subscribe("t/x", listener)).rejects.toThrow("denied");
    (handlers.message as (t: string, p: Uint8Array) => void)("t/x", new Uint8Array());
    expect(listener.onMessage).not.toHaveBeenCalled();
  });
});

describe("Lambda sink", () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, "awslambda");
  });

  it("starts the response through HttpResponseStream and resolves writes when the chunk is taken", async () => {
    const responseStream = new PassThrough();
    const from = vi.fn((stream: PassThrough) => stream);
    Object.assign(globalThis, {
      awslambda: { HttpResponseStream: { from }, streamifyResponse: vi.fn() },
    });

    const sink = createLambdaSink(responseStream);
    sink.start({ status: 201, headers: { "x-a": "1" }, cookies: ["a=1"] });
    const received: Buffer[] = [];
    responseStream.on("data", (chunk: Buffer) => received.push(chunk));
    await sink.write(new Uint8Array([1, 2, 3]));
    sink.end();

    expect(from).toHaveBeenCalledWith(responseStream, {
      statusCode: 201,
      headers: { "x-a": "1" },
      cookies: ["a=1"],
    });
    expect(Buffer.concat(received)).toEqual(Buffer.from([1, 2, 3]));
  });

  it("reports the Visitor's connection closing", async () => {
    const responseStream = new PassThrough();
    Object.assign(globalThis, {
      awslambda: {
        HttpResponseStream: { from: (s: PassThrough) => s },
        streamifyResponse: vi.fn(),
      },
    });
    const sink = createLambdaSink(responseStream);
    const closed = vi.fn();
    sink.onClose(closed);
    sink.start({ status: 200, headers: {}, cookies: [] });
    responseStream.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toHaveBeenCalled();
  });
});
