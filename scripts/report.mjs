import { readFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionMetrics } from "../index.ts";

function report(path) {
  const lines = readFileSync(path, "utf8").trim().split("\n").filter(line => line.trim());
  const entries = lines.map((line, i) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON in record ${i + 1}`);
    }
  });
  const [header] = entries;
  if (header?.type !== "session" || typeof header.id !== "string") throw new Error("Missing Pi session header");
  const session = SessionManager.inMemory(process.cwd(), undefined, entries);
  return { sessionId: header.id, ...sessionMetrics(session.getBranch()) };
}

const paths = process.argv.slice(2);
if (!paths.length) {
  console.error("Usage: node scripts/report.mjs SESSION.jsonl [SESSION.jsonl ...]");
  process.exitCode = 1;
}
for (const path of paths) {
  try {
    console.log(JSON.stringify(report(path)));
  } catch (error) {
    console.error(`${path}: ${error.message}`);
    process.exitCode = 1;
  }
}
