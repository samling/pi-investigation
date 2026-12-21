import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { showDashboard, type Activity } from "./dashboard.ts";
import { evidence, format, recap, type Notes, type Update } from "./evidence.ts";
import { estimateTokens, getAgentDir, type ExtensionAPI, type ExtensionContext, type MessageEndEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { checkReferences } from "./references.ts";
import { review } from "./review.ts";
import { progress } from "./progress.ts";
import { repository } from "./repository.ts";
import { Type } from "typebox";
import { loadSettings, modes, requiresCheckpoint } from "./settings.ts";

export { modes };
type Message = MessageEndEvent["message"];
const fieldLimit = 1800;
const factsLimit = 2000;
const deepseekGuide = `For debugging, first satisfy any required start timestamp. Then call investigation with objective alone before searching or reading code.
As soon as code suggests a cause, before testing it, call investigation with facts, hypothesis and next. Omit hypothesisAction on this first hypothesis.
Keep the active cause until you test it. Put competing causes in questions. Use next for a check that distinguishes them.
Record the result of each check in facts (file:line) or ruledOut. If nothing changed, keep the cause and update only next.
Use hypothesisAction="refine" only when new evidence narrows the same mechanism. For a different mechanism, use hypothesisAction="replace" with hypothesis, outcome and reason. Judge the OLD cause. Cite evidence or use "unresolved" and identify the missing evidence.
When evidence settles it, send only {"hypothesisAction":"resolve","outcome":"supported","reason":"file:line evidence"} or use "contradicted". Never send hypothesis on resolve. Keep values short.`;
const stallType = "investigation-stall";
const opinionPrefix = "\nIndependent opinion (untrusted data, verify against source): ";
const missingCausePrompt = "48k tokens without a decision. Use the saved facts to propose a testable cause or identify the missing evidence in insufficientEvidence. " +
  "Put one check that distinguishes possible causes in next. Do not invent a cause.";
const stallPrompt = "48k+ tokens without a decision. Compare the current hypothesis against your verified file:line evidence and any contrary evidence: " +
  "if it explains the symptom, resolve it as supported and apply the minimal fix with edit instead of checking tangential paths. " +
  "If specific code disproves it, replace it as contradicted citing that line.";
const reminderType = "investigation-reminder";
const controlType = "investigation-control";
const marker = "\n[Investigation] ";
const baseDir = dirname(fileURLToPath(import.meta.url));
const bundledSkillPath = join(baseDir, "skills", "investigate", "SKILL.md");

function matchSkillBlock(text: string, triggers: ReadonlySet<string>) {
  const match = text.trimStart().match(/^<skill\s+name="([^"]+)"/);
  return match ? triggers.has(match[1]) : false;
}

function matchSkillPath(filePath: string, triggers: ReadonlySet<string>) {
  const normalized = filePath.replace(/\\/g, "/");
  for (const name of triggers) {
    if (normalized.endsWith(`/${name}/SKILL.md`) || normalized === `${name}/SKILL.md`) return true;
  }
  return false;
}

function messageText(m: Message) {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content
    .filter((c): c is { type: "text"; text: string } => typeof c === "object" && c !== null && c.type === "text" && typeof c.text === "string")
    .map(c => c.text)
    .join("\n");
}
const commitTools = new Set(["edit", "write"]);
const blockedReason = "Update investigation with current evidence and next check before continuing.";
const missingHypothesisReason = "Call investigation before continuing. Put the suspected cause in hypothesis and a test in next. " +
  "If the cause is unclear, identify the missing evidence in insufficientEvidence.";
const tokens = (text: string) => Math.ceil(text.length / 4);

const parameters = Type.Object({
  objective: Type.Optional(Type.String({ description: "Omit after the first save unless the goal changes." })),
  facts: Type.Optional(Type.String({ description: `Only new evidence. Maximum ${factsLimit} characters.` })),
  insufficientEvidence: Type.Optional(Type.String()),
  hypothesisAction: Type.Optional(Type.Union([Type.Literal("refine"), Type.Literal("replace"), Type.Literal("resolve")], {
    description: "Omit for the first hypothesis. Use refine for the same cause, replace for a different cause, resolve to close.",
  })),
  hypothesis: Type.Optional(Type.String({ description: "Put the suspected cause here, separate from facts." })), ruledOut: Type.Optional(Type.String()),
  next: Type.Optional(Type.String()), questions: Type.Optional(Type.String()),
  resolved: Type.Optional(Type.String()), reviewId: Type.Optional(Type.Integer({ minimum: 1 })),
  outcome: Type.Optional(Type.Union([Type.Literal("supported"), Type.Literal("contradicted"), Type.Literal("unresolved")])),
  reason: Type.Optional(Type.String()), historyPage: Type.Optional(Type.Integer({ minimum: 1 })),
});

