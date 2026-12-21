import {
  GetKeyCommand,
  ResourceNotFoundException,
  type GetKeyCommandOutput,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import type { Clock, SigningKeys } from "./ports.ts";

export interface KeyValueStoreReader {
  send(command: GetKeyCommand): Promise<GetKeyCommandOutput>;
}

/** A rotation or `revoke --all` reaches a warm environment within this time. */
const CACHE_SECONDS = 60;
const MIN_KEY_BYTES = 32;

/** Read-only: the Lambda never writes keys. Failures are never cached. */
export function createKvsSigningKeys(
  client: KeyValueStoreReader,
  kvsArn: string,
  clock: Clock,
): SigningKeys {
  const cache = new Map<string, { key: Uint8Array | undefined; expiresAt: number }>();

  async function read(slot: "current" | "previous"): Promise<Uint8Array | undefined> {
    const cached = cache.get(slot);
    if (cached && cached.expiresAt > clock.nowSeconds()) return cached.key;

    const key = await fetchKey(slot);
    cache.set(slot, { key, expiresAt: clock.nowSeconds() + CACHE_SECONDS });
    return key;
  }

  async function fetchKey(slot: string): Promise<Uint8Array | undefined> {
    try {
      const { Value } = await client.send(new GetKeyCommand({ KvsARN: kvsArn, Key: slot }));
      const key = Buffer.from(Value ?? "", "base64");
      if (key.length < MIN_KEY_BYTES)
        throw new Error(`signing key ${slot} is missing or too short`);
      return key;
    } catch (error) {
      if (slot === "previous" && error instanceof ResourceNotFoundException) return undefined;
      throw error;
    }
  }

  return {
    async current() {
      const key = await read("current");
      if (!key) throw new Error("signing key current is missing");
      return key;
    },
    previous: () => read("previous"),
  };
}
