import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

type Findings = { objective?: string; facts?: string; ruledOut?: string };
type RecordData = Findings & { id: string; commit: string; branch: string; updated: string };

function git(cwd: string, ...args: string[]) {
  try {
    return execFileSync("git", args, {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000,
    }).trim();
  } catch {
    return "";
  }
}

const key = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
const valid = /^[0-9a-f]{24}$/;

export function repository(cwd: string, agentDir: string, session: string) {
  const root = git(cwd, "rev-parse", "--show-toplevel");
  if (!root || git(agentDir, "rev-parse", "--show-toplevel")) return;
  const name = basename(root).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  const dir = join(agentDir, "investigations", name + "-" + key(realpathSync(root)));
  const id = key(session);
  function read(other: string): RecordData {
    if (!valid.test(other) || other === id) throw new Error("Select an ID from list_investigations.");
    const record = JSON.parse(readFileSync(join(dir, other + ".json"), "utf8"));
    if (record.id !== other || typeof record.updated !== "string") throw new Error("Invalid record.");
    return record;
  }
  function list(query = "") {
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const results = [];
    for (const file of files) {
      if (!file.endsWith(".json") || file === id + ".json") continue;
      try {
        const record = read(file.slice(0, -5));
        if (!JSON.stringify(record).toLowerCase().includes(query.toLowerCase())) continue;
        results.push({ ...record, objective: record.objective?.slice(0, 140), facts: undefined, ruledOut: undefined });
      } catch {
        // A corrupt record should not hide other investigations.
      }
    }
    return results.sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 10);
  }
  function save({ objective, facts, ruledOut }: Findings) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (git(dir, "rev-parse", "--show-toplevel")) throw new Error("Storage is in a Git checkout.");
    const record: RecordData = {
      id, objective, facts, ruledOut, updated: new Date().toISOString(),
      commit: git(root, "rev-parse", "--verify", "HEAD") || "unknown",
      branch: git(root, "branch", "--show-current") || "detached",
    };
    const tmp = join(dir, randomUUID() + ".tmp");
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, join(dir, id + ".json"));
  }
  return { list, read, save };
}
