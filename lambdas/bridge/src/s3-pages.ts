import { GetObjectCommand, type GetObjectCommandOutput } from "@aws-sdk/client-s3";
import type { PageKey } from "./ports.ts";

export interface PageReader {
  send(command: GetObjectCommand): Promise<GetObjectCommandOutput>;
}

/** Object names the pages bucket ships, at its root. */
export const PAGE_OBJECTS: Readonly<Record<PageKey, string>> = {
  offline: "nothing-serving.html",
  forbidden: "no-access.html",
  busy: "busy.html",
  timeout: "timeout.html",
  update: "update-cli.html",
  error: "error.html",
};

/** Reads each page's object from `PAGE_OBJECTS`; a page that cannot be read is left out for the store to replace. */
export function createBucketPageLoader(
  client: PageReader,
  bucket: string,
): () => Promise<Partial<Record<PageKey, string>>> {
  return async () => {
    const pages: Partial<Record<PageKey, string>> = {};
    await Promise.all(
      (Object.entries(PAGE_OBJECTS) as [PageKey, string][]).map(async ([key, object]) => {
        try {
          const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: object }));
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
