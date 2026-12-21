import { describe, expect, it } from "vitest";
import {
  createHandler,
  seedSigningKeys,
  type KeyValueStoreClient,
} from "../../functions/kvs-seed/handler.ts";

const STORE_ARN = "arn:aws:cloudfront::111111111111:key-value-store/example";

interface Call {
  name: string;
  input: Record<string, unknown>;
}

function fakeClient(existing: string[] = []) {
  const calls: Call[] = [];
  const stored = new Set(existing);
  const client: KeyValueStoreClient = {
    send: async (command) => {
      const name = command.constructor.name;
      const input = command.input as Record<string, unknown>;
      calls.push({ name, input });
      if (name === "DescribeKeyValueStoreCommand") return { ETag: "etag-1" };
      if (name === "GetKeyCommand") {
        if (stored.has(input.Key as string)) return { Value: "present" };
        throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
      }
      return { ETag: "etag-2" };
    },
  };
  return { client, calls };
}

const puts = (calls: Call[]) => calls.filter((call) => call.name === "PutKeyCommand");

describe("seedSigningKeys", () => {
  it("puts current and previous as distinct 32-byte base64 values with the store ETag", async () => {
    const { client, calls } = fakeClient();
    await seedSigningKeys(client, STORE_ARN);
    const written = puts(calls);
    expect(written.map((call) => call.input.Key)).toEqual(["current", "previous"]);
    const values = written.map((call) => call.input.Value as string);
    for (const value of values) {
      expect(Buffer.from(value, "base64")).toHaveLength(32);
      expect(Buffer.from(value, "base64").toString("base64")).toBe(value);
    }
    expect(values[0]).not.toBe(values[1]);
    for (const call of written) {
      expect(call.input).toMatchObject({ KvsARN: STORE_ARN, IfMatch: "etag-1" });
    }
  });

  it("does not overwrite a slot that already exists", async () => {
    const { client, calls } = fakeClient(["current"]);
    await seedSigningKeys(client, STORE_ARN);
    expect(puts(calls).map((call) => call.input.Key)).toEqual(["previous"]);
  });

  it("writes nothing when both slots exist", async () => {
    const { client, calls } = fakeClient(["current", "previous"]);
    await seedSigningKeys(client, STORE_ARN);
    expect(puts(calls)).toEqual([]);
  });

  it("propagates any other failure", async () => {
    const client: KeyValueStoreClient = {
      send: async () => {
        throw new Error("denied");
      },
    };
    await expect(seedSigningKeys(client, STORE_ARN)).rejects.toThrow("denied");
  });
});

describe("handler", () => {
  const event = (RequestType: "Create" | "Update" | "Delete") => ({
    RequestType,
    ResourceProperties: { KvsArn: STORE_ARN },
  });

  it("seeds an empty store on Create and on Update", async () => {
    for (const type of ["Create", "Update"] as const) {
      const { client, calls } = fakeClient();
      await expect(createHandler(client)(event(type))).resolves.toEqual({
        PhysicalResourceId: "SigningKeys",
      });
      expect(puts(calls).map((call) => call.input.Key)).toEqual(["current", "previous"]);
    }
  });

  it("changes nothing on Update when both keys exist", async () => {
    const { client, calls } = fakeClient(["current", "previous"]);
    await createHandler(client)(event("Update"));
    expect(puts(calls)).toEqual([]);
  });

  it("touches nothing on Delete", async () => {
    const { client, calls } = fakeClient();
    await expect(createHandler(client)(event("Delete"))).resolves.toEqual({
      PhysicalResourceId: "SigningKeys",
    });
    expect(calls).toEqual([]);
  });
});