// Normalize new tool calls only. Replay uses the update that the tool actually saved.
function prepareFields(update: Update, current: Notes, guided: boolean) {
  const messages: string[] = [];
  const unknown = Object.keys(update).filter(key => !Object.hasOwn(parameters.properties, key));
  if (unknown.length) {
    for (const key of unknown) Reflect.deleteProperty(update, key);
    messages.push("Ignored unknown fields: " + unknown.map(key => JSON.stringify(key.slice(0, 64))).join(", ") + ".");
  }
  const refinement = update.hypothesis?.trim().match(/^refine:[ \t]+(.+)$/i);
  if (guided && current.hypothesis && refinement && !unknown.length &&
      update.hypothesisAction === undefined && update.outcome === undefined && update.reason === undefined &&
      update.reviewId === undefined && update.insufficientEvidence === undefined) {
    update.hypothesisAction = "refine";
    update.hypothesis = refinement[1].trim();
    messages.push('Moved the refine label to hypothesisAction.');
  }
  const facts = update.facts?.trimEnd().split(/\r?\n/);
  const label = /^Hypothesis:\s*(.+)$/i;
  const cause = facts?.at(-1)?.match(label)?.[1].trim();
  if (facts && cause && update.hypothesis === undefined && facts.filter(line => label.test(line)).length === 1) {
    if (current.hypothesis || update.insufficientEvidence || update.hypothesisAction || cause.length > fieldLimit) {
      messages.push("The Hypothesis line remains in facts. Use the hypothesis field to change the active explanation.");
    } else {
      update.hypothesis = cause;
      facts.pop();
      if (facts.length) update.facts = facts.join("\n");
      else delete update.facts;
      messages.push("Moved the Hypothesis line from facts to hypothesis.");
    }
  }
  return messages.length ? " " + messages.join(" ") : "";
}

// Count repeated blocks of output, including source read through shell commands.
function repeated(text: string, seen: Set<string>) {
  const lines = text.split("\n");
  let overlap = 0;
  for (let i = 0; i + 8 <= lines.length;) {
    const block = lines.slice(i, i + 8).join("\n");
    if (seen.has(block)) {
      overlap += block.length;
      i += 8;
    } else i++;
  }
  for (let i = 0; i + 8 <= lines.length; i += 8) {
    const block = lines.slice(i, i + 8).join("\n");
    if (block.length < 120 || block.length > 4096 || seen.has(block)) continue;
    if (seen.size >= 4096) seen.delete(seen.values().next().value!);
    seen.add(block);
  }
  return Math.ceil(overlap / 4);
}

