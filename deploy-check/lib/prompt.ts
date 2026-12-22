import { createInterface } from "node:readline/promises";
import type { Answer } from "./phases.ts";

export async function askResult(title: string): Promise<Answer> {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (
      await lines.question(
        `${title}\n  [y]es it passed / [n]o it failed / Enter to leave pending: `,
      )
    )
      .trim()
      .toLowerCase();
    if (answer === "y" || answer === "yes") return "yes";
    if (answer === "n" || answer === "no") return "no";
    return "skip";
  } finally {
    lines.close();
  }
}
