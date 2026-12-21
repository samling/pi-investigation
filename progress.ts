import { normalize } from "node:path";
import type { evidence } from "./evidence.ts";

type Evidence = ReturnType<ReturnType<typeof evidence>["metrics"]>;
type Sample = { end: number; size: number; output: number; overlap: number; evidence: number; file: number; archived: number };
export const stallTokens = 48_000;
const windowSize = 24_000;
const percent = (part: number, total: number) => total ? Math.round(part * 1000 / total) / 10 : null;

export function progress() {
  const samples: Sample[] = [];
  const files = new Set<string>();
  let total = 0, lastResolution = 0, previousEvidence = 0, archived = 0;
  let recorded = false, previousExclusions = 0;

  function add(size: number, output = 0, overlap = 0, path?: string) {
    const before = files.size;
    if (path) files.add(normalize(path));
    total += size;
    samples.push({ end: total, size, output, overlap, file: files.size - before, evidence: 0, archived: 0 });
    while (samples.length && samples[0].end <= total - windowSize) samples.shift();
  }

  function save(stats: Evidence, resolved: boolean) {
    recorded = true;
    const count = stats.facts + stats.excludedCauses;
    if (resolved || stats.excludedCauses > previousExclusions) lastResolution = total;
    previousExclusions = stats.excludedCauses;
    add(0);
    const sample = samples.at(-1)!;
    sample.evidence = count - previousEvidence;
    if (stats.hypothesisChanges > archived) sample.archived = stats.hypothesisChanges;
    previousEvidence = count;
    archived = stats.hypothesisChanges;
  }

  function metrics(stats: Evidence, unresolved: number[]) {
    let output = 0, overlap = 0, evidence = 0, newFiles = 0, unresolvedChanges = 0;
    const size = Math.min(total, windowSize);
    for (const sample of samples) {
      // Estimate the part of a large output inside the window.
      const share = sample.size ? Math.min(1, (sample.end - total + size) / sample.size) : 1;
      output += sample.output * share;
      overlap += sample.overlap * share;
      evidence += sample.evidence;
      newFiles += sample.file;
      if (sample.archived && unresolved.includes(sample.archived)) unresolvedChanges++;
    }
    const gap = recorded ? total - lastResolution : null;
    const repeated = percent(overlap, output);
    const signals: string[] = [];
    if (size === windowSize && overlap >= 256 && overlap > 0.35 * output) signals.push("Repeated output above 35%");
    if (recorded && size === windowSize && !evidence) signals.push("No new facts or exclusions");
    if (unresolvedChanges >= 3) signals.push("3+ unresolved changes");
    if (gap !== null && gap >= stallTokens) signals.push("48k+ tokens without resolution or exclusion");
    return {
      windowTokens: size, repeatedOutputPercent: repeated, newReadFiles: newFiles,
      newEvidence: recorded ? evidence : null,
      evidencePer10k: recorded && size ? Math.round(evidence * 100_000 / size) / 10 : null,
      unresolvedChanges, tokensSinceResolutionOrExclusion: gap,
      reviewedUnresolved: stats.unresolvedHypotheses - stats.pendingReviews.length,
      resolutionPercent: percent(archived - stats.unresolvedHypotheses, archived), signals,
    };
  }
  return {
    add, save, metrics,
    stalled: () => recorded && total - lastResolution >= stallTokens,
    sinceResolution: () => (recorded ? total - lastResolution : 0),
  };
}
