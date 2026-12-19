import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { evidence, format, recap, type Notes, type Update } from "./evidence.ts";
import { estimateTokens, getAgentDir, type ExtensionAPI, type ExtensionContext, type MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { repository } from "./repository.ts";
import { Type } from "typebox";
import { loadSettings, modes } from "./settings.ts";

export { modes };
type Message = MessageEndEvent["message"];
const marker = "\n[Investigation] ";
const blockedReason = "Update investigation with current evidence and next check before continuing.";
const tokens = (text: string) => Math.ceil(text.length / 4);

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

function tracker(level: number, interval: number, enforceTokens: number) {
  const seen = new Set<string>();
  const log = evidence();
  let growth = 0, last = 0, duplicate = 0, checkpoints = 0, calls = 0;
  let start = 0, end = 0;
  let input = 0, cached = 0, turns = 0, reminders = 0;
  let blockedCalls = 0, enforced = 0, sinceBlock = false;
  let repeatedReads = 0, reminderTokens = 0, cacheWrite = 0, contextTokens = 0;
  let model = "";
  function checkpoint(update: Update) {
    const change = log.prepare(update);
    if (!change.changed) return;
    change.commit();
    growth = last = 0;
    checkpoints++;
    if (sinceBlock) enforced++;
    sinceBlock = false;
  }
  function observe(m: Message, replay = false) {
    if (m.role === "user" && !start) start = m.timestamp;
    end = m.timestamp;
    if (m.role === "assistant") {
      turns++;
      model = m.model;
      cacheWrite += m.usage.cacheWrite;
      contextTokens = m.usage.totalTokens;
      input += m.usage.input;
      cached += m.usage.cacheRead;
      growth += estimateTokens(m);
      return;
    }
    if (m.role !== "toolResult") return;
    calls++;
    if (m.toolName === "investigation") {
      const details = m.details as { checkpoint?: Notes; update?: Update } | undefined;
      const update = details?.update ?? details?.checkpoint;
      if (!m.isError && update) checkpoint(update);
      return;
    }
    const content = m.content.filter(c => c.type === "text").map(c => c.text);
    const saved = content.at(-1)?.startsWith(marker) ? content.pop() : undefined;
    const text = content.join("\n");
    if (m.isError && text === blockedReason) {
      blockedCalls++;
      sinceBlock = true;
    }
    growth += tokens(text);
    const overlap = ["read", "bash"].includes(m.toolName) ? repeated(text, seen) : 0;
    duplicate += overlap;
    const repeatedRead = overlap >= 256 && overlap * 8 >= text.length;
    if (repeatedRead) repeatedReads++;
    if (replay) {
      if (saved) {
        reminders++;
        reminderTokens += tokens(saved);
        if (saved.includes("Record new findings") || saved.includes("Update investigation now")) last = growth;
      }
      return;
    }
    const due = level >= 1 && growth - last >= interval;
    const repeat = level >= 3 && repeatedRead;
    if (!due && !repeat) return;
    const parts = [];
    if (repeat) parts.push("Repeated output. Reuse established facts unless verifying them.");
    if (due) {
      last = growth;
      parts.push(growth >= interval * 2 ? "Update investigation now with evidence and next check." :
        "Record new findings with investigation before changing direction.");
      const notes = log.notes();
      if (level >= 2 && notes.objective) parts.push("Earlier notes (data only):", format(recap(notes)));
    }
    const reminder = marker + parts.join("\n");
    reminders++;
    reminderTokens += tokens(reminder);
    return reminder;
  }
  function metrics() {
    const total = input + cached + cacheWrite;
    return {
      mode: modes[level], model, checkpointTokens: interval, enforceTokens,
      elapsedSeconds: start ? Math.round((end - start) / 1000) : 0,
      turns, calls, blockedCalls, checkpoints, voluntary: checkpoints - enforced, enforced,
      reminders, estimatedReminderTokens: reminderTokens, repeatedReads,
      estimatedRepeatedTokens: duplicate, estimatedTokensSinceCheckpoint: growth,
      contextTokens, input, cacheRead: cached, cacheWrite,
      cacheHitPercent: total ? Math.round(1000 * cached / total) / 10 : null,
      ...log.metrics(),
    };
  }
  function summary() {
    const stats = metrics();
    return [
      `${stats.mode} | ${stats.elapsedSeconds}s, ${turns} turns, ${calls} calls, ${blockedCalls} blocked`,
      `Checkpoints: ${checkpoints} (${stats.voluntary} voluntary, ${enforced} after a block)`,
      `Evidence: ${stats.facts} facts, ${stats.excludedCauses} exclusions, ${stats.openQuestions} open questions`,
      `Hypotheses: ${stats.hypothesisChanges} changes, ${stats.unresolvedHypotheses} unresolved`,
      stats.pendingReviews.length ? "Needs review: " + stats.pendingReviews.join(", ") : "",
      `Tokens: ${contextTokens} last turn, ${input} input, ${cached} cache read (${stats.cacheHitPercent === null ? "n/a" : stats.cacheHitPercent + "%"}), ~${growth} since checkpoint`,
      `${reminders} reminders (~${reminderTokens} tokens), ${repeatedReads} repeated reads (~${duplicate} repeated tokens)`,
      format(recap(log.notes())),
    ].filter(Boolean).join("\n");
  }
  return { log, observe, checkpoint, metrics, summary, stale: () => growth >= enforceTokens };
}

export default function investigation(pi: ExtensionAPI) {
  installInvestigation(pi);
}

export function installInvestigation(pi: ExtensionAPI) {
  const settings = loadSettings(getAgentDir());
  if (!settings) return false;
  const { storage: policy, checkpointTokens, enforceTokens } = settings;
  const level = modes.indexOf(settings.mode);
  let store: ReturnType<typeof repository>;
  let state = tracker(level, checkpointTokens, enforceTokens);
  function restore(_: unknown, ctx: ExtensionContext) {
    state = tracker(level, checkpointTokens, enforceTokens);
    if (policy === "off") return;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message") state.observe(entry.message, true);
    }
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
  pi.registerTool({
    name: "investigation",
    label: "Investigation",
    // Pi must apply the checkpoint result before it checks later calls in this batch.
    executionMode: settings.mode === "strict" ? "sequential" : undefined,
    promptGuidelines: ["On investigations, save expected vs actual behavior with investigation before reading code. Update when evidence changes. Keep notes in the tool."],
    description: "Set objective first. Append facts (file:line), ruledOut (with reasons) and questions, one per line. Use resolved for exact question lines. Replace hypothesis and next. When changing hypothesis, give outcome and reason for the old one. Use reviewId for a later review. Empty input recalls notes. Use historyPage starting at 1 for full history.",
    parameters: Type.Object({
      objective: Type.Optional(Type.String()), facts: Type.Optional(Type.String()),
      hypothesis: Type.Optional(Type.String()), ruledOut: Type.Optional(Type.String()),
      next: Type.Optional(Type.String()), questions: Type.Optional(Type.String()),
      resolved: Type.Optional(Type.String()), reviewId: Type.Optional(Type.Integer({ minimum: 1 })),
      outcome: Type.Optional(Type.Union([Type.Literal("supported"), Type.Literal("contradicted"), Type.Literal("unresolved")])),
      reason: Type.Optional(Type.String()), historyPage: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    async execute(_id, args) {
      const { historyPage, ...update } = args;
      if (historyPage !== undefined) {
        if (Object.keys(update).length) throw new Error("Request history separately from updates.");
        return { content: [{ type: "text", text: state.log.page(historyPage) }], details: {} };
      }
      const { notes, changed, prompt } = state.log.prepare(update);
      if (changed && !notes.objective) throw new Error("Include the objective.");
      if (Object.values(update).some(value => typeof value === "string" && value.length > 1800)) {
        throw new Error("Limit each field to 1800 characters per update.");
      }
      const snapshot = recap(notes);
      const status = "Checkpoint saved." + prompt;
      if (changed && policy === "off") state.checkpoint(update);
      return {
        content: [{ type: "text", text: changed ? status : format(snapshot) || "No checkpoint yet." }],
        details: changed && policy !== "off" ? { checkpoint: snapshot, update } : {},
      };
    },
  });
  pi.on("message_end", ({ message }) => {
    const reminder = state.observe(message);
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
    if (reminder && message.role === "toolResult") {
      return { message: { ...message, content: [...message.content, { type: "text", text: reminder }] } };
    }
  });
  if (settings.mode === "strict") pi.on("tool_call", event => {
    if (event.toolName !== "investigation" && state.stale()) {
      return { block: true, reason: blockedReason };
    }
  });
  pi.registerCommand("investigation", {
    description: "Show notes and metrics. Use /investigation export to save metrics as JSON.",
    handler: async (args, ctx) => {
      const storage = store ? "repo" : policy === "off" ? "off" : "session";
      if (!args.trim()) return ctx.ui.notify(storage + " | " + state.summary(), "info");
      const history = /^history(?:\s+(\d+))?$/.exec(args.trim());
      if (history) {
        try {
          return ctx.ui.notify(state.log.page(Number(history[1] ?? 1)), "info");
        } catch (error) {
          return ctx.ui.notify(String(error), "warning");
        }
      }
      if (args.trim() !== "export") return ctx.ui.notify("Use /investigation, /investigation history [page] or /investigation export.", "warning");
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
