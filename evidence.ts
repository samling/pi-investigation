const fields = ["objective", "facts", "hypothesis", "ruledOut", "questions", "next"] as const;
export type Notes = Partial<Record<typeof fields[number], string>>;
export type Update = Notes & {
  resolved?: string;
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

export function evidence() {
  let notes: Notes = {};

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
    return {
      notes: next,
      changed: fields.some(key => (notes[key] ?? "") !== (next[key] ?? "")),
      commit() { notes = next; },
    };
  }

  function page(number: number) {
    const text = format(notes);
    const count = Math.max(1, Math.ceil(text.length / 1700));
    if (!Number.isInteger(number) || number < 1 || number > count) throw new Error(`Choose a page from 1 to ${count}.`);
    return `History ${number}/${count}\n` + text.slice((number - 1) * 1700, number * 1700);
  }

  return {
    prepare, page,
    notes: () => notes,
  };
}
