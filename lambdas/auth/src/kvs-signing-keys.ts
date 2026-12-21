import {
  GetKeyCommand,
  ResourceNotFoundException,
  type GetKeyCommandOutput,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import type { Clock, SigningKeys } from "./ports.ts";

export interface KeyValueStoreReader {
  send(command: GetKeyCommand): Promise<GetKeyCommandOutput>;
}

type Slot = "current" | "previous";

/** A rotation or `revoke --all` reaches a warm environment within this time. */
const CACHE_SECONDS = 60;
const MIN_KEY_BYTES = 32;

/**
 * Read-only: the Lambda never writes keys. Failures are never cached. A `previous` that is missing, empty
 * or unusable only means no key was rotated out; an unusable `current` is fatal.
 */
export function createKvsSigningKeys(
  client: KeyValueStoreReader,
  kvsArn: string,
  clock: Clock,
): SigningKeys {
  const cache = new Map<Slot, { key: Uint8Array | undefined; expiresAt: number }>();

  async function read(slot: Slot): Promise<Uint8Array | undefined> {
    const cached = cache.get(slot);
    if (cached && cached.expiresAt > clock.nowSeconds()) return cached.key;

    const key = await fetchKey(slot);
    cache.set(slot, { key, expiresAt: clock.nowSeconds() + CACHE_SECONDS });
    return key;
  }

  async function fetchKey(slot: Slot): Promise<Uint8Array | undefined> {
    try {
      const { Value } = await client.send(new GetKeyCommand({ KvsARN: kvsArn, Key: slot }));
      return decodeKey(Value);
    } catch (error) {
      if (slot === "previous" && error instanceof ResourceNotFoundException) return undefined;
      throw error;
    }
  }

  return {
    async current() {
      const key = await read("current");
      if (!key) throw new Error("signing key current is missing or unusable");
      return key;
    },
    previous: () => read("previous"),
  };
}

/** Canonical base64 only: the CloudFront Function applies the same rule to the same value. */
function decodeKey(value: string | undefined): Uint8Array | undefined {
  if (!value) return undefined;
  const key = Buffer.from(value, "base64");
  if (key.toString("base64") !== value || key.length < MIN_KEY_BYTES) return undefined;
  return key;
}
