import { readFileSync } from "node:fs";
import { join } from "node:path";

export const modes = ["checkpoint", "nudge", "recap", "investigate", "gated", "strict"];

export function requiresCheckpoint(mode: string) {
  return mode === "gated" || mode === "strict";
}

const defaults = { mode: "off", storage: "repo", deepseekGuide: false, checkReferences: false, checkpointTokens: 8000, enforceTokens: 24000 };

function readSettings(path: string) {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`Expected a JSON object in ${path}`);
  }
  for (const key of Object.keys(data)) {
    if (!Object.hasOwn(defaults, key)) throw new Error(`Unknown setting "${key}" in ${path}`);
  }
  return { ...defaults, ...data } as typeof defaults;
}

export function loadSettings(agentDir: string, env = process.env) {
  const path = join(agentDir, "investigation.json");
  const method = env.PI_WORKING_METHOD;
  if (method !== undefined && !modes.includes(method)) return;
  const settings = readSettings(path);
  const mode = method ?? settings.mode;
  if (mode === "off") return;
  if (!modes.includes(mode)) throw new Error(`Invalid mode in ${path}`);
  if (typeof settings.deepseekGuide !== "boolean") throw new Error(`Expected a boolean for deepseekGuide in ${path}`);
  const guide = env.PI_INVESTIGATION_DEEPSEEK_GUIDE;
  if (guide !== undefined && guide !== "1" && guide !== "0") {
    throw new Error("Set PI_INVESTIGATION_DEEPSEEK_GUIDE to 1 or 0.");
  }
  const deepseekGuide = guide === undefined ? settings.deepseekGuide : guide === "1";
  function flag(key: "checkReferences", name: string) {
    if (typeof settings[key] !== "boolean") throw new Error(`Expected a boolean for ${key} in ${path}`);
    const value = env[name];
    if (value === undefined) return settings[key];
    if (value !== "1" && value !== "0") throw new Error(`Set ${name} to 1 or 0.`);
    return value === "1";
  }
  const checkReferences = flag("checkReferences", "PI_INVESTIGATION_CHECK_REFERENCES");
  const storage = env.PI_INVESTIGATION_STORAGE ?? settings.storage;
  if (!["repo", "session", "off"].includes(storage)) {
    throw new Error(env.PI_INVESTIGATION_STORAGE === undefined ? `Invalid storage in ${path}` : "Invalid PI_INVESTIGATION_STORAGE");
  }
  for (const key of ["checkpointTokens", "enforceTokens"] as const) {
    if (!Number.isSafeInteger(settings[key]) || settings[key] <= 0) {
      throw new Error(`Expected a positive integer for ${key} in ${path}`);
    }
  }
  return { ...settings, mode, storage, deepseekGuide, checkReferences };
}