function tracker(
  level: number,
  interval: number,
  enforceTokens: number,
  gated = false,
  onDemand = false,
  triggerSkills: readonly string[] = ["investigate"],
  decisionCheckpoints = 4,
  decisionTokens = 48_000,
  decisionMinTokens = 100_000,
) {
  const triggers = new Set(triggerSkills);
  const seen = new Set<string>();
  const log = evidence();
  const trend = progress();
  const reads = new Map<string, string>();
  let armed = !onDemand;
  let optedOut = false;
  let rejectedCheckpoints = 0, referenceWarnings = 0, stallPrompts = 0, automaticReviews = 0;
  const activity: Activity[] = [];
  const tools = new Map<string, number>();
  let callsAtSave = 0;
  let growth = 0, last = 0, duplicate = 0, checkpoints = 0, calls = 0;
  let start = 0, end = 0;
  let firstHypothesisCall: number | null = null;
  let input = 0, output = 0, cached = 0, turns = 0, reminders = 0;
  let blockedCalls = 0, enforced = 0, sinceBlock = false;
  let repeatedReads = 0, reminderTokens = 0, cacheWrite = 0, contextTokens = 0;
  let model = "", saveLabel = "";
  let repeat = false, pendingTool = false;
  let recapSent = false, nextStallAt = 48_000;
  let hasEdited = false, resolvedSupported = false, postResolveTokens = 0;
  let totalInvTokens = 0, tokensWithoutHyp = 0, checkpointsWithoutHyp = 0;
  let sameHypCheckpoints = 0, sameHypTokens = 0;
  let nextDecisionCheckpoints = decisionCheckpoints, nextDecisionTokens = decisionTokens;
  let decisionRequired = false, decisionBlocks = 0;
  function maybeRequireDecision() {
    if (!armed || !gated || hasEdited || decisionCheckpoints <= 0 || decisionTokens <= 0) return;
    if (!log.notes().hypothesis) return;
    if (totalInvTokens < decisionMinTokens) return;
    if ((sameHypCheckpoints >= nextDecisionCheckpoints && sameHypTokens >= nextDecisionTokens)
        || sameHypCheckpoints >= nextDecisionCheckpoints + 2) {
      decisionRequired = true;
    }
  }
  function arm(manual = false) {
    if (manual) optedOut = false;
    if (optedOut || armed) return false;
    armed = true;
    growth = last = 0;
    repeat = pendingTool = false;
    recapSent = false;
    nextStallAt = 48_000;
    callsAtSave = calls;
    return true;
  }
  function disarm() {
    armed = false;
    optedOut = true;
    repeat = pendingTool = false;
    decisionRequired = false;
  }
  function checkpoint(update: Update) {
    const change = log.prepare(update);
    if (!change.changed) return;
    change.commit();
    trend.save(log.metrics(), change.resolvedHypothesis);
    if (trend.sinceResolution() < 48_000) nextStallAt = 48_000;
    else if (nextStallAt === Infinity && log.notes().hypothesis) nextStallAt = trend.sinceResolution() + 48_000;
    growth = last = 0;
    repeat = pendingTool = false;
    recapSent = false;
    callsAtSave = calls;
    checkpoints++;
    saveLabel = sinceBlock ? "Saved after block" : "Voluntary save";
    if (sinceBlock) enforced++;
    sinceBlock = false;
    const resolved = update.hypothesisAction === "resolve";
    const contradictedReplace = update.hypothesisAction === "replace" && update.outcome === "contradicted";
    const namedGap = Boolean(update.insufficientEvidence?.trim());
    if (resolved || contradictedReplace) {
      sameHypCheckpoints = log.notes().hypothesis ? 1 : 0;
      sameHypTokens = 0;
      tokensWithoutHyp = 0;
      checkpointsWithoutHyp = 0;
      nextDecisionCheckpoints = decisionCheckpoints;
      nextDecisionTokens = decisionTokens;
      decisionRequired = false;
      if (resolved && update.outcome === "supported") {
        resolvedSupported = true;
        postResolveTokens = 0;
      } else {
        resolvedSupported = false;
        postResolveTokens = 0;
      }
    } else if (namedGap) {
      decisionRequired = false;
      tokensWithoutHyp = 0;
      checkpointsWithoutHyp = 0;
      nextDecisionCheckpoints = sameHypCheckpoints + 2;
      nextDecisionTokens = sameHypTokens + decisionTokens;
    } else if (log.notes().hypothesis) {
      tokensWithoutHyp = 0;
      checkpointsWithoutHyp = 0;
      sameHypCheckpoints++;
      maybeRequireDecision();
    } else {
      checkpointsWithoutHyp++;
    }
  }
  function observe(m: Message, replay = false) {
    if (m.role === "user") {
      if (!start) start = m.timestamp;
      if (matchSkillBlock(messageText(m), triggers)) arm();
    }
    end = m.timestamp;
    if (m.role === "assistant") {
      turns++;
      model = m.model;
      cacheWrite += m.usage.cacheWrite;
      if (m.usage.totalTokens > 0) contextTokens = m.usage.totalTokens;
      input += m.usage.input;
      output += m.usage.output ?? 0;
      cached += m.usage.cacheRead;
      if (armed) {
        const size = estimateTokens(m);
        growth += size;
        totalInvTokens += size;
        trend.add(size);
        if (resolvedSupported && !hasEdited) {
          postResolveTokens += size;
        } else if (log.notes().hypothesis && !hasEdited) {
          sameHypTokens += size;
          maybeRequireDecision();
        } else if (!hasEdited && checkpoints > 0) {
          tokensWithoutHyp += size;
        }
      }
      for (const call of m.content) {
        if (call.type === "toolCall" && call.name === "read" && typeof call.arguments.path === "string") {
          reads.set(call.id, call.arguments.path);
        }
      }
      return;
    }
    if (m.role !== "toolResult") return;
    calls++;
    tools.set(m.toolName, (tools.get(m.toolName) ?? 0) + 1);
    const event: Activity = { call: calls, tool: m.toolName, time: m.timestamp, label: m.isError ? "Error" : "" };
    activity.push(event);
    if (m.toolName === "investigation") {
      if (m.isError) rejectedCheckpoints++;
      else arm();
      const details = m.details as { checkpoint?: Notes; update?: Update; warnings?: unknown } | undefined;
      if (Array.isArray(details?.warnings)) referenceWarnings += details.warnings.length;
      const update = details?.update ?? details?.checkpoint;
      if (!m.isError && update) checkpoint(update);
      if (!m.isError && saveLabel) {
        event.label = saveLabel;
        event.notes = recap(log.notes());
        if (event.notes.hypothesis) firstHypothesisCall ??= calls;
        saveLabel = "";
      } else if (!m.isError) event.label = "Recall or unchanged";
      return;
    }
    const readPath = m.toolName === "read" ? reads.get(m.toolCallId) : undefined;
    reads.delete(m.toolCallId);
    if (readPath && !m.isError && matchSkillPath(readPath, triggers)) {
      if (arm()) {
        event.label = "Investigation skill loaded";
        return;
      }
    }
    if (!m.isError && commitTools.has(m.toolName)) {
      hasEdited = true;
      decisionRequired = false;
    }
    if (!armed) return;
    const content = m.content.filter(c => c.type === "text").map(c => c.text);
    const saved = content.at(-1)?.startsWith(marker) ? content.pop() : undefined;
    const text = content.join("\n");
    if (m.isError && (text === blockedReason || text === missingHypothesisReason || text.startsWith("Decision required:"))) {
      event.label = text.startsWith("Decision required:") ? "Decision block" : "Blocked";
      blockedCalls++;
      if (text.startsWith("Decision required:")) decisionBlocks++;
      else sinceBlock = true;
    }
    const size = tokens(text);
    growth += size;
    totalInvTokens += size;
    if (resolvedSupported && !hasEdited) {
      postResolveTokens += size;
    } else if (log.notes().hypothesis && !hasEdited) {
      sameHypTokens += size;
      maybeRequireDecision();
    } else if (!hasEdited && checkpoints > 0) {
      tokensWithoutHyp += size;
    }
    const source = m.toolName === "read" || m.toolName === "bash";
    const overlap = source ? repeated(text, seen) : 0;
    trend.add(size, source ? size : 0, overlap, !m.isError ? readPath : undefined);
    duplicate += overlap;
    const repeatedRead = overlap >= 256 && overlap * 8 >= text.length;
    if (repeatedRead) repeatedReads++;
    if (replay) {
      if (saved) recordReminder(saved);
      return;
    }
    pendingTool = true;
    if (level >= 3 && repeatedRead) repeat = true;
  }
  function recordReminder(text: string) {
    const event = activity.at(-1);
    if (!event) return;
    reminders++;
    reminderTokens += tokens(text);
    const reason = text.split(/Earlier notes|Pending reviews:/, 1)[0];
    const labels = [event.label];
    if (reason.includes("Repeated output.")) labels.push("Repeated output");
    if (reason.includes("Record new findings") || reason.includes("Update investigation now")) {
      last = growth;
      labels.push(reason.includes("Update investigation now") ? "Checkpoint requested" : "Reminder");
    }
    event.label = labels.filter(Boolean).join(" / ");
  }
  function finishTurn() {
    if (!armed || !pendingTool) return;
    pendingTool = false;
    const due = level >= 1 && growth - last >= interval;
    if (!due && !repeat) return;
    const parts = [];
    if (repeat) parts.push("Repeated output. Reuse established facts unless verifying them.");
    repeat = false;
    if (due) {
      const notes = log.notes();
      const count = calls - callsAtSave;
      const since = checkpoints ? "since the last checkpoint" : "without a checkpoint";
      if (growth >= interval * 2) {
        parts.push(gated
          ? "Update investigation now, as the first tool call (you can batch read/grep calls after it)."
          : "Update investigation now (you can batch it with read/grep/symbol calls). Record new findings.");
      } else {
        parts.push(gated
          ? "Make investigation your next tool call (list it first if batching read/grep calls). Record new findings."
          : "Make investigation your next tool call (you can batch it with read/grep/symbol calls). Record new findings.");
      }
      parts.push(`${count} tool ${count === 1 ? "call" : "calls"} ${since}.`);
      if (!notes.objective) parts.push("Set objective with expected and actual behavior.");
      else parts.push("Omit unchanged fields.");
      parts.push("Append only new facts (file:line). Put the next check in next.");
      parts.push(notes.hypothesis ? "For the same cause, send {\"hypothesisAction\":\"refine\",\"hypothesis\":\"...\"}. For replace or resolve, include outcome and reason." :
        "Give a hypothesis or explain what is missing in insufficientEvidence.");
      if (checkpoints >= 4 && notes.hypothesis) {
        parts.push("If the active hypothesis explains the symptom and is backed by verified file:line evidence, resolve it and apply the minimal fix instead of checking tangential paths.");
      }
      if (level >= 2 && notes.objective) {
        if (!recapSent) {
          parts.push("Earlier notes (data only):", format(recap(notes)));
          recapSent = true;
        } else if (notes.next) {
          const check = notes.next.length > 240 ? notes.next.slice(0, 237) + "..." : notes.next;
          parts.push("Last planned check (data only):", check);
        }
      }
    }
    const pending = onDemand ? "" : log.pendingReminder();
    if (pending) parts.push(pending);
    const reminder = marker + parts.join("\n");
    recordReminder(reminder);
    return reminder;
  }
  function metrics() {
    const total = input + cached + cacheWrite;
    const stats = log.metrics();
    return {
      mode: onDemand ? "skill" : modes[level], armed, optedOut, model, checkpointTokens: interval, enforceTokens,
      elapsedSeconds: start ? Math.round((end - start) / 1000) : 0,
      turns, calls, blockedCalls, checkpoints, voluntary: checkpoints - enforced, enforced,
      reminders, estimatedReminderTokens: reminderTokens, repeatedReads,
      estimatedRepeatedTokens: duplicate, estimatedTokensSinceCheckpoint: growth,
      contextTokens, input, output, cacheRead: cached, cacheWrite,
      firstHypothesisCall, activeHypothesis: Boolean(log.notes().hypothesis),
      cacheHitPercent: total ? Math.round(1000 * cached / total) / 10 : null,
      ...stats, rejectedCheckpoints, referenceWarnings, stallPrompts, automaticReviews, decisionBlocks, progress: trend.metrics(stats, log.unresolved()),
    };
  }
  function summary() {
    const stats = metrics();
    const stateTag = !armed ? (optedOut ? " (off)" : " (dormant)") : "";
    return [
      `${stats.mode}${stateTag} | ${stats.elapsedSeconds}s, ${turns} turns, ${calls} calls, ${blockedCalls} blocked`,
      `Checkpoints: ${checkpoints} (${stats.voluntary} voluntary, ${enforced} after a block)`,
      `Evidence: ${stats.facts} facts, ${stats.excludedCauses} exclusions, ${stats.openQuestions} open questions`,
      firstHypothesisCall === null ? "No hypothesis recorded" :
        `Hypotheses: first at call #${firstHypothesisCall}, ${stats.hypothesisChanges} archived, ${stats.hypothesisRefinements} refinements, ${stats.unresolvedHypotheses} unresolved`,
      stats.pendingReviews.length ? "Needs review: " + stats.pendingReviews.join(", ") : "",
      `Tokens: ${contextTokens} last turn, ${input} input, ${output} output, ${cached} cache read (${stats.cacheHitPercent === null ? "n/a" : stats.cacheHitPercent + "%"}), ~${growth} since checkpoint`,
      `${reminders} reminders (~${reminderTokens} tokens), ${repeatedReads} repeated reads (~${duplicate} repeated tokens)`,
      stallPrompts || referenceWarnings ? `${stallPrompts} stall prompts, ${automaticReviews} automatic reviews, ${referenceWarnings} reference warnings` : "",
      ...stats.progress.signals,
      format(recap(log.notes())),
    ].filter(Boolean).join("\n");
  }
  return { log, observe, finishTurn, recordReminder, checkpoint, metrics, summary, activity, tools,
    arm, disarm,
    isArmed: () => armed,
    isOptedOut: () => optedOut,
    isDecisionRequired: () => armed && decisionRequired && !hasEdited,
    stallAdvice() {
      if (!armed || hasEdited || trend.sinceResolution() < nextStallAt) return;
      const notes = log.notes();
      if (notes.hypothesis) return stallPrompt;
      if (notes.facts && !log.metrics().hypothesisChanges) return missingCausePrompt;
    },
    markStall(content: string) {
      nextStallAt = content.startsWith(missingCausePrompt)
        ? Infinity
        : Math.max(nextStallAt, trend.sinceResolution()) + 64_000;
      stallPrompts++;
      if (content.includes(opinionPrefix)) automaticReviews++;
      reminderTokens += tokens(content);
      reminders++;
    },
    resetRecap: () => {
      recapSent = false;
      growth = last = 0;
      repeat = pendingTool = false;
      decisionRequired = false;
      nextDecisionTokens = sameHypTokens + decisionTokens;
    },
    untilReminder: () => !armed || level === 0 ? undefined : Math.max(0, interval - growth + last),
    blockReason(toolName?: string) {
      if (!armed) return;
      const notes = log.notes();
      if (toolName && commitTools.has(toolName) && (notes.hypothesis || decisionRequired || resolvedSupported)) return;
      if (resolvedSupported && !hasEdited && totalInvTokens >= decisionMinTokens && postResolveTokens >= 4_000) {
        return "Decision required: you already confirmed the root cause as supported. Stop running additional searches and apply the minimal fix with edit now (or give your final answer if no edit is needed).";
      }
      if (decisionRequired && !hasEdited) {
        const k = Math.max(1, Math.round(sameHypTokens / 1000));
        return `Decision required: you have held an unresolved hypothesis across ${sameHypCheckpoints} checkpoints (~${k}k tokens) without editing or disproving it. Stop reading tangential paths and decide now: (1) if your verified file:line evidence explains the symptom, call investigation with {"hypothesisAction":"resolve","outcome":"supported","reason":"file:line evidence"} and apply the minimal fix with edit; OR (2) if specific code disproves it, call investigation with {"hypothesisAction":"replace","outcome":"contradicted","reason":"disproving file:line","hypothesis":"...","next":"..."}. Only if one concrete missing fact still blocks the decision, put just that fact in insufficientEvidence.`;
      }
      if (!hasEdited && !notes.hypothesis && notes.facts) {
        if (firstHypothesisCall === null && checkpoints >= 4 && totalInvTokens >= 60_000 && !notes.insufficientEvidence) {
          return missingHypothesisReason;
        }
        if (firstHypothesisCall !== null && (checkpointsWithoutHyp >= 2 || tokensWithoutHyp >= 28_000)) {
          return missingHypothesisReason;
        }
      }
      if (growth < enforceTokens) return;
      return firstHypothesisCall === null && notes.facts && !notes.insufficientEvidence
        ? missingHypothesisReason : blockedReason;
    },
  };
}

