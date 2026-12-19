import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "pi-test-"));
const agent = join(temp, "agent");
mkdirSync(agent);
process.env.PI_CODING_AGENT_DIR = agent;
test.beforeEach(() => { process.env.PI_INVESTIGATION_STORAGE = "session"; });
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
const { default: install } = await import("../index.ts");

function setup(mode, tools = {}) {
  if (mode === undefined) delete process.env.PI_WORKING_METHOD;
  else process.env.PI_WORKING_METHOD = mode;
  const hooks = {};
  install({
    on(name, handler) { hooks[name] = handler; },
    registerCommand(_, command) { hooks.command = command.handler; },
    registerTool(tool) {
      tools[tool.name] = tool;
      hooks[tool.name === "investigation" ? "execute" : tool.name] = args => tool.execute("call", args);
    },
  });
  return hooks;
}

const fixture = Array.from({ length: 1100 }, (_, i) => "example line of source code number " + i);
const read = (lines = fixture) => ({
  role: "toolResult", toolName: "bash", content: [{ type: "text", text: lines.join("\n") }],
});
async function save(hooks, data) {
  const message = { role: "toolResult", toolName: "investigation", ...await hooks.execute(data) };
  hooks.message_end({ message });
  return { type: "message", message };
}

test("legacy modes register nothing", () => {
  for (const mode of ["", "remind", "enforce"]) assert.deepEqual(setup(mode), {});
});

test("branch restore excludes abandoned checkpoints and partial updates preserve facts", async () => {
  const hooks = setup("investigate");
  const entry = await save(hooks, { objective: "first", facts: "a.c:21" });
  await save(hooks, { objective: "second" });
  hooks.session_tree({}, { sessionManager: { getBranch: () => [entry] } });
  const result = await hooks.execute({ next: "verify" });
  assert.deepEqual(result.details.checkpoint, { objective: "first", facts: "a.c:21", next: "verify" });
  await assert.rejects(hooks.execute({ facts: "x".repeat(1801) }));
});

test("stages add nudges, recaps, then overlap detection for shifted ranges", async () => {
  for (const mode of ["checkpoint", "nudge", "recap", "investigate"]) {
    const hooks = setup(mode);
    await save(hooks, { objective: "diagnose" });
    const result = hooks.message_end({ message: read() });
    assert.equal(!!result, mode !== "checkpoint");
    assert.equal(!!result?.message.content.at(-1).text.includes("diagnose"), ["recap","investigate"].includes(mode));
    const repeat = hooks.message_end({ message: read(fixture.slice(3, 240)) });
    assert.equal(!!repeat, mode === "investigate");
  }
});

test("only strict checkpoints require sequential batches", () => {
  for (const mode of ["checkpoint", "nudge", "recap", "investigate", "strict"]) {
    const tools = {};
    setup(mode, tools);
    assert.equal(tools.investigation.executionMode, mode === "strict" ? "sequential" : undefined);
  }
});

test("only changed notes release strict gate, including on resume", async () => {
  const hooks = setup("strict");
  const entry = await save(hooks, { objective: "test" });
  const branch = [entry, ...Array.from({length: 3}, () => ({ type: "message", message: read() }))];
  hooks.session_start({}, { sessionManager: { getBranch: () => branch } });
  await save(hooks, {});
  await save(hooks, { objective: "test" });
  assert.ok(hooks.tool_call({ toolName: "read" }).block);
  assert.equal(hooks.tool_call({ toolName: "investigation" }), undefined);
  await save(hooks, { facts: "test.c:12" });
  assert.equal(hooks.tool_call({ toolName: "read" }), undefined);
});

function repo(name) {
  const path = join(temp, name);
  execFileSync("git", ["init", "-q", path]);
  return path;
}

function launch(cwd, id, policy, persisted = true) {
  if (policy) process.env.PI_INVESTIGATION_STORAGE = policy;
  else delete process.env.PI_INVESTIGATION_STORAGE;
  const hooks = setup("investigate");
  hooks.session_start({}, { cwd, sessionManager: {
    getBranch: () => [], getSessionId: () => id,
    getSessionFile: () => persisted ? "session.jsonl" : undefined,
  }});
  return hooks;
}

const output = async result => JSON.parse((await result).content[0].text.split("\n")[1]);

