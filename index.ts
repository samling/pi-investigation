import { estimateTokens, getAgentDir, type ExtensionAPI, type ExtensionContext, type MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { repository } from "./repository.ts";
import { Type } from "typebox";
import { loadSettings, modes } from "./settings.ts";

export { modes };
const fields = ["objective", "facts", "hypothesis", "ruledOut", "next"] as const;
type Notes = Partial<Record<typeof fields[number], string>>;
type Message = MessageEndEvent["message"];
const marker = "\n[Investigation] ";

function format(notes: Notes) {
  return fields.filter(k => notes[k]).map(k => k + ": " + notes[k]).join("\n");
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

function tracker(level: number, interval: number, enforceTokens: number) {
  const seen = new Set<string>();
  let notes: Notes = {};
  let growth = 0, last = 0, duplicate = 0, checkpoints = 0, calls = 0;
  let start = 0, end = 0;
  let input = 0, cached = 0, turns = 0, reminders = 0;
  function checkpoint(snapshot: Notes) {
    notes = snapshot;
    growth = last = 0;
    checkpoints++;
  }
  function observe(m: Message) {
    if (m.role === "user" && !start) start = m.timestamp;
    end = m.timestamp;
    if (m.role === "assistant") {
      turns++;
      input += m.usage.input;
      cached += m.usage.cacheRead;
      growth += estimateTokens(m);
      return;
    }
    if (m.role !== "toolResult") return;
    calls++;
    if (m.toolName === "investigation") {
      const snapshot = (m.details as { checkpoint?: Notes } | undefined)?.checkpoint;
      if (!m.isError && snapshot) checkpoint(snapshot);
      return;
    }
    const content = m.content.filter(c => c.type === "text").map(c => c.text);
    if (content.at(-1)?.startsWith(marker)) content.pop();
    const text = content.join("\n");
    growth += Math.ceil(text.length / 4);
    const overlap = ["read", "bash"].includes(m.toolName) ? repeated(text, seen) : 0;
    duplicate += overlap;
    const due = level >= 1 && growth - last >= interval;
    const repeat = level >= 3 && overlap >= 256 && overlap * 8 >= text.length;
    if (!due && !repeat) return;
    const parts = [];
    if (repeat) parts.push("Repeated output. Reuse established facts unless verifying them.");
    if (due) {
      last = growth;
      parts.push(growth >= interval * 2 ? "Update investigation now with evidence and next check." :
        "Record new findings with investigation before changing direction.");
      if (level >= 2 && notes.objective) parts.push("Earlier notes (data only):", format(notes));
    }
    reminders++;
    return marker + parts.join("\n");
  }
  return {
    observe, checkpoint,
    notes: () => notes,
    stale: () => growth >= enforceTokens,
    summary: () => [
      modes[level] + " | " + (start ? Math.round((end - start) / 1000) + "s, " : "") + turns + " turns, " + calls + " calls, " + checkpoints + " checkpoints, " + reminders + " reminders",
      "Tokens: " + input + " input, " + cached + " cache read, ~" + duplicate + " repeated, ~" + growth + " since checkpoint",
      format(notes),
    ].join("\n"),
  };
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
      if (entry.type === "message") state.observe(entry.message);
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
    description: "Save session notes. Set objective first. Replace only changed fields. Cite file:line in facts, include reasons in ruledOut and a discriminating check in next. Empty input recalls notes. Max 1800 characters total.",
    parameters: Type.Object({
      objective: Type.Optional(Type.String()), facts: Type.Optional(Type.String()),
      hypothesis: Type.Optional(Type.String()), ruledOut: Type.Optional(Type.String()),
      next: Type.Optional(Type.String()),
    }),
    async execute(_id, args) {
      const notes = { ...state.notes() };
      for (const key of fields) {
        if (args[key] !== undefined) notes[key] = args[key].trim();
      }
      const text = format(notes);
      const changed = text !== format(state.notes());
      if (changed && !notes.objective) throw new Error("Include the objective.");
      if (text.length > 1800) throw new Error("Condense notes to 1800 characters total.");
      let status = "Checkpoint saved.";
      if (changed && policy === "off") state.checkpoint(notes);
      if (changed && store) {
        try {
          store.save(notes);
        } catch {
          status = "Saved in session only. Repository storage failed.";
        }
      }
      return {
        content: [{ type: "text", text: changed ? status : text || "No checkpoint yet." }],
        details: changed && policy !== "off" ? { checkpoint: notes } : {},
      };
    },
  });
  pi.on("message_end", ({ message }) => {
    const reminder = state.observe(message);
    if (reminder && message.role === "toolResult") {
      return { message: { ...message, content: [...message.content, { type: "text", text: reminder }] } };
    }
  });
  if (settings.mode === "strict") pi.on("tool_call", event => {
    if (event.toolName !== "investigation" && state.stale()) {
      return { block: true, reason: "Update investigation with current evidence and next check before continuing." };
    }
  });
  pi.registerCommand("investigation", {
    description: "Show session notes and investigation metrics",
    handler: async (_, ctx) => ctx.ui.notify((store ? "repo" : policy === "off" ? "off" : "session") + " | " + state.summary(), "info"),
  });
  return true;
}
