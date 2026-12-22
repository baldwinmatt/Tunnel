/** Names listed by `tunnel names ls`: one `<name>  <presence>` line each, or "no names claimed". */
export function parseClaimedNames(listing: string): string[] {
  return listing
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && line !== "no names claimed")
    .map((line) => line.split(/\s+/)[0]!);
}
