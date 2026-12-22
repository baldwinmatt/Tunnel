import { runCapacity, writeCapacityReport } from "../capacity.ts";
import { fail, pass } from "../lib/runner.ts";
import type { DeployCheck } from "./support.ts";

export const capacityGate: DeployCheck[] = [
  {
    id: "capacity.gate",
    area: "capacity",
    title: "The four capacity scenarios pass at the launch cap",
    needs: ["ownerSession"],
    slowMinutes: 12,
    async run(ctx) {
      const startedAt = new Date().toISOString();
      const reports = await runCapacity(ctx);
      const { file } = writeCapacityReport(reports, startedAt);
      const failed = reports.filter((report) => !report.verdict.pass);
      return failed.length === 0
        ? pass(`all four scenarios passed; report ${file}`)
        : fail(`${failed.map((report) => report.name).join("; ")} failed; report ${file}`);
    },
  },
];