test("fresh sessions can search current checkout findings without exposing hypotheses", async () => {
  const cwd = repo("example");
  const sub = join(cwd, "sub");
  mkdirSync(sub);
  const first = launch(cwd, "first");
  await save(first, { objective: "cache", facts: "renderer:42", hypothesis: "private", next: "private" });
  const batch = await Promise.all([
    first.execute({ facts: "renderer:43" }),
    first.execute({ ruledOut: "allocation" }),
  ]);
  for (const result of batch) {
    first.message_end({ message: { role: "toolResult", toolName: "investigation", ...result } });
  }
  assert.deepEqual(await output(first.list_investigations({})), []);
  const second = launch(sub, "second");
  const list = await output(second.list_investigations({ query: "renderer" }));
  assert.equal(list.length, 1);
  assert.equal(list[0].facts, undefined);
  const previous = await output(second.read_investigation({ id: list[0].id }));
  assert.equal(previous.facts, "renderer:42\nrenderer:43");
  assert.equal(previous.ruledOut, "allocation");
  assert.equal(previous.hypothesis, undefined);
  assert.equal(previous.next, undefined);
  assert.ok(previous.updated && previous.branch && previous.commit);
  await assert.rejects(second.read_investigation({ id: "../../etc" }));
  assert.deepEqual(await output(launch(repo("other"), "third").list_investigations({})), []);
  assert.deepEqual(readdirSync(cwd).sort(), [".git", "sub"]);
});

test("session, off and non-persistent runs stay isolated", async () => {
  const cwd = repo("benchmark");
  for (const policy of ["session", "off", "repo"]) {
    const hooks = launch(cwd, policy, policy, policy !== "repo");
    assert.equal(hooks.list_investigations, undefined);
    const entry = await save(hooks, { objective: "secret" });
    assert.equal(!!entry.message.details.checkpoint, policy !== "off");
    assert.match((await hooks.execute({})).content[0].text, /secret/);
  }
  assert.deepEqual(await output(launch(cwd, "fresh").list_investigations({})), []);
});

async function report(hooks) {
  let path;
  await hooks.command("export", {
    sessionManager: { getSessionId: () => "test" },
    ui: { notify(value) { path = value; } },
  });
  return JSON.parse(readFileSync(path, "utf8"));
}

test("evidence accumulates across checkpoints and survives branch replay with a bounded recap", async () => {
  const hooks = setup("strict");
  const branch = [];
  for (let i = 0; i < 5; i++) {
    const entry = await save(hooks, {
      objective: "find cause", facts: "same fact\n" + i + ".c:11 " + "a".repeat(800),
      ruledOut: "race\ncase " + i,
    });
    assert.ok(entry.message.details.checkpoint.facts.length < 1800);
    branch.push(entry);
  }
  const restored = setup("strict");
  restored.session_start({}, { sessionManager: { getBranch: () => branch } });
  assert.ok((await restored.execute({})).content[0].text.length <= 1800);
  const stats = await report(restored);
  assert.equal(stats.facts, 6);
  assert.equal(stats.excludedCauses, 6);
  for (let i = 0; i < 3; i++) restored.message_end({ message: read() });
  const text = (await restored.execute({ historyPage: 1 })).content[0].text;
  assert.match(text, /0\.c:11/);
  assert.match((await restored.execute({ historyPage: 3 })).content[0].text, /case 4/);
  await save(restored, { facts: "  same fact ", ruledOut: "race" });
  assert.ok(restored.tool_call({ toolName: "read" }).block);
  await assert.rejects(restored.execute({ historyPage: 1, next: "mixed" }));
});

