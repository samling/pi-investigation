import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Notes } from "./evidence.ts";
import { requiresCheckpoint } from "./settings.ts";
import type { Tracker } from "./index.ts";

export type Activity = { call: number; time: number; tool: string; label: string; notes?: Notes };
const clean = (text: string) => replaceControlCharacters(stripTerminalSequences(text));
const quantity = (n: number, name: string) => n + " " + name + (n === 1 ? "" : "s");
const count = (n: number) => n.toLocaleString("en-US");
const tabs = ["Overview", "Timeline", "Notes"];

function sessionTime(start: number) {
  if (!Number.isFinite(start)) return "n/a";
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, "0")).join(":");
}

export async function showDashboard(ctx: ExtensionContext, current: () => Tracker, storage: string,
  subscribe: (render?: () => void) => void) {
  const start = Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? "");
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await ctx.ui.custom<void>((tui, theme, _, done) => {
      let tab = 0, offset = 0, height = 1, max = 0;
      let selected: number | undefined;
      const render = () => tui.requestRender();
      subscribe(render);
      if (Number.isFinite(start)) timer = setInterval(render, 1000);
      const accent = (text: string) => theme.fg("accent", text);
      const muted = (text: string) => theme.fg("muted", text);
      const saves = () => current().activity.filter(event => event.notes);

      const border = (text: string) => theme.fg("border", text);
      const warn = (text: string) => theme.fg("warning", text);
      const good = (text: string) => theme.fg("success", text);
      const pad = (s: string, width: number) => s + " ".repeat(Math.max(0, width - visibleWidth(s)));
      const pair = (left: string, right: string, width: number) =>
        visibleWidth(left) + visibleWidth(right) + 2 <= width
          ? pad(left, width - visibleWidth(right)) + right : left + "  " + right;

      function overview(width: number) {
        const state = current();
        const m = state.metrics();
        const latest = saves().at(-1);
        const growth = m.estimatedTokensSinceCheckpoint;
        const gated = requiresCheckpoint(m.mode);
        const due = state.untilReminder();
        const remaining = Math.max(0, m.enforceTokens - growth);
        const lines: string[] = [];
        const heading = (name: string, detail: string) => lines.push(pair(accent(theme.bold(name)), muted(detail), width));
        function metrics(...items: [string, string][]) {
          const cell = Math.floor(width / items.length);
          const parts = items.map(([label, value]) => muted(label + " ") + theme.bold(value));
          if (parts.every(part => visibleWidth(part) < cell)) {
            lines.push(parts.map((part, i) => i === parts.length - 1 ? part : pad(part, cell)).join(""));
          } else lines.push(parts.join("   "));
        }

        heading("Checkpoints", latest
          ? `Last save at call #${latest.call}  /  ${quantity(m.calls - latest.call, "call")} since` : "No checkpoint yet");
        if (due !== undefined) {
          const limit = gated ? m.enforceTokens : m.checkpointTokens;
          const progress = gated ? growth : limit - due;
          const ratio = Math.min(1, progress / limit);
          const value = `~${count(progress)} / ${count(limit)} tokens`;
          const size = Math.max(4, width - value.length - 9);
          const filled = Math.floor(ratio * size);
          const tint = gated && remaining === 0 ? warn : accent;
          const bar = tint("━".repeat(filled)) + border("─".repeat(size - filled));
          lines.push(bar + " " + tint((Math.floor(100 * ratio) + "%").padStart(4)) + "    " + value);
        } else lines.push(muted("Since last save  ") + `~${count(growth)} tokens`);
        if (gated && !remaining) lines.push(warn("Checkpoint required before other tools can run"));
        else if (due !== undefined) lines.push(muted(`Next reminder in ~${count(due)} tokens` +
          (gated ? `   /   Block in ~${count(remaining)} tokens` : `   /   ~${count(growth)} since last save`)));
        lines.push(pair(theme.bold(quantity(m.checkpoints, "save")) + muted(`   ${m.voluntary} voluntary   ${m.enforced} after a block`),
          m.blockedCalls ? warn(quantity(m.blockedCalls, "blocked call")) : muted("No blocked calls"), width));
        lines.push(muted(`${quantity(m.reminders, "reminder")} (~${count(m.estimatedReminderTokens)} tokens)   /   ${quantity(m.repeatedReads, "repeated read")} (~${count(m.estimatedRepeatedTokens)} tokens)`));
        if (tui.terminal.rows >= 25) lines.push("");
        heading("Session", `First prompt to last message: ${Math.floor(m.elapsedSeconds / 60)}m ${m.elapsedSeconds % 60}s`);
        metrics(["Turns", count(m.turns)], ["Tool calls", count(m.calls)], ["Cache hits", m.cacheHitPercent === null ? "n/a" : m.cacheHitPercent + "%"]);
        metrics(["Input", count(m.input)], ["Cache reads", count(m.cacheRead)], ["Cache writes", count(m.cacheWrite)]);
        lines.push(muted("Last response  ") + count(m.contextTokens) + " tokens" + muted("   Output  ") + count(m.output));
        const tools = [...state.tools].sort((a, b) => b[1] - a[1]);
        lines.push(tools.map(([name, n]) => muted(clean(name)) + " " + count(n)).join("   ") || muted("No tools used"));
        if (tui.terminal.rows >= 25) lines.push("");
        const first = m.firstHypothesisCall === null ? "" : `First hypothesis at call #${m.firstHypothesisCall}   /   `;
        if (m.stallPrompts || m.referenceWarnings) {
          lines.push(muted(`${quantity(m.stallPrompts, "stall prompt")}   /   ${quantity(m.automaticReviews, "automatic review")}   /   ${quantity(m.referenceWarnings, "reference warning")}`));
        }
        heading("Evidence", first + quantity(m.openQuestions, "open question"));
        metrics(["Fact lines", count(m.facts)], ["Exclusions", count(m.excludedCauses)], ["Refinements", count(m.hypothesisRefinements)], ["Archived", count(m.hypothesisChanges)]);
        const { hypothesis: active, insufficientEvidence } = state.log.notes();
        lines.push(active ? muted("Hypothesis  ") + truncateToWidth(clean(active), Math.max(1, width - 12)) :
          insufficientEvidence ? warn("Missing evidence  ") + truncateToWidth(clean(insufficientEvidence), Math.max(1, width - 18)) :
          m.firstHypothesisCall !== null ? muted("No active hypothesis") :
          (m.facts ? warn : muted)("No hypothesis recorded"));
        const p = m.progress;
        const evidence = p.newEvidence === null ? "No checkpoint" : quantity(p.newEvidence, "new evidence line");
        const repeated = p.repeatedOutputPercent === null ? "No reads" : p.repeatedOutputPercent + "% repeated";
        lines.push(muted(`Last ~${count(p.windowTokens)} tokens   /   ${evidence}   /   ${repeated}`));
        for (const signal of p.signals) lines.push(warn(signal));
        const pending = m.pendingReviews;
        const review = pending.length ? warn("Needs review: " + pending.map(id => "#" + id).join(", ")) : muted("No pending reviews");
        lines.push(pair(review, muted(`${m.unresolvedHypotheses} unresolved`), width));
        return lines;
      }

      function timeline(width: number) {
        const events = current().activity;
        if (!events.length) return [muted("No tool results yet.")];
        const showTime = width >= 48;
        const toolWidth = Math.min(22, Math.max(13, Math.floor(width / 4)));
        const columns = (call: string, time: string, tool: string, result: string) =>
          pad(call, 7) + (showTime ? pad(time, 11) : "") + pad(tool, toolWidth + 1) + result;
        const lines = [muted(columns("Call", "Time", "Tool", "Event"))];
        for (let i = events.length - 1; i >= 0; i--) {
          const event = events[i];
          const time = new Date(event.time).toTimeString().slice(0, 8);
          const label = event.notes ? good(theme.bold(event.label)) :
            event.label.startsWith("Blocked") || event.label.startsWith("Error") ? warn(event.label) : accent(event.label);
          const tool = truncateToWidth(clean(event.tool), toolWidth);
          lines.push(columns(event.notes ? good("#" + event.call) : muted("#" + event.call), muted(time), tool, label));
        }
        return lines;
      }

      function notes(width: number) {
        const entries = saves();
        const entry = entries.find(item => item.call === selected) ?? entries.at(-1);
        if (!entry?.notes) return [muted("No checkpoint yet.")];
        const title = `Checkpoint ${entries.indexOf(entry) + 1}/${entries.length}   Call #${entry.call}`;
        const lines = [pair(theme.bold(title), good(entry.label), width)];
        const labels = { objective: "Objective", hypothesis: "Hypothesis", insufficientEvidence: "Missing evidence", next: "Next check", facts: "Facts", ruledOut: "Excluded causes", questions: "Open questions" };
        for (const key of Object.keys(labels) as (keyof Notes)[]) {
          const value = entry.notes[key];
          if (value) lines.push("", accent(theme.bold(labels[key])), ...value.split("\n").map(clean));
        }
        return lines;
      }

      return {
        invalidate() {},
        handleInput(data) {
          if (matchesKey(data, "escape") || matchesKey(data, "q")) return done();
          if (matchesKey(data, "tab") || matchesKey(data, "right") || matchesKey(data, "left")) {
            tab = (tab + (matchesKey(data, "left") ? 2 : 1)) % tabs.length;
            offset = 0;
          } else if (tab === 2 && (matchesKey(data, "[") || matchesKey(data, "]"))) {
            const entries = saves();
            const index = selected === undefined ? entries.length - 1 : entries.findIndex(item => item.call === selected);
            const next = Math.max(0, index + (matchesKey(data, "[") ? -1 : 1));
            selected = next >= entries.length - 1 ? undefined : entries[next]?.call;
            offset = 0;
          } else if (matchesKey(data, "down")) offset++;
          else if (matchesKey(data, "up")) offset--;
          else if (matchesKey(data, "pageDown")) offset += height;
          else if (matchesKey(data, "pageUp")) offset -= height;
          else if (matchesKey(data, "home")) offset = 0;
          else if (matchesKey(data, "end")) offset = max;
          render();
        },
        render(width) {
          const narrow = width < 62;
          const margin = narrow ? " " : "  ";
          const inner = Math.max(1, width - 2 * (margin.length + 1));
          const row = (s: string) => truncateToWidth(
            border("│") + margin + pad(truncateToWidth(s, inner), inner) + margin + border("│"), width);
          const rule = (left: string, right: string) => border(left + "─".repeat(Math.max(0, width - 2)) + right);
          const m = current().metrics();
          const status = ctx.isIdle() ? muted("Idle") : good("Running");
          const clock = muted("Total ") + theme.bold(sessionTime(start));
          const context = status + muted(`  /  ${m.mode}  /  ${storage}`);
          const name = theme.bold("Investigation");
          const compact = visibleWidth(name + clock + context) + 5 > inner;
          const title = compact ? pair(inner < 30 ? status : name, clock, inner)
            : pair(name + "   " + clock, context, inner);
          const nav = tabs.map((name, i) => i === tab
            ? theme.bg("selectedBg", accent(theme.bold(" " + name + " "))) : muted(name)).join(narrow ? " " : "   ");
          const room = inner - visibleWidth(nav) - 3;
          const model = room > 10 && m.model ? muted(truncateToWidth(clean(m.model), room)) : "";
          const content = tab === 0 ? overview(inner) : tab === 1 ? timeline(inner) : notes(inner);
          if (compact) content.unshift(context);
          const body = content
            .flatMap(line => line ? wrapTextWithAnsi(line, inner) : [""]);
          height = Math.max(1, Math.min(20, tui.terminal.rows - 9, body.length));
          max = Math.max(0, body.length - height);
          offset = Math.min(max, Math.max(0, offset));
          const position = max ? muted(`${offset + 1}-${offset + height}/${body.length}`) : "";
          const key = (name: string, action: string) => accent(name) + muted(" " + action);
          const hints = [key("Esc", "close"), key("Tab", "view")];
          if (tab === 2) hints.push(key("[ ]", "checkpoint"));
          if (max) hints.push(key("Up/Down", "scroll"));
          while (hints.length > 1 && visibleWidth(hints.join("   ") + position) + 2 > inner) hints.pop();
          return [rule("╭", "╮"), row(title), row(pair(nav, model, inner)), rule("├", "┤"),
            ...body.slice(offset, offset + height).map(row),
            rule("├", "┤"), row(pair(hints.join("   "), position, inner)), rule("╰", "╯")];
        },
      };
    }, { overlay: true, overlayOptions: { width: 86, margin: 1 } });
  } finally {
    clearInterval(timer);
    subscribe();
  }
}
