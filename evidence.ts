const fields = ["objective", "facts", "hypothesis", "insufficientEvidence", "ruledOut", "questions", "next"] as const;
export type Notes = Partial<Record<typeof fields[number], string>>;
export type Update = Notes & {
  resolved?: string;
  hypothesisAction?: "refine" | "replace" | "resolve";
  reviewId?: number;
  outcome?: "supported" | "contradicted" | "unresolved";
  reason?: string;
};
type Transition = {
  id: number;
  hypothesis: string;
  revisions: string[];
  outcome: NonNullable<Update["outcome"]>;
  reason?: string;
};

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

const resolveHint = 'Use {"hypothesisAction":"resolve","outcome":"supported","reason":"file:line evidence"} or use "contradicted".';

export function evidence() {
  let notes: Notes = {};
  let history: Transition[] = [];
  let revisions: string[] = [];
  let refinements = 0, refinementsWithoutEvidence = 0;
  let evidenceSinceHypothesis = false;
  let explored = false;

  function prepare(args: Update, { strict = false, requireReview = false } = {}) {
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
    if (args.hypothesis?.trim() && args.insufficientEvidence?.trim()) {
      throw new Error("Do not supply both hypothesis and insufficientEvidence.");
    }
    if (args.hypothesis?.trim()) delete next.insufficientEvidence;
    if (args.insufficientEvidence?.trim()) delete next.hypothesis;
    const previous = notes.hypothesis;
    const action = args.hypothesisAction;
    const resolving = action === "resolve";
    const initialHint = 'Set an initial hypothesis without hypothesisAction, outcome or reason. Use ' +
      JSON.stringify({ ...(!notes.objective && { objective: "expected vs actual" }), hypothesis: "suspected cause", next: "test" }) + ".";
    if (action && !previous) throw new Error(initialHint);
    if (action && args.reviewId !== undefined) throw new Error("Review older hypotheses separately.");
    if (resolving) {
      if (args.hypothesis !== undefined || args.insufficientEvidence !== undefined) {
        throw new Error("Omit hypothesis and insufficientEvidence when resolving. " + resolveHint);
      }
      if (!["supported", "contradicted"].includes(args.outcome ?? "") || !args.reason?.trim()) {
        throw new Error("To resolve, give a supported or contradicted outcome and a reason. " + resolveHint);
      }
      delete next.hypothesis;
      if (args.next === undefined) delete next.next;
    } else if (action && !args.hypothesis?.trim()) {
      throw new Error("Supply the new hypothesis text to refine or replace it.");
    }
    if (action === "refine" && (args.outcome !== undefined || args.reason !== undefined)) {
      throw new Error("Omit outcome and reason for a refinement. Use replace or resolve to review the current hypothesis.");
    }
    if (action === "replace" && previous === next.hypothesis) throw new Error("Supply a different hypothesis to replace it.");
    const changed = previous && previous !== next.hypothesis;
    const refining = changed && action === "refine";
    const closing = changed && !refining;
    const newEvidence = next.facts !== notes.facts || next.ruledOut !== notes.ruledOut;
    const lacksEvidence = refining && !newEvidence && !evidenceSinceHypothesis;
    if (requireReview && lacksEvidence) {
      throw new Error("No changes saved. Include a new observation in facts (file:line) or an exclusion in ruledOut. " +
        "If evidence is unchanged, omit hypothesis and hypothesisAction. Give one test in next.");
    }
    if (closing && (strict || requireReview)) {
      if (requireReview && next.hypothesis && !action) {
        throw new Error('No changes saved. For the same cause, retry with hypothesisAction="refine". ' +
          'For a new cause, use hypothesisAction="replace" with outcome and reason for the old cause. ' +
          'If the alternative is untested, omit hypothesis and add it to questions.');
      }
      if (args.reviewId !== undefined && (requireReview || args.reviewId !== history.length + 1)) {
        throw new Error("Review older hypotheses separately. Omit reviewId when replacing the current hypothesis.");
      }
      if (!args.outcome || !args.reason?.trim()) {
        throw new Error("No changes saved. Give the old cause an outcome and reason. " +
          "Use supported or contradicted with evidence. For unresolved, explain what evidence is missing.");
      }
    }
    const transitions = [...history];
    let reviewed = false;
    if (closing) transitions.push({ id: history.length + 1, hypothesis: previous, revisions, outcome: "unresolved" });
    if (args.outcome) {
      const id = args.reviewId ?? (closing ? transitions.length : 0);
      const entry = transitions[id - 1];
      if (!entry) {
        const archive = history.length ? "Read historyPage 1 for archived reviewId values. " : "No archived hypotheses. ";
        throw new Error(archive + (previous ? "For the active hypothesis, omit reviewId. " + resolveHint : initialHint));
      }
      const reason = args.reason?.trim();
      if (!reason) throw new Error("Include a reason for the outcome.");
      reviewed = entry.outcome !== args.outcome || entry.reason !== reason;
      transitions[id - 1] = { ...entry, outcome: args.outcome, reason };
    } else if (args.reviewId !== undefined || args.reason !== undefined) {
      throw new Error("Include an outcome with the review.");
    }
    const changes = fields.filter(key => (notes[key] ?? "") !== (next[key] ?? ""));
    const substantive = changes.some(key => key !== "objective");
    if (strict && !explored && notes.objective && changes.length && !substantive) {
      throw new Error("Include investigation progress when revising the objective.");
    }
    if (strict && explored && changes.length && !resolving) {
      if (!next.hypothesis && !args.insufficientEvidence?.trim()) {
        throw new Error("No changes saved. Provide a hypothesis or explain what is missing in insufficientEvidence. Include the next check in next.");
      }
      if (!next.next) throw new Error("No changes saved. Use next to describe a check that tests the hypothesis or supplies the missing evidence.");
    }
    const prompt = closing && !transitions.at(-1)?.reason
      ? ` Review hypothesis #${transitions.length} ("${previous.slice(0, 160)}"). Supply reviewId, outcome and reason.`
      : "";
    return {
      notes: next, prompt,
      resolvedHypothesis: reviewed && args.outcome !== "unresolved" &&
        history[(args.reviewId ?? transitions.length) - 1]?.outcome !== args.outcome,
      changed: reviewed || changes.length > 0,
      commit() {
        if (refining) {
          revisions.push(previous);
          refinements++;
          if (lacksEvidence) refinementsWithoutEvidence++;
        } else if (closing) revisions = [];
        evidenceSinceHypothesis = !!previous && previous === next.hypothesis && (newEvidence || evidenceSinceHypothesis);
        notes = next;
        history = transitions;
        explored ||= substantive;
      },
    };
  }

  function pendingReminder() {
    const pending = history.filter(entry => !entry.reason);
    if (!pending.length) return "";
    const ids = pending.slice(0, 3).map(entry => "#" + entry.id).join(", ");
    const more = pending.length > 3 ? " and " + (pending.length - 3) + " more" : "";
    const first = pending[0];
    const excerpt = first.hypothesis.replace(/\s+/g, " ").slice(0, 120);
    return `Pending reviews: ${ids}${more}. Review #${first.id} (${JSON.stringify(excerpt)}) separately with reviewId, outcome and reason.`;
  }

  function page(number: number) {
    const text = [
      ...history.flatMap(h => [
        ...h.revisions.map((text, i) => `#${h.id} revision ${i + 1}: ${text}`),
        `#${h.id} ${h.outcome}: ${h.hypothesis} (${h.reason || "needs review"})`,
      ]),
      ...revisions.map((text, i) => `Active revision ${i + 1}: ${text}`),
      format(notes),
    ].join("\n");
    const count = Math.max(1, Math.ceil(text.length / 1700));
    if (!Number.isInteger(number) || number < 1 || number > count) throw new Error(`Choose a page from 1 to ${count}.`);
    return `History ${number}/${count}\n` + text.slice((number - 1) * 1700, number * 1700);
  }

  return {
    prepare, page, pendingReminder,
    explored: () => explored,
    unresolved: () => history.filter(h => h.outcome === "unresolved").map(h => h.id),
    notes: () => notes,
    previousRevision: () => revisions.at(-1),
    metrics: () => ({
      facts: lines(notes.facts).length, excludedCauses: lines(notes.ruledOut).length,
      openQuestions: lines(notes.questions).length, hypothesisChanges: history.length,
      hypothesisRefinements: refinements, refinementsWithoutEvidence,
      unresolvedHypotheses: history.filter(h => h.outcome === "unresolved").length,
      pendingReviews: history.filter(h => !h.reason).map(h => h.id),
    }),
  };
}
