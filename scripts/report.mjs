import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionMetrics } from "../index.ts";

function report(path, parent) {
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
  if (parent && (!header.parentSession || resolve(header.parentSession) !== resolve(parent))) {
    throw new Error("Worker does not reference the supplied parent session");
  }
  const session = SessionManager.inMemory(process.cwd(), undefined, entries);
  const branch = session.getBranch();
  const last = branch.findLast(entry => entry.type === "message")?.message;
  const ending = last?.role === "assistant" ? last.stopReason : undefined;
  const status = ending === "stop" ? "finished" :
    ending === "aborted" || ending === "error" ? ending : "incomplete";
  return { sessionId: header.id, status, ...sessionMetrics(branch) };
}

function groupReport([path, ...children]) {
  const parent = report(path);
  const workers = children.map(child => report(child, path));
  const sessions = [parent, ...workers];
  if (new Set(sessions.map(s => s.sessionId)).size !== sessions.length) {
    throw new Error("Duplicate session in group");
  }
  const totals = {};
  for (const key of ["turns", "calls", "input", "output", "cacheRead", "cacheWrite", "estimatedReminderTokens"]) {
    totals[key] = sessions.reduce((sum, session) => sum + session[key], 0);
  }
  return { parent, workers, totals };
}

const paths = process.argv.slice(2);
const group = paths[0] === "--group";
if (group) paths.shift();
if (paths.length < (group ? 2 : 1)) {
  console.error("Usage: node scripts/report.mjs SESSION.jsonl [SESSION.jsonl ...]");
  console.error("       node scripts/report.mjs --group PARENT.jsonl WORKER.jsonl [WORKER.jsonl ...]");
  process.exitCode = 1;
} else if (group) {
  try {
    console.log(JSON.stringify(groupReport(paths)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  for (const path of paths) {
    try {
      console.log(JSON.stringify(report(path)));
    } catch (error) {
      console.error(`${path}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
