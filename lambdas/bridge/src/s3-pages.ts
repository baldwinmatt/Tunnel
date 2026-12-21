import { GetObjectCommand, type GetObjectCommandOutput } from "@aws-sdk/client-s3";
import type { PageKey } from "./ports.ts";

export interface PageReader {
  send(command: GetObjectCommand): Promise<GetObjectCommandOutput>;
}

const PAGE_KEYS: readonly PageKey[] = [
  "offline",
  "forbidden",
  "busy",
  "timeout",
  "update",
  "error",
];

/** Reads `<key>.html` for each page; a page that cannot be read is left out for the store to replace. */
export function createBucketPageLoader(
  client: PageReader,
  bucket: string,
): () => Promise<Partial<Record<PageKey, string>>> {
  return async () => {
    const pages: Partial<Record<PageKey, string>> = {};
    await Promise.all(
      PAGE_KEYS.map(async (key) => {
        try {
          const { Body } = await client.send(
            new GetObjectCommand({ Bucket: bucket, Key: `${key}.html` }),
          );
          const html = await Body?.transformToString();
          if (html) pages[key] = html;
        } catch {
          // Left out: the store falls back to its placeholder for this page.
        }
      }),
    );
    return pages;
  };
}