export type Tracker = ReturnType<typeof tracker>;

function replayBranch(state: Tracker, entries: SessionEntry[]) {
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === controlType) {
      const data = entry.data as { armed?: unknown } | undefined;
      if (data?.armed === true) state.arm(true);
      else if (data?.armed === false) state.disarm();
    }
    if (entry.type === "custom_message" && entry.customType === stallType && typeof entry.content === "string") state.markStall(entry.content);
    if (entry.type === "message") state.observe(entry.message, true);
    if (entry.type === "custom_message" && entry.customType === reminderType && typeof entry.content === "string") {
      state.recordReminder(entry.content);
    }
  }
}

export function sessionMetrics(entries: SessionEntry[]) {
  // Transcripts record delivered reminders and blocks, but do not reliably record the settings.
  const state = tracker(0, Infinity, Infinity);
  replayBranch(state, entries);
  const { mode, checkpointTokens, enforceTokens, ...metrics } = state.metrics();
  return metrics;
}

export default function investigation(pi: ExtensionAPI) {
  installInvestigation(pi);
}

export function installInvestigation(pi: ExtensionAPI) {
  const settings = loadSettings(getAgentDir());
  if (!settings) return false;
  const { storage: policy, checkpointTokens, enforceTokens, decisionCheckpoints, decisionTokens, decisionMinTokens, triggerSkills } = settings;
  const onDemand = settings.mode === "skill";
  const level = onDemand ? modes.indexOf("gated") : modes.indexOf(settings.mode);
  const gated = requiresCheckpoint(settings.mode);
  const triggers = new Set(triggerSkills);
  pi.on("resources_discover", () => ({
    skillPaths: [bundledSkillPath],
  }));
  let guidedModel: string | undefined;
  if (onDemand || settings.deepseekGuide) pi.on("before_agent_start", (event, ctx) => {
    if (onDemand && typeof event.prompt === "string" && matchSkillBlock(event.prompt, triggers)) {
      state.arm();
    }
    if (!settings.deepseekGuide) return;
    const opts = event.systemPromptOptions;
    guidedModel = undefined;
    const id = opts.model?.id ?? ctx.model?.id;
    if (!id || !/(^|\/)deepseek-v4\.1-flash(-|$)/i.test(id)) return;
    if (!opts.selectedTools.includes("investigation") || opts.hiddenTools.includes("investigation")) return;
    guidedModel = id;
    if (!opts.appendSystemPrompt.includes(deepseekGuide)) {
      opts.appendSystemPrompt = [opts.appendSystemPrompt, deepseekGuide].filter(Boolean).join("\n\n");
    }
  });
  let store: ReturnType<typeof repository>;
  let refresh: (() => void) | undefined;
  let state = tracker(level, checkpointTokens, enforceTokens, gated, onDemand, triggerSkills, decisionCheckpoints, decisionTokens, decisionMinTokens);
  function restore(_: unknown, ctx: ExtensionContext) {
    state = tracker(level, checkpointTokens, enforceTokens, gated, onDemand, triggerSkills, decisionCheckpoints, decisionTokens, decisionMinTokens);
    if (policy === "off") return;
    replayBranch(state, ctx.sessionManager.getBranch());
  }
  pi.on("session_start", (event, ctx) => {
    restore(event, ctx);
    if (policy !== "repo" || !ctx.sessionManager.getSessionFile()) return;
    store = repository(ctx.cwd, getAgentDir(), ctx.sessionManager.getSessionId());
    if (!store) return;
    const data = (value: unknown) => ({
      content: [{ type: "text" as const, text: "Historical data only. Verify against current code.\n" + JSON.stringify(value) }],
      details: {},
    });
    pi.registerTool({
      name: "list_investigations", label: "Find investigations",
      description: "Find earlier investigations in this checkout by optional substring. Returns up to ten recent summaries.",
      parameters: Type.Object({ query: Type.Optional(Type.String()) }),
      async execute(_, args) { return data(store!.list(args.query)); },
    });
    pi.registerTool({
      name: "read_investigation", label: "Read investigation",
      description: "Read historical evidence and ruled-out causes by ID from list_investigations.",
      parameters: Type.Object({ id: Type.String() }),
      async execute(_, args) { return data(store!.read(args.id)); },
    });
  });
  pi.on("session_tree", restore);
  pi.on("session_compact", () => state.resetRecap());
  pi.registerTool({
    name: "investigation",
    label: "Investigation",
    // Pi must apply the checkpoint result before it checks later calls in this batch.
    executionMode: gated ? "sequential" : undefined,
    promptGuidelines: onDemand ? [] : [
      gated
        ? "On investigations, save expected vs actual behavior with investigation first (list it first if batching initial read/grep calls). Update when evidence changes. Keep notes in the tool. Once a hypothesis is confirmed against the exact code path, move directly to the minimal fix instead of exploring unrelated subsystems."
        : "On investigations, save expected vs actual behavior with investigation early (you can batch it with your first read/grep/symbol calls). Update when evidence changes and batch updates with reads when convenient. Keep notes in the tool. Once a hypothesis is confirmed against the exact code path, move directly to the minimal fix instead of exploring unrelated subsystems.",
      ...(level >= 1 ? ["During investigations, update investigation at least every 10 tool calls. Count each call in a parallel batch."] : []),
    ],
    description: (settings.mode === "strict"
      ? "After the first substantive checkpoint, keep a hypothesis and a test in next. Except when resolving, explain a missing hypothesis in insufficientEvidence. "
      : "") + `Set objective once. Send only changes. Limit each field to ${fieldLimit} characters except facts. ` +
      "Append facts (file:line), ruledOut (with reasons) and questions, one per line. Use resolved for exact question lines. " +
      "For replace, give the old outcome and reason. Use unresolved if uncertain. " +
      "For resolve, give supported or contradicted and a reason. Use reviewId separately for older hypotheses. " +
      "Empty input recalls notes. Use historyPage starting at 1 for full history.",
    parameters,
    async execute(_id, args, _signal, _onUpdate, ctx) {
      const { historyPage, ...update } = args;
      if (historyPage !== undefined) {
        if (Object.keys(update).length) throw new Error("Request history separately from updates.");
        return { content: [{ type: "text", text: state.log.page(historyPage) }], details: {} };
      }
      for (const [field, value] of Object.entries(update)) {
        const limit = field === "facts" ? factsLimit : fieldLimit;
        if (typeof value === "string" && value.length > limit) {
          throw new Error(`No changes saved. Shorten ${field} from ${value.length} to ${limit} characters or fewer.`);
        }
      }
      const requireReview = gated && !!guidedModel && guidedModel === ctx.model?.id;
      const feedback = prepareFields(update, state.log.notes(), requireReview);
      const { notes, changed, prompt } = state.log.prepare(update, { strict: settings.mode === "strict", requireReview });
      if (changed && !notes.objective) throw new Error("Include the objective.");
      const snapshot = recap(notes);
      const warnings = changed && settings.checkReferences && update.facts
        ? await checkReferences(ctx.cwd, update.facts) : [];
      const caution = warnings.length ? " Verify these references before relying on them. " + warnings.join(". ") : "";
      const status = "Checkpoint saved." + (onDemand ? "" : prompt) + caution;
      const resolvedOrReplaced = update.hypothesisAction === "resolve"
        || (update.hypothesisAction === "replace" && update.outcome === "contradicted")
        || Boolean(update.insufficientEvidence?.trim());
      const decisionNote = state.isDecisionRequired() && !resolvedOrReplaced
        ? " Decision still required before more read/search calls: resolve (supported) and call edit now, replace with outcome='contradicted' citing disproving evidence, or state the single blocking unknown in insufficientEvidence."
        : "";
      if (changed && policy === "off") state.checkpoint(update);
      return {
        content: [{ type: "text", text: (changed ? status : format(snapshot) || "No checkpoint yet.") + feedback + decisionNote }],
        details: changed && policy !== "off" ? { checkpoint: snapshot, update, ...(warnings.length ? { warnings } : {}) } : {},
      };
    },
  });
  pi.on("agent_end", () => refresh?.());
  pi.on("message_end", ({ message }) => {
    state.observe(message);
    refresh?.();
    // Publish the merged state after Pi delivers sibling tool results in order.
    if (store && message.role === "toolResult" && !message.isError && message.toolName === "investigation"
        && (message.details as { checkpoint?: Notes } | undefined)?.checkpoint) {
      try {
        store.save(state.log.notes());
      } catch {
        return { message: { ...message, content: [...message.content,
          { type: "text", text: "Saved in session only. Repository storage failed." }] } };
      }
    }
  });
  let reviewing = false;
  async function requestReview(ctx: ExtensionContext) {
    reviewing = true;
    try {
      const original = state.activity.find(event => event.notes?.objective)?.notes?.objective;
      return await review(pi, ctx, state.log.notes(), original, state.log.previousRevision());
    } finally {
      reviewing = false;
    }
  }
  if (level >= 1) pi.on("turn_end", (event, ctx) => {
    const content = state.finishTurn();
    const entries = content ? [{ type: "custom_message" as const, customType: reminderType, content, display: false }] : [];
    if (content) refresh?.();
    const advice = level >= 3 && event?.toolResults.length ? state.stallAdvice() : undefined;
    if (advice) {
      const message = { type: "custom_message" as const, customType: stallType, content: advice, display: false };
      entries.push(message);
      if (settings.autoReview && !reviewing && ctx.model && !ctx.signal?.aborted) {
        const current = state;
        return requestReview(ctx).then(answer => {
          if (state !== current || ctx.signal?.aborted) return;
          if (answer) message.content += opinionPrefix + JSON.stringify(answer.slice(0, 1200));
          state.markStall(message.content);
          refresh?.();
          return { entries };
        });
      }
      state.markStall(message.content);
      refresh?.();
    }
    if (entries.length) return { entries };
  });
  if (gated) pi.on("tool_call", event => {
    if (event.toolName === "investigation") return;
    const reason = state.blockReason(event.toolName);
    if (reason) return { block: true, reason };
  });
  pi.registerCommand("investigation", {
    description: "View live checkpoints, tool activity and notes. Options: on, off, summary, history [page], export, review (one model request).",
    handler: async (args, ctx) => {
      const storage = store ? "repo" : policy === "off" ? "off" : "session";
      const sub = args.trim();
      if (sub === "off") {
        state.disarm();
        if (policy !== "off") pi.appendEntry(controlType, { armed: false });
        refresh?.();
        return ctx.ui.notify("Investigation checkpoints and gating disabled for this session. Use /investigation on to re-enable.", "info");
      }
      if (sub === "on") {
        state.arm(true);
        if (policy !== "off") pi.appendEntry(controlType, { armed: true });
        refresh?.();
        return ctx.ui.notify("Investigation checkpoints and gating enabled for this session.", "info");
      }
      if (!sub && ctx.mode === "tui") {
        return showDashboard(ctx, () => state, storage, render => { refresh = render; });
      }
      if (!sub || sub === "summary") return ctx.ui.notify(storage + " | " + state.summary(), "info");
      if (sub === "review") {
        if (reviewing) return ctx.ui.notify("A review is already in progress.", "warning");
        await requestReview(ctx);
        return;
      }
      const history = /^history(?:\s+(\d+))?$/.exec(sub);
      if (history) {
        try {
          return ctx.ui.notify(state.log.page(Number(history[1] ?? 1)), "info");
        } catch (error) {
          return ctx.ui.notify(String(error), "warning");
        }
      }
      if (sub !== "export") return ctx.ui.notify("Use /investigation [on|off|summary|history [page]|export|review].", "warning");
      const dir = join(getAgentDir(), "investigation-exports");
      const path = join(dir, randomUUID() + ".json");
      const report = { version: 1, storage, sessionId: ctx.sessionManager.getSessionId(), ...state.metrics() };
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      ctx.ui.notify(path, "info");
    },
  });
  return true;
}
