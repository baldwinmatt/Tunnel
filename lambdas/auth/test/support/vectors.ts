import { readFileSync } from "node:fs";

export interface TokenVector {
  name: string;
  verify_as: "session" | "grant";
  token: string;
  request_host: string;
  now: number;
  nonce_cookie?: string;
  signed_with: string;
  expect: "valid" | "invalid";
  claims?: Record<string, string | number>;
}

interface AuthVectors {
  keys: { current: string; previous: string; unknown: string };
  vectors: TokenVector[];
  nonce_hashes: { name: string; cookie: string; n: string }[];
}

const file = JSON.parse(
  readFileSync(new URL("../../../../spec/vectors/auth.json", import.meta.url), "utf8"),
) as AuthVectors;

export const tokenVectors = file.vectors;
export const nonceHashVectors = file.nonce_hashes;
export const testKeys = {
  current: Buffer.from(file.keys.current, "base64"),
  previous: Buffer.from(file.keys.previous, "base64"),
  unknown: Buffer.from(file.keys.unknown, "base64"),
};
