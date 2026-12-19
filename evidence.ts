const fields = ["objective", "facts", "hypothesis", "ruledOut", "questions", "next"] as const;
export type Notes = Partial<Record<typeof fields[number], string>>;
export type Update = Notes & {
  resolved?: string;
  reviewId?: number;
  outcome?: "supported" | "contradicted" | "unresolved";
  reason?: string;
};
type Transition = { id: number; hypothesis: string; outcome: NonNullable<Update["outcome"]>; reason?: string };

const lines = (text = "") => text.split("\n").map(line => line.trim()).filter(Boolean);
const unique = (old = "", added = "") => [...new Set([...lines(old), ...lines(added)])].join("\n");

export function format(notes: Notes) {
  return fields.filter(k => notes[k]).map(k => k + ": " + notes[k]).join("\n");
}

export function recap(notes: Notes) {
  if (format(notes).length <= 1800) return notes;
  const result: Notes = {};
  let left = 1800;
  const keys = fields.filter(k => notes[k]);
  for (const [i, key] of keys.entries()) {
    const value = notes[key]!;
    const limit = Math.floor(left / (keys.length - i)) - key.length - 3;
    result[key] = value.length <= limit ? value :
      key === "facts" || key === "ruledOut" || key === "questions"
        ? "..." + value.slice(3 - limit) : value.slice(0, limit - 3) + "...";
    left -= key.length + 3 + result[key]!.length;
  }
  return result;
}

export function evidence() {
  let notes: Notes = {};
  let history: Transition[] = [];

  function prepare(args: Update) {
    const next = { ...notes };
    for (const key of fields) {
      const value = args[key]?.trim();
      if (value === undefined) continue;
      if (key === "facts" || key === "ruledOut" || key === "questions") {
        if (value) next[key] = unique(notes[key], value);
      } else next[key] = value;
    }
    if (args.resolved) {
      const resolved = new Set(lines(args.resolved));
      const pending = lines(next.questions);
      if ([...resolved].some(q => !pending.includes(q))) throw new Error("Use the exact text of each open question.");
      next.questions = pending.filter(q => !resolved.has(q)).join("\n");
    }
    const previous = notes.hypothesis;
    const changed = previous && previous !== next.hypothesis;
    const transitions = [...history];
    let reviewed = false;
    if (changed) transitions.push({ id: history.length + 1, hypothesis: previous, outcome: "unresolved" });
    if (args.outcome) {
      const id = args.reviewId ?? (changed ? transitions.length : 0);
      const entry = transitions[id - 1];
      if (!entry) throw new Error("Specify a valid reviewId or replace the active hypothesis.");
      const reason = args.reason?.trim();
      if (!reason) throw new Error("Include a reason for the outcome.");
      reviewed = entry.outcome !== args.outcome || entry.reason !== reason;
      transitions[id - 1] = { ...entry, outcome: args.outcome, reason };
    } else if (args.reviewId !== undefined || args.reason !== undefined) {
      throw new Error("Include an outcome with the review.");
    }
    const prompt = changed && !transitions.at(-1)?.reason
      ? ` Review hypothesis #${transitions.length} ("${previous.slice(0, 160)}"). Supply reviewId, outcome and reason.`
      : "";
    return {
      notes: next, prompt,
      changed: reviewed || fields.some(key => (notes[key] ?? "") !== (next[key] ?? "")),
      commit() { notes = next; history = transitions; },
    };
  }

  function page(number: number) {
    const text = [
      ...history.map(h => `#${h.id} ${h.outcome}: ${h.hypothesis} (${h.reason || "needs review"})`),
      format(notes),
    ].join("\n");
    const count = Math.max(1, Math.ceil(text.length / 1700));
    if (!Number.isInteger(number) || number < 1 || number > count) throw new Error(`Choose a page from 1 to ${count}.`);
    return `History ${number}/${count}\n` + text.slice((number - 1) * 1700, number * 1700);
  }

  return {
    prepare, page,
    notes: () => notes,
    metrics: () => ({
      facts: lines(notes.facts).length, excludedCauses: lines(notes.ruledOut).length,
      openQuestions: lines(notes.questions).length, hypothesisChanges: history.length,
      unresolvedHypotheses: history.filter(h => h.outcome === "unresolved").length,
      pendingReviews: history.filter(h => !h.reason).map(h => h.id),
    }),
  };
}
