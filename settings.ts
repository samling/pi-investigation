import { readFileSync } from "node:fs";
import { join } from "node:path";

export const modes = ["checkpoint", "nudge", "recap", "investigate", "gated", "strict", "skill"];

export function requiresCheckpoint(mode: string) {
  return mode === "gated" || mode === "strict" || mode === "skill";
}

const defaults = {
  mode: "off",
  storage: "repo",
  deepseekGuide: false,
  checkReferences: false,
  autoReview: false,
  checkpointTokens: 8000,
  enforceTokens: 24000,
  decisionCheckpoints: 4,
  decisionTokens: 48000,
  decisionMinTokens: 100000,
  triggerSkills: ["investigate"] as string[],
};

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
  function flag(key: "checkReferences" | "deepseekGuide" | "autoReview", name: string) {
    if (typeof settings[key] !== "boolean") throw new Error(`Expected a boolean for ${key} in ${path}`);
    const value = env[name];
    if (value === undefined) return settings[key];
    if (value !== "1" && value !== "0") throw new Error(`Set ${name} to 1 or 0.`);
    return value === "1";
  }
  const deepseekGuide = flag("deepseekGuide", "PI_INVESTIGATION_DEEPSEEK_GUIDE");
  const autoReview = flag("autoReview", "PI_INVESTIGATION_AUTO_REVIEW");
  const checkReferences = flag("checkReferences", "PI_INVESTIGATION_CHECK_REFERENCES");
  const storage = env.PI_INVESTIGATION_STORAGE ?? settings.storage;
  if (!["repo", "session", "off"].includes(storage)) {
    throw new Error(env.PI_INVESTIGATION_STORAGE === undefined ? `Invalid storage in ${path}` : "Invalid PI_INVESTIGATION_STORAGE");
  }
  let checkpointTokens = settings.checkpointTokens;
  if (env.PI_INVESTIGATION_CHECKPOINT_TOKENS !== undefined) {
    const parsed = Number(env.PI_INVESTIGATION_CHECKPOINT_TOKENS);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error("Expected a positive integer for PI_INVESTIGATION_CHECKPOINT_TOKENS");
    }
    checkpointTokens = parsed;
  }
  let enforceTokens = settings.enforceTokens;
  if (env.PI_INVESTIGATION_ENFORCE_TOKENS !== undefined) {
    const parsed = Number(env.PI_INVESTIGATION_ENFORCE_TOKENS);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error("Expected a positive integer for PI_INVESTIGATION_ENFORCE_TOKENS");
    }
    enforceTokens = parsed;
  }
  for (const [key, val] of [["checkpointTokens", checkpointTokens], ["enforceTokens", enforceTokens]] as const) {
    if (!Number.isSafeInteger(val) || val <= 0) {
      throw new Error(`Expected a positive integer for ${key} in ${path}`);
    }
  }
  let decisionCheckpoints = settings.decisionCheckpoints;
  if (env.PI_INVESTIGATION_DECISION_CHECKPOINTS !== undefined) {
    const parsed = Number(env.PI_INVESTIGATION_DECISION_CHECKPOINTS);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error("Expected a non-negative integer for PI_INVESTIGATION_DECISION_CHECKPOINTS");
    }
    decisionCheckpoints = parsed;
  }
  let decisionTokens = settings.decisionTokens;
  if (env.PI_INVESTIGATION_DECISION_TOKENS !== undefined) {
    const parsed = Number(env.PI_INVESTIGATION_DECISION_TOKENS);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error("Expected a non-negative integer for PI_INVESTIGATION_DECISION_TOKENS");
    }
    decisionTokens = parsed;
  }
  let decisionMinTokens = settings.decisionMinTokens;
  if (env.PI_INVESTIGATION_DECISION_MIN_TOKENS !== undefined) {
    const parsed = Number(env.PI_INVESTIGATION_DECISION_MIN_TOKENS);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error("Expected a non-negative integer for PI_INVESTIGATION_DECISION_MIN_TOKENS");
    }
    decisionMinTokens = parsed;
  }
  for (const [key, val] of [["decisionCheckpoints", decisionCheckpoints], ["decisionTokens", decisionTokens], ["decisionMinTokens", decisionMinTokens]] as const) {
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new Error(`Expected a non-negative integer for ${key} in ${path}`);
    }
  }
  let triggerSkills = settings.triggerSkills;
  if (env.PI_INVESTIGATION_TRIGGER_SKILLS !== undefined) {
    triggerSkills = env.PI_INVESTIGATION_TRIGGER_SKILLS.split(",").map(s => s.trim()).filter(Boolean);
  }
  if (!Array.isArray(triggerSkills) || !triggerSkills.length || triggerSkills.some(s => typeof s !== "string" || !s.trim())) {
    throw new Error(`Expected a non-empty string array for triggerSkills in ${path}`);
  }
  return { ...settings, mode, storage, checkpointTokens, enforceTokens, decisionCheckpoints, decisionTokens, decisionMinTokens, triggerSkills, deepseekGuide, checkReferences, autoReview };
}