test("hypothesis reviews and open questions follow the active branch", async () => {
  const hooks = setup("investigate");
  const first = await save(hooks, { objective: "why", hypothesis: "race", questions: "when?\nwhy?" });
  const second = await save(hooks, { hypothesis: "cache", resolved: "when?" });
  assert.match(second.message.content[0].text, /Review hypothesis #1/);
  assert.equal(second.message.details.checkpoint.questions, "why?");
  assert.deepEqual((await report(hooks)).pendingReviews, [1]);
  await assert.rejects(hooks.execute({ reviewId: 4, outcome: "supported", reason: "test" }));
  await assert.rejects(hooks.execute({ resolved: "unknown?" }));
  await assert.rejects(hooks.execute({ reviewId: 1, outcome: "contradicted" }));
  await save(hooks, { reviewId: 1, outcome: "contradicted", reason: "single thread" });
  await save(hooks, { hypothesis: "stale cache", outcome: "supported", reason: "trace" });
  const page = (await hooks.execute({ historyPage: 1 })).content[0].text;
  assert.match(page, /#1 contradicted: race \(single thread\)/);
  assert.match(page, /#2 supported: cache/);
  let display;
  await hooks.command("history 1", { ui: { notify(text) { display = text; } } });
  assert.equal(display, page);
  const stats = await report(hooks);
  assert.equal(stats.hypothesisChanges, 2);
  assert.equal(stats.unresolvedHypotheses, 0);
  assert.equal(stats.openQuestions, 1);
  hooks.session_tree({}, { sessionManager: { getBranch: () => [first, second] } });
  assert.deepEqual((await report(hooks)).pendingReviews, [1]);
  assert.doesNotMatch((await hooks.execute({ historyPage: 1 })).content[0].text, /single thread/);
});

test("metrics count real blocks and reminders once, omit notes and survive replay", async () => {
  const hooks = setup("strict");
  const entries = [];
  function emit(message) {
    const result = hooks.message_end({ message });
    entries.push({ type: "message", message: result?.message ?? message });
  }
  entries.push(await save(hooks, { objective: "secret-note" }));
  emit({ role: "assistant", content: [], model: "test-model", usage: {
    input: 10, cacheWrite: 10, cacheRead: 80, totalTokens: 110,
  } });
  for (let i = 0; i < 3; i++) emit(read());
  const block = hooks.tool_call({ toolName: "read" });
  for (let i = 0; i < 2; i++) emit({ ...read([block.reason]), isError: true });
  emit({ ...read(["another error"]), isError: true });
  entries.push(await save(hooks, { facts: "secret-note" }));
  const stats = await report(hooks);
  assert.equal(stats.voluntary, 1);
  assert.equal(stats.enforced, 1);
  assert.equal(stats.blockedCalls, 2);
  assert.equal(stats.repeatedReads, 2);
  assert.equal(stats.reminders, 3);
  assert.ok(stats.estimatedReminderTokens > 0);
  assert.equal(stats.cacheHitPercent, 80);
  assert.equal(stats.contextTokens, 110);
  assert.doesNotMatch(JSON.stringify(stats), /secret-note/);
  hooks.session_tree({}, { sessionManager: { getBranch: () => entries } });
  assert.deepEqual(await report(hooks), stats);
});

test("legacy snapshots recover earlier evidence and session-only reviews remain private", async () => {
  const hooks = setup("investigate");
  const branch = ["old", "new"].map(facts => ({ type: "message", message: {
    role: "toolResult", toolName: "investigation", details: { checkpoint: { objective: "why", facts } },
  } }));
  hooks.session_start({}, { sessionManager: { getBranch: () => branch } });
  assert.match((await hooks.execute({})).content[0].text, /old\nnew/);
  const cwd = repo("private-history");
  const session = launch(cwd, "one", "session");
  await save(session, { objective: "test", facts: "secret" });
  await save(session, { facts: "more" });
  const fresh = launch(cwd, "two");
  assert.deepEqual(await output(fresh.list_investigations({})), []);
});

const settingsPath = join(agent, "investigation.json");

test("file defaults activate the extension and configure both thresholds", () => {
  delete process.env.PI_INVESTIGATION_STORAGE;
  assert.deepEqual(setup(), {});
  writeFileSync(settingsPath, JSON.stringify({
    mode: "strict", storage: "session", checkpointTokens: 10, enforceTokens: 40,
  }));
  const hooks = setup();
  hooks.session_start({}, { sessionManager: { getBranch: () => [] } });
  const result = hooks.message_end({ message: read(["x".repeat(40)]) });
  assert.match(result.message.content.at(-1).text, /Record new findings/);
  assert.equal(hooks.tool_call({ toolName: "read" }), undefined);
  hooks.message_end({ message: read(["x".repeat(120)]) });
  assert.ok(hooks.tool_call({ toolName: "read" }).block);
});

test("environment overrides preserve isolation and legacy modes", () => {
  writeFileSync(settingsPath, '{"mode":"strict","storage":"repo"}');
  const hooks = launch(repo("override"), "case", "session");
  assert.equal(hooks.list_investigations, undefined);
  assert.equal(hooks.tool_call, undefined);
  for (const mode of ["off", "remind", "enforce"]) assert.deepEqual(setup(mode), {});
  writeFileSync(settingsPath, '{"mode":"off"}');
  assert.deepEqual(setup(), {});
  assert.ok(setup("investigate").execute);
});

test("invalid settings report the file or field", () => {
  delete process.env.PI_INVESTIGATION_STORAGE;
  for (const [raw, pattern] of [
    ["{", /Invalid JSON.*investigation.json/],
    ["[]", /JSON object/],
    ['{"typo":true}', /typo/],
    ['{"mode":"unknown"}', /Invalid mode/],
    ['{"mode":"strict","storage":"unknown"}', /Invalid storage/],
    ['{"mode":"strict","checkpointTokens":0}', /checkpointTokens/],
    ['{"mode":"strict","enforceTokens":1.5}', /enforceTokens/],
  ]) {
    writeFileSync(settingsPath, raw);
    assert.throws(() => setup(), pattern);
  }
});
