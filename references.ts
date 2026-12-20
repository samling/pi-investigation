import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";

const citation = /(?:^|[\s(`[])([\w./-]+\.[a-zA-Z0-9]+):(\d+)(?:-(\d+))?\b/g;
const maxBytes = 1024 * 1024;

async function source(root: string, path: string) {
  const file = resolve(root, path);
  if (await realpath(file) !== file) return;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return;
    const bytes = Buffer.alloc(stat.size);
    if ((await handle.read(bytes)).bytesRead !== bytes.length || bytes.includes(0)) return;
    const lines = bytes.toString().split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines;
  } finally {
    await handle.close();
  }
}

export async function checkReferences(cwd: string, facts: string) {
  const warnings: string[] = [];
  const files = new Map<string, string[] | undefined>();
  const root = await realpath(cwd).catch(() => undefined);
  if (!root) return warnings;
  for (const line of facts.split("\n")) {
    const matches = [...line.matchAll(citation)];
    for (const match of matches) {
      const [, path, start, end] = match;
      const label = path + ":" + start + (end ? "-" + end : "");
      if (warnings.length >= 3) return warnings;
      if (path.startsWith("/") || path.split("/").some(p => p.startsWith(".") && p !== ".")) continue;
      if (!files.has(path)) {
        if (files.size >= 6) continue;
        files.set(path, await source(root, path).catch(() => undefined));
      }
      const lines = files.get(path);
      const first = Number(start), last = Number(end ?? start);
      if (!lines) warnings.push(label + " could not be checked");
      else if (first < 1 || last < first || last > lines.length) warnings.push(label + " has an invalid range");
      else if (matches.length === 1) {
        const snippet = lines.slice(first - 1, last).join("\n");
        const name = line.slice(match.index! + match[0].length).match(/\b[a-zA-Z]\w*_[a-zA-Z]\w*\b/)?.[0];
        if (name && !snippet.includes(name)) {
          warnings.push(label + " does not contain " + name.slice(0, 80));
        }
      }
    }
  }
  return warnings;
}
