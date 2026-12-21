import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "pi-test-"));
const agent = join(temp, "agent");
mkdirSync(agent);
process.env.PI_CODING_AGENT_DIR = agent;
test.beforeEach(() => {
  process.env.PI_INVESTIGATION_STORAGE = "session";
  delete process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE;
});
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
const { default: install } = await import("../index.ts");

function setup(mode, tools = {}, ctx = {}) {
  if (mode === undefined) delete process.env.PI_WORKING_METHOD;
  else process.env.PI_WORKING_METHOD = mode;
  const hooks = {};
  install({
    appendUsage(record) { hooks.usage = record; },
    on(name, handler) { hooks[name] = handler; },
    registerCommand(_, command) { hooks.command = command.handler; },
    registerTool(tool) {
      tools[tool.name] = tool;
      hooks[tool.name === "investigation" ? "execute" : tool.name] = args => tool.execute("call", args, undefined, undefined, ctx);
    },
  });
  if (hooks.before_agent_start) hooks.start = (id, visible = true) => {
    ctx.model = { id };
    const opts = { model: ctx.model, selectedTools: visible ? ["investigation"] : [], hiddenTools: [], appendSystemPrompt: "" };
    hooks.before_agent_start({ systemPromptOptions: opts }, ctx);
    return opts.appendSystemPrompt;
  };
  return hooks;
}

const fixture = Array.from({ length: 1100 }, (_, i) => "example line of source code number " + i);
const read = (lines = fixture) => ({
  role: "toolResult", toolName: "bash", content: [{ type: "text", text: lines.join("\n") }],
});
function toolTurn(hooks, message = read()) {
  hooks.message_end({ message });
  return hooks.turn_end?.()?.entries[0].content;
}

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
  await assert.rejects(hooks.execute({ next: "x".repeat(1801) }), /next from 1801 to 1800/);
});

test("long facts stay in history without increasing the recap limit", async () => {
  const hooks = setup("gated");
  const facts = "start " + "a".repeat(1990) + " end";
  const saved = await save(hooks, { objective: "diagnose", facts });
  assert.equal(saved.message.details.update.facts, facts);
  assert.ok((await hooks.execute({})).content[0].text.length <= 1800);
  assert.match((await hooks.execute({ historyPage: 1 })).content[0].text, /start /);
  assert.match((await hooks.execute({ historyPage: 2 })).content[0].text, / end/);
  await assert.rejects(hooks.execute({ facts: facts + "!", next: "discard" }), /facts from 2001 to 2000/);
  assert.doesNotMatch((await hooks.execute({})).content[0].text, /discard/);
});

test("stages add nudges, recaps, then overlap detection for shifted ranges", async () => {
  for (const mode of ["checkpoint", "nudge", "recap", "investigate"]) {
    const hooks = setup(mode);
    await save(hooks, { objective: "diagnose" });
    const result = toolTurn(hooks);
    assert.equal(!!result, mode !== "checkpoint");
    assert.equal(!!result?.includes("diagnose"), ["recap","investigate"].includes(mode));
    const repeat = toolTurn(hooks, read(fixture.slice(3, 240)));
    assert.equal(!!repeat, mode === "investigate");
  }
});

test("repeat reminders retain the planned check and restore the recap after changes or compaction", async () => {
  const hooks = setup("gated");
  const entry = await save(hooks, { objective: "goal", facts: "file:1", next: "trace " + "x".repeat(400) });
  assert.match(toolTurn(hooks), /Earlier notes.*file:1/s);
  const second = toolTurn(hooks);
  assert.doesNotMatch(second, /Earlier notes|file:1/);
  assert.match(second, /Last planned check .*\ntrace x{231}\.\.\./);
  await save(hooks, { facts: "file:1" });
  assert.doesNotMatch(toolTurn(hooks), /Earlier notes/);
  hooks.session_compact();
  assert.match(toolTurn(hooks), /Earlier notes/);
  const changed = await save(hooks, { facts: "file:2" });
  assert.match(toolTurn(hooks), /Earlier notes.*file:2/s);
  hooks.session_start({}, { sessionManager: { getBranch: () => [entry, changed] } });
  assert.match(toolTurn(hooks), /Earlier notes.*file:2/s);
});

test("the ten-call instruction applies to reminder modes without adding a gate", () => {
  for (const mode of ["checkpoint", "nudge", "recap", "investigate", "gated", "strict"]) {
    const tools = {};
    const hooks = setup(mode, tools);
    assert.equal(tools.investigation.promptGuidelines.join(" ").includes("every 10 tool calls"), mode !== "checkpoint");
    for (let i = 0; i < 10; i++) assert.equal(toolTurn(hooks, read(["small"])), undefined);
    assert.equal(hooks.tool_call?.({ toolName: "read" }), undefined);
  }
});

test("scheduled reminders request the next call and adapt to saved evidence", async () => {
  const hooks = setup("investigate");
  const first = toolTurn(hooks);
  assert.match(first, /Make investigation your next tool call/);
  assert.match(first, /1 tool call without a checkpoint/);
  assert.match(first, /Set objective/);
  assert.match(first, /insufficientEvidence/);
  const entry = await save(hooks, { objective: "diagnose", hypothesis: "race" });
  const small = { type: "message", message: read(["small"]) };
  hooks.session_tree({}, { sessionManager: { getBranch: () => [entry, small] } });
  const next = toolTurn(hooks);
  assert.match(next, /2 tool calls since the last checkpoint/);
  assert.match(next, /outcome and reason/);
  assert.doesNotMatch(next, /Set objective|insufficientEvidence/);
});

test("parallel results stay intact and produce one standalone reminder", async () => {
  const hooks = setup("investigate");
  for (const message of [read(), read(), read(["small"])]) {
    assert.equal(hooks.message_end({ message }), undefined);
    assert.equal(message.content.length, 1);
  }
  const { entries } = hooks.turn_end();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, "custom_message");
  assert.equal(entries[0].display, false);
  assert.match(entries[0].content, /Repeated output.*\nUpdate investigation now/);
  assert.equal(hooks.turn_end(), undefined);
  assert.equal((await report(hooks)).reminders, 1);
});

test("a changed checkpoint cancels pending reminders in the same batch", async () => {
  const hooks = setup("investigate");
  hooks.message_end({ message: read() });
  hooks.message_end({ message: read() });
  await save(hooks, { objective: "diagnose", facts: "new finding" });
  assert.equal(toolTurn(hooks, read(["small"])), undefined);
  assert.equal((await report(hooks)).reminders, 0);
});

test("legacy inline reminders survive replay without a second reminder", async () => {
  const hooks = setup("investigate");
  const message = read();
  message.content.push({ type: "text", text: "\n[Investigation] Record new findings" });
  hooks.session_start({}, { sessionManager: { getBranch: () => [{ type: "message", message }] } });
  assert.equal(toolTurn(hooks, read(["small"])), undefined);
  assert.equal((await report(hooks)).reminders, 1);
});

test("only modes that require checkpoints use sequential batches", () => {
  for (const mode of ["checkpoint", "nudge", "recap", "investigate", "gated", "strict"]) {
    const tools = {};
    const hooks = setup(mode, tools);
    const gated = mode === "gated" || mode === "strict";
    assert.equal(Boolean(hooks.tool_call), gated);
    assert.equal(tools.investigation.executionMode, gated ? "sequential" : undefined);
  }
});

test("gated mode requires changed notes but allows facts alone and deferred reviews", async () => {
  const hooks = setup("gated");
  const first = await save(hooks, { objective: "test", facts: "a.c:1" });
  const branch = [first, { type: "message", message: read(["x".repeat(96000)]) }];
  hooks.session_start({}, { sessionManager: { getBranch: () => branch } });
  await save(hooks, {});
  await save(hooks, { facts: "a.c:1" });
  assert.equal(hooks.tool_call({ toolName: "investigation" }), undefined);
  const block = hooks.tool_call({ toolName: "bash" });
  assert.ok(block.block);
  hooks.message_end({ message: { ...read([block.reason]), isError: true } });
  await save(hooks, { facts: "a.c:2" });
  assert.equal(hooks.tool_call({ toolName: "bash" }), undefined);
  await save(hooks, { hypothesis: "race" });
  await save(hooks, { hypothesis: "cache" });
  const metrics = await report(hooks);
  assert.equal(metrics.mode, "gated");
  assert.equal(metrics.enforced, 1);
  assert.deepEqual(metrics.pendingReviews, [1]);
});

test("a block requests the first hypothesis without requiring it in gated mode", async () => {
  const hooks = setup("gated");
  const first = await save(hooks, { objective: "why", facts: "one" });
  const batch = read(["x".repeat(96000)]);
  const denied = () => {
    hooks.message_end({ message: batch });
    return hooks.tool_call({ toolName: "bash" }).reason;
  };
  const reason = denied();
  assert.match(reason, /hypothesis.*next.*insufficientEvidence/);
  const block = { ...read([reason]), isError: true };
  hooks.message_end({ message: block });
  const second = await save(hooks, { facts: "two" });
  const branch = [first, { type: "message", message: batch }, { type: "message", message: block }, second];
  hooks.session_start({}, { sessionManager: { getBranch: () => branch } });
  assert.equal((await report(hooks)).enforced, 1);
  assert.equal(hooks.tool_call({ toolName: "bash" }), undefined);
  await save(hooks, { insufficientEvidence: "need trace" });
  assert.doesNotMatch(denied(), /hypothesis/);
  await save(hooks, { hypothesis: "race" });
  assert.doesNotMatch(denied(), /hypothesis/);
  await save(hooks, { hypothesisAction: "resolve", outcome: "supported", reason: "trace" });
  assert.doesNotMatch(denied(), /hypothesis/);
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
      objective: "find cause", hypothesis: "cache", next: "Check cache age", facts: "same fact\n" + i + ".c:11 " + "a".repeat(800),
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

test("a labeled first hypothesis clears an earlier evidence gap and replays consistently", async () => {
  const hooks = setup("gated");
  const first = await save(hooks, { objective: "why", facts: "file:1", insufficientEvidence: "need trace" });
  const second = await save(hooks, { facts: "file:2\nHypothesis: two writers", sufficientEvidence: "trace" });
  assert.match(second.message.content[0].text, /Ignored unknown fields.*sufficientEvidence.*Moved/);
  assert.deepEqual(second.message.details.update, { facts: "file:2", hypothesis: "two writers" });
  assert.equal(second.message.details.checkpoint.insufficientEvidence, undefined);
  hooks.session_start({}, { sessionManager: { getBranch: () => [first, second] } });
  assert.equal((await report(hooks)).firstHypothesisCall, 2);
  assert.match((await hooks.execute({})).content[0].text, /hypothesis: two writers/);
  const bad = await hooks.execute({ sufficientEvidence: "trace" });
  assert.match(bad.content[0].text, /Ignored unknown fields/);
  assert.equal(bad.details.checkpoint, undefined);
});

test("an embedded label cannot replace an active cause or override explicit fields", async () => {
  const hooks = setup("strict");
  const first = await save(hooks, { objective: "why", insufficientEvidence: "no trace",
    facts: "file:1\nHypothesis: tentative", next: "inspect" });
  assert.equal(first.message.details.checkpoint.hypothesis, undefined);
  assert.match(first.message.content[0].text, /remains in facts/);
  await save(hooks, { hypothesis: "race" });
  const later = await save(hooks, { facts: "file:2\nHypothesis: stale cache" });
  assert.equal(later.message.details.checkpoint.hypothesis, "race");
  assert.equal((await report(hooks)).hypothesisChanges, 0);
  const other = setup("gated");
  for (const facts of ["file:3 Hypothesis: race", "Hypothesis: a\nHypothesis: b", "Hypothesis: a\nfile:4"]) {
    const result = await other.execute({ objective: "why", facts });
    assert.equal(result.details.checkpoint.hypothesis, undefined);
  }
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

test("refinements preserve revisions and review IDs across resume and branching", async () => {
  const hooks = setup("gated");
  const first = await save(hooks, { objective: "why", hypothesis: "race" });
  const second = await save(hooks, { hypothesisAction: "refine", hypothesis: "write race" });
  const third = await save(hooks, { hypothesisAction: "refine", hypothesis: "two writers" });
  assert.equal(third.message.content[0].text, "Checkpoint saved.");
  const guidance = toolTurn(hooks);
  assert.match(guidance, /"hypothesisAction":"refine"/);
  assert.match(guidance, /Omit unchanged fields/);
  const replaced = await save(hooks, { hypothesisAction: "replace", hypothesis: "cache" });
  assert.match(replaced.message.content[0].text, /Review hypothesis #1/);
  const branch = [first, second, third, replaced];
  const resumed = setup("gated");
  resumed.session_start({}, { sessionManager: { getBranch: () => branch } });
  const stats = await report(resumed);
  assert.equal(stats.hypothesisRefinements, 2);
  assert.equal(stats.hypothesisChanges, 1);
  assert.equal(stats.unresolvedHypotheses, 1);
  assert.deepEqual(stats.pendingReviews, [1]);
  await save(resumed, { reviewId: 1, outcome: "contradicted", reason: "one writer" });
  const page = (await resumed.execute({ historyPage: 1 })).content[0].text;
  assert.match(page, /#1 revision 1: race.*#1 revision 2: write race.*#1 contradicted: two writers/s);
  resumed.session_tree({}, { sessionManager: { getBranch: () => [first, second] } });
  const earlier = await report(resumed);
  assert.equal(earlier.hypothesisRefinements, 1);
  assert.equal(earlier.unresolvedHypotheses, 0);
  assert.deepEqual(earlier.pendingReviews, []);
  const active = (await resumed.execute({ historyPage: 1 })).content[0].text;
  assert.match(active, /Active revision 1: race.*hypothesis: write race/s);
  assert.doesNotMatch(active, /two writers|cache/);
});

test("first hypothesis tracks tool calls on the active branch after resolution", async () => {
  const hooks = setup("gated");
  const initial = await save(hooks, { objective: "why", facts: "one" });
  const empty = await report(hooks);
  assert.equal(empty.firstHypothesisCall, null);
  assert.equal(empty.activeHypothesis, false);
  const message = read(["source"]);
  hooks.message_end({ message });
  const first = await save(hooks, { hypothesis: "race" });
  const refined = await save(hooks, { hypothesisAction: "refine", hypothesis: "two writers" });
  const active = await report(hooks);
  assert.equal(active.firstHypothesisCall, 3);
  assert.equal(active.activeHypothesis, true);
  const closed = await save(hooks, { hypothesisAction: "resolve", outcome: "contradicted", reason: "one writer" });
  const branch = [initial, { type: "message", message }, first, refined, closed];
  hooks.session_start({}, { sessionManager: { getBranch: () => branch } });
  const resumed = await report(hooks);
  assert.equal(resumed.firstHypothesisCall, 3);
  assert.equal(resumed.activeHypothesis, false);
  hooks.session_tree({}, { sessionManager: { getBranch: () => [initial] } });
  assert.equal((await report(hooks)).firstHypothesisCall, null);
});

test("strict refinements need no review and resolutions need no replacement", async () => {
  const hooks = setup("strict");
  const first = await save(hooks, { objective: "why", hypothesis: "race", next: "check writes" });
  const refine = await save(hooks, { hypothesisAction: "refine", hypothesis: "two writers" });
  const replace = await save(hooks, { hypothesisAction: "replace", hypothesis: "cache",
    outcome: "contradicted", reason: "one writer", next: "check age" });
  const resolve = await save(hooks, { hypothesisAction: "resolve", outcome: "supported", reason: "stale entry" });
  const branch = [first, refine, replace, resolve];
  hooks.session_tree({}, { sessionManager: { getBranch: () => branch } });
  const stats = await report(hooks);
  assert.equal(stats.hypothesisRefinements, 1);
  assert.equal(stats.hypothesisChanges, 2);
  assert.equal(stats.unresolvedHypotheses, 0);
  assert.deepEqual(stats.pendingReviews, []);
  assert.match((await hooks.execute({ historyPage: 1 })).content[0].text, /#2 supported: cache \(stale entry\)/);
  assert.doesNotMatch((await hooks.execute({})).content[0].text, /hypothesis:|next:/);
});

test("invalid actions and duplicate refinements cannot release a block", async () => {
  const hooks = setup("strict");
  await assert.rejects(hooks.execute({ objective: "why", hypothesisAction: "refine", hypothesis: "race" }), /initial/);
  await save(hooks, { objective: "why", hypothesis: "race", next: "inspect" });
  toolTurn(hooks, read(["x".repeat(96000)]));
  const before = await report(hooks);
  for (const update of [
    { hypothesisAction: "refine", hypothesis: " " },
    { hypothesisAction: "refine", hypothesis: "writer race", outcome: "supported", reason: "trace" },
    { hypothesisAction: "replace", hypothesis: "cache" },
    { hypothesisAction: "resolve", outcome: "unresolved", reason: "unknown" },
    { hypothesisAction: "resolve", outcome: "supported", reason: " " },
    { hypothesisAction: "resolve", outcome: "supported", reason: "trace", hypothesis: "new" },
  ]) await assert.rejects(hooks.execute(update));
  assert.deepEqual(await report(hooks), before);
  await save(hooks, { hypothesisAction: "refine", hypothesis: " race " });
  assert.ok(hooks.tool_call({ toolName: "read" }).block);
  await save(hooks, { hypothesisAction: "refine", hypothesis: "writer race" });
  assert.equal(hooks.tool_call({ toolName: "read" }), undefined);
});

test("strict mode requires a hypothesis and a next check after initial exploration", async () => {
  const hooks = setup("strict");
  const objective = await save(hooks, { objective: "why" });
  await assert.rejects(hooks.execute({ objective: "changed only" }), /progress/);
  const first = await save(hooks, { facts: "first" });
  for (let i = 0; i < 3; i++) hooks.message_end({ message: read() });
  const before = await report(hooks);
  await assert.rejects(hooks.execute({ facts: "second", next: "trace" }), /hypothesis/);
  await assert.rejects(hooks.execute({ objective: "reworded" }), /hypothesis/);
  await assert.rejects(hooks.execute({ hypothesis: "race", next: "  " }), /next/);
  await assert.rejects(hooks.execute({ insufficientEvidence: "  ", next: "trace" }), /hypothesis/);
  assert.deepEqual(await report(hooks), before);
  assert.ok(hooks.tool_call({ toolName: "bash" }).block);
  assert.doesNotMatch((await hooks.execute({})).content[0].text, /second|reworded/);
  assert.match((await hooks.execute({ historyPage: 1 })).content[0].text, /first/);
  await save(hooks, { hypothesis: "race", facts: "second", next: "Check the thread IDs" });
  assert.equal(hooks.tool_call({ toolName: "read" }), undefined);
  await save(hooks, { facts: "third" });
  hooks.session_tree({}, { sessionManager: { getBranch: () => [objective, first] } });
  await assert.rejects(hooks.execute({ facts: "fourth" }), /hypothesis/);
  hooks.session_tree({}, { sessionManager: { getBranch: () => [objective] } });
  await save(hooks, { facts: "new branch" });
});

test("strict mode accepts an evidence gap until the agent proposes a hypothesis", async () => {
  const hooks = setup("strict");
  await save(hooks, { objective: "why", facts: "single trace" });
  const gap = await save(hooks, { insufficientEvidence: "Missing timestamps", next: "Check the log clock" });
  assert.equal(gap.message.details.checkpoint.insufficientEvidence, "Missing timestamps");
  await assert.rejects(hooks.execute({ facts: "another trace" }), /insufficientEvidence/);
  await assert.rejects(hooks.execute({ hypothesis: "race", insufficientEvidence: "missing" }), /both/);
  const proposed = await save(hooks, { hypothesis: "race", next: "Compare timestamps" });
  assert.equal(proposed.message.details.checkpoint.insufficientEvidence, undefined);
  await assert.rejects(hooks.execute({ insufficientEvidence: "missing", next: "trace" }), /outcome/);
  const cleared = await save(hooks, { insufficientEvidence: "missing", next: "trace", outcome: "unresolved", reason: "no timestamps" });
  assert.ok(!cleared.message.details.checkpoint.hypothesis);
});

test("legacy checkpoints restore without a hypothesis and advisory modes stay optional", async () => {
  const original = setup("investigate");
  const branch = [await save(original, { objective: "why", facts: "one" }), await save(original, { facts: "two" })];
  const hooks = setup("strict");
  hooks.session_start({}, { sessionManager: { getBranch: () => branch } });
  assert.match((await hooks.execute({})).content[0].text, /one\ntwo/);
  assert.match(toolTurn(hooks), /insufficientEvidence/);
  await assert.rejects(hooks.execute({ facts: "three" }), /hypothesis/);
});

test("strict replacements require a review in the same update and preserve the gate on failure", async () => {
  const hooks = setup("strict");
  await save(hooks, { objective: "why", hypothesis: "race", next: "Check thread ownership" });
  await save(hooks, { hypothesis: " race ", facts: "a.c:1" });
  for (let i = 0; i < 3; i++) hooks.message_end({ message: read() });
  await assert.rejects(hooks.execute({ hypothesis: "cache", facts: "discard" }), /outcome.*reason/);
  await assert.rejects(hooks.execute({ hypothesis: "" }), /outcome.*reason/);
  await assert.rejects(hooks.execute({ hypothesis: "cache", outcome: "unresolved", reason: "  " }), /reason/);
  assert.ok(hooks.tool_call({ toolName: "bash" }).block);
  assert.doesNotMatch((await hooks.execute({})).content[0].text, /discard|cache/);
  await save(hooks, { hypothesis: "cache", outcome: "unresolved", reason: "No trace yet" });
  assert.equal(hooks.tool_call({ toolName: "bash" }), undefined);
  const stats = await report(hooks);
  assert.equal(stats.hypothesisChanges, 1);
  assert.equal(stats.unresolvedHypotheses, 1);
  assert.deepEqual(stats.pendingReviews, []);
});

test("reminders repeat pending reviews across resume until the agent gives a reason", async () => {
  const original = setup("investigate");
  const first = await save(original, { objective: "why", hypothesis: "race", next: "Check thread ownership" });
  const second = await save(original, { hypothesis: "cache" });
  const reminder = hooks => toolTurn(hooks);
  assert.match(reminder(original), /Pending review.*#1.*race/);
  const resumed = setup("strict");
  resumed.session_start({}, { sessionManager: { getBranch: () => [first, second] } });
  assert.match(reminder(resumed), /Pending review.*#1.*race/);
  await assert.rejects(resumed.execute({
    hypothesis: "ordering", reviewId: 1, outcome: "contradicted", reason: "trace",
  }), /reviewId/);
  await save(resumed, { reviewId: 1, outcome: "unresolved", reason: "missing trace" });
  assert.doesNotMatch(reminder(resumed), /Pending review/);
  assert.deepEqual((await report(resumed)).pendingReviews, []);
});

test("offline reports follow the saved branch without emitting notes or changing files", () => {
  const path = join(temp, "session.jsonl");
  const time = new Date().toISOString();
  const entry = (id, parentId, update) => ({
    type: "message", id, parentId, timestamp: time,
    message: { role: "toolResult", toolName: "investigation", content: [], details: { update } },
  });
  const rows = [
    { type: "session", version: 3, id: "example", timestamp: time, cwd: temp },
    entry("a", null, { objective: "private task" }),
    entry("b", "a", { hypothesis: "abandoned" }),
    entry("c", "a", { facts: "private evidence" }),
  ];
  const transcript = rows.map(row => JSON.stringify(row)).join("\n");
  writeFileSync(path, transcript);
  const output = execFileSync(process.execPath, ["scripts/report.mjs", path], { encoding: "utf8" });
  assert.doesNotMatch(output, /private|abandoned/);
  const stats = JSON.parse(output);
  assert.equal(stats.sessionId, "example");
  assert.equal(stats.firstHypothesisCall, null);
  assert.equal(stats.checkpoints, 2);
  assert.equal(stats.facts, 1);
  assert.equal(stats.mode, undefined);
  assert.equal(readFileSync(path, "utf8"), transcript);
});

test("group reports count worker usage once and reject unrelated sessions", () => {
  const writeSession = (id, output, parentSession) => {
    const path = join(temp, id + ".jsonl");
    const timestamp = new Date().toISOString();
    const rows = [
      { type: "session", version: 3, id, timestamp, cwd: temp, parentSession },
      { type: "message", id: "m-" + id, parentId: null, timestamp, message: {
        role: "assistant", model: "test", content: [], timestamp: Date.now(),
        usage: { input: 5, output, cacheRead: 3, cacheWrite: 0, totalTokens: 8 + output },
      } },
    ];
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n"));
    return path;
  };
  const parent = writeSession("main", 10);
  const a = writeSession("first", 20, parent);
  const b = writeSession("second", 30, parent);
  const group = (...paths) => execFileSync(process.execPath, ["scripts/report.mjs", "--group", ...paths],
    { encoding: "utf8", stdio: "pipe" });
  const stats = JSON.parse(group(parent, a, b));
  assert.equal(stats.parent.output, 10);
  assert.equal(stats.workers.length, 2);
  assert.equal(stats.totals.output, 60);
  assert.equal(stats.totals.input, 15);
  assert.equal(stats.totals.elapsedSeconds, undefined);
  assert.throws(() => group(parent, a, a), /Duplicate session/);
  assert.throws(() => group(a, b), /does not reference/);
});

test("metrics count real blocks and reminders once, omit notes and survive replay", async () => {
  const hooks = setup("strict");
  const entries = [];
  function emit(message) {
    hooks.message_end({ message });
    entries.push({ type: "message", message }, ...(hooks.turn_end()?.entries ?? []));
  }
  entries.push(await save(hooks, { objective: "secret-note" }));
  emit({ role: "assistant", content: [], model: "test-model", usage: {
    input: 10, output: 10, cacheWrite: 10, cacheRead: 80, totalTokens: 110,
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
  assert.equal(stats.output, 10);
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

test("dashboard tracks each reminder interval separately from total growth", async () => {
  for (const mode of ["checkpoint", "nudge", "recap", "investigate"]) {
    const hooks = setup(mode);
    const theme = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s };
    let panel;
    const open = hooks.command("", {
      mode: "tui", isIdle: () => false, sessionManager: { getHeader: () => undefined },
      ui: { custom: factory => new Promise(done => {
        panel = factory({ terminal: { rows: 28 }, requestRender() {} }, theme, {}, done);
      }) },
    });
    const screen = () => panel.render(80).join("\n");
    toolTurn(hooks, read(["x".repeat(16000)]));
    assert.doesNotMatch(screen(), /Block in/);
    if (mode === "checkpoint") {
      assert.match(screen(), /Since last save +~4,000 tokens/);
      assert.doesNotMatch(screen(), /% +~|Next reminder/);
    } else {
      assert.match(screen(), /50% +~4,000 \/ 8,000 tokens/);
      toolTurn(hooks, read(["y".repeat(16000)]));
      assert.match(screen(), /0% +~0 \/ 8,000 tokens/);
      assert.match(screen(), /Next reminder in ~8,000 tokens.*~8,000 since last save/);
      toolTurn(hooks, read(["z".repeat(8000)]));
      assert.match(screen(), /25% +~2,000 \/ 8,000 tokens/);
      await save(hooks, { objective: "diagnose" });
      assert.match(screen(), /0% +~0 \/ 8,000 tokens/);
    }
    panel.handleInput("\x1b");
    await open;
  }
});

test("dashboard follows live calls and lets the user inspect earlier checkpoints", async t => {
  const start = Date.parse("2026-12-19T21:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start + 3599000 });
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const hooks = setup("strict");
  let panel, renders = 0;
  const tui = { terminal: { rows: 28 }, requestRender() { renders++; } };
  const theme = { fg: (_, s) => s, bg: (_, s) => s, bold: s => s };
  const ctx = {
    mode: "tui", isIdle: () => false,
    sessionManager: { getHeader: () => ({ timestamp: new Date(start).toISOString() }) },
    ui: { custom(factory, options) {
      assert.equal(options.overlay, true);
      return new Promise(done => { panel = factory(tui, theme, {}, done); });
    } },
  };
  const open = hooks.command("", ctx);
  const screen = () => panel.render(80).join("\n");
  assert.match(screen(), /Running.*strict.*session/);
  assert.match(screen(), /Total 00:59:59/);
  const initialRenders = renders;
  t.mock.timers.tick(1000);
  assert.equal(renders, initialRenders + 1);
  assert.match(screen(), /Total 01:00:00/);
  assert.match(screen(), /No checkpoint yet/);
  await save(hooks, { objective: "diagnose", facts: "line one\nline two" });
  assert.match(screen(), /Fact lines 2/);
  assert.match(screen(), /No hypothesis recorded/);
  assert.match(screen(), /No pending reviews/);
  assert.ok(panel.render(80).every(line => visibleWidth(line) === 80));
  await save(hooks, { hypothesis: "previous", next: "Inspect the trace" });
  assert.match(screen(), /Hypothesis +previous/);
  assert.match(screen(), /First hypothesis at call #2/);
  assert.doesNotMatch(screen(), /No hypothesis recorded/);
  for (let i = 0; i < 3; i++) hooks.message_end({ message: read() });
  assert.match(screen(), /100% +~[0-9,]+ \/ 24,000 tokens/);
  assert.match(screen(), /Checkpoint required/);
  const block = hooks.tool_call({ toolName: "read" });
  hooks.message_end({ message: { ...read([block.reason]), isError: true } });
  await save(hooks, { hypothesis: "current\u001b[31m text", outcome: "supported", reason: "trace" });
  assert.match(screen(), /Last save at call #7/);
  assert.match(screen(), /2 voluntary.*1 after a block/);
  assert.ok(renders >= 6);
  panel.handleInput("\t");
  assert.match(screen(), /Total 01:00:00/);
  assert.match(screen(), /#7.*Saved after block/);
  assert.match(screen(), /#6.*Blocked/);
  assert.match(screen(), /#1.*Voluntary save/);
  panel.handleInput("\x1b[C");
  assert.match(screen(), /current text/);
  assert.doesNotMatch(screen(), /\x1b/);
  panel.handleInput("[");
  assert.match(screen(), /previous/);
  panel.handleInput("]");
  assert.match(screen(), /current text/);
  tui.terminal.rows = 12;
  const narrow = panel.render(34);
  assert.match(narrow.join("\n"), /Total 01:00:00/);
  assert.ok(narrow.length <= 12 && narrow.every(line => visibleWidth(line) <= 34));
  panel.handleInput("\x1b[F");
  assert.match(panel.render(34).join("\n"), /line two/);
  panel.handleInput("\x1b");
  await open;
  const before = renders;
  t.mock.timers.tick(2000);
  hooks.message_end({ message: read() });
  assert.equal(renders, before);
});

test("summary stays available outside the TUI and on explicit request", async () => {
  const hooks = setup("strict");
  for (const [mode, command] of [["tui", "summary"], ["rpc", ""]]) {
    let output;
    await hooks.command(command, { mode, ui: { notify(text) { output = text; } } });
    assert.match(output, /session.*strict/);
  }
});

const settingsPath = join(agent, "investigation.json");
test.afterEach(() => rmSync(settingsPath, { force: true }));

test("gated mode honors the configured enforcement threshold", () => {
  writeFileSync(settingsPath, '{"mode":"gated","checkpointTokens":10,"enforceTokens":40}');
  const hooks = setup();
  toolTurn(hooks, read(["x".repeat(156)]));
  assert.equal(hooks.tool_call({ toolName: "read" }), undefined);
  toolTurn(hooks, read(["xxxx"]));
  assert.ok(hooks.tool_call({ toolName: "read" }).block);
  rmSync(settingsPath);
});

test("file defaults activate the extension and configure both thresholds", () => {
  delete process.env.PI_INVESTIGATION_STORAGE;
  assert.deepEqual(setup(), {});
  writeFileSync(settingsPath, JSON.stringify({
    mode: "strict", storage: "session", checkpointTokens: 10, enforceTokens: 40,
  }));
  const hooks = setup();
  hooks.session_start({}, { sessionManager: { getBranch: () => [] } });
  const result = toolTurn(hooks, read(["x".repeat(40)]));
  assert.match(result, /Record new findings/);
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

test("rejected transitions show a valid next call without committing the rejected update", async () => {
  const hooks = setup("strict");
  const close = { hypothesisAction: "resolve", outcome: "supported", reason: "trace:1" };
  await assert.rejects(hooks.execute(close), /"objective":.*"hypothesis":.*"next":/);
  await save(hooks, { objective: "why" });
  await assert.rejects(hooks.execute({ ...close, facts: "discard" }), /without hypothesisAction.*"hypothesis":.*"next":/);
  await save(hooks, { hypothesis: "race", next: "trace" });
  for (const update of [{ ...close, hypothesis: "race" }, { outcome: "supported", reason: "trace" },
    { reviewId: 1, outcome: "supported", reason: "trace" }]) {
    await assert.rejects(hooks.execute(update), /"hypothesisAction":"resolve".*"outcome".*"reason"/);
  }
  await save(hooks, close);
  assert.doesNotMatch((await hooks.execute({})).content[0].text, /discard|race/);
  assert.equal((await report(hooks)).hypothesisChanges, 1);
});

test("progress counts distinct evidence and read paths without exporting their text", async () => {
  const hooks = setup("gated");
  const entries = [await save(hooks, { objective: "goal" })];
  function emit(message) {
    entries.push({ type: "message", message });
    hooks.message_end({ message });
  }
  for (const path of ["secret.ts", "./secret.ts"]) {
    emit({ role: "assistant", model: "test", usage: { totalTokens: 10, input: 10, output: 0, cacheRead: 0, cacheWrite: 0 },
      content: [{ type: "toolCall", name: "read", id: path, arguments: { path } }] });
    emit({ ...read(), toolName: "read", toolCallId: path });
  }
  entries.push(await save(hooks, { facts: "a\na\nb", hypothesis: "first" }));
  entries.push(await save(hooks, { facts: "b", hypothesis: "first refined", hypothesisAction: "refine" }));
  const stats = await report(hooks);
  assert.equal(stats.progress.newReadFiles, 1);
  assert.equal(stats.progress.newEvidence, 2);
  assert.equal(stats.progress.unresolvedChanges, 0);
  assert.doesNotMatch(JSON.stringify(stats), /secret|refined/);
  hooks.session_tree({}, { sessionManager: { getBranch: () => entries } });
  assert.deepEqual((await report(hooks)).progress, stats.progress);
});

test("rolling windows expire old evidence and distinguish pending reviews from explicit uncertainty", async () => {
  const hooks = setup("gated");
  assert.equal((await report(hooks)).progress.newEvidence, null);
  await save(hooks, { objective: "why", facts: "a", hypothesis: "one" });
  toolTurn(hooks, read(["x".repeat(192000)]));
  const stalled = (await report(hooks)).progress;
  assert.equal(stalled.windowTokens, 24000);
  assert.equal(stalled.newEvidence, 0);
  assert.equal(stalled.tokensSinceResolutionOrExclusion, 48000);
  assert.equal(stalled.signals.length, 2);
  for (const hypothesis of ["two", "three", "four"]) await save(hooks, { hypothesis });
  await save(hooks, { reviewId: 1, outcome: "unresolved", reason: "missing data" });
  const open = (await report(hooks)).progress;
  assert.equal(open.unresolvedChanges, 3);
  assert.equal(open.reviewedUnresolved, 1);
  assert.ok(open.signals.includes("3+ unresolved changes"));
  await save(hooks, { reviewId: 1, outcome: "contradicted", reason: "trace" });
  const reviewed = (await report(hooks)).progress;
  assert.equal(reviewed.unresolvedChanges, 2);
  assert.equal(reviewed.resolutionPercent, 33.3);
  assert.equal(reviewed.tokensSinceResolutionOrExclusion, 0);
  toolTurn(hooks, read(["x".repeat(96000)]));
  await save(hooks, { ruledOut: "one" });
  const closed = (await report(hooks)).progress;
  assert.equal(closed.newEvidence, 1);
  assert.equal(closed.evidencePer10k, 0.4);
  assert.equal(closed.tokensSinceResolutionOrExclusion, 0);
  assert.equal(closed.unresolvedChanges, 0);
});

test("repeat signal expires when a large new output displaces repeated reads", async () => {
  const hooks = setup("checkpoint");
  for (let i = 0; i < 4; i++) toolTurn(hooks);
  assert.ok((await report(hooks)).progress.signals.includes("Repeated output above 35%"));
  toolTurn(hooks, read(["x".repeat(100000)]));
  assert.deepEqual((await report(hooks)).progress.signals, []);
});

test("review sends bounded notes once without tools, thought text or a checkpoint update", async () => {
  const hooks = setup("gated");
  const notifications = [];
  const model = { provider: "test", id: "reviewer" };
  let sent, finish;
  const ctx = {
    model, ui: { notify: text => notifications.push(text) },
    modelRegistry: { streamSimple(actual, context, options) {
      sent = { actual, context, options };
      return { result: () => new Promise(resolve => { finish = resolve; }) };
    } },
  };
  await hooks.command("review", ctx);
  assert.equal(sent, undefined);
  await save(hooks, { objective: "initial" });
  await save(hooks, { objective: "later", facts: "x".repeat(1900), hypothesis: "cause" });
  toolTurn(hooks, read(["private output"]));
  const before = await report(hooks);
  const running = hooks.command("review", ctx);
  assert.equal(sent.actual, model);
  assert.equal(sent.options.maxRetries, 0);
  assert.equal(sent.options.maxTokens, 1024);
  assert.equal(sent.context.tools, undefined);
  assert.match(sent.context.systemPrompt, /static code check/);
  assert.equal(sent.context.messages.length, 1);
  const payload = JSON.parse(sent.context.messages[0].content);
  assert.equal(payload.original, "initial");
  assert.equal(payload.notes.objective, "later");
  assert.ok(payload.notes.facts.length < 1800);
  assert.doesNotMatch(JSON.stringify(sent.context), /private output/);
  await hooks.command("review", ctx);
  assert.match(notifications.at(-1), /already in progress/);
  finish({ content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "\x1b[31mCheck ordering" }],
    stopReason: "stop", usage: { output: 7 } });
  await running;
  assert.match(notifications.at(-1), /Check ordering/);
  assert.doesNotMatch(notifications.at(-1), /private|\x1b/);
  assert.deepEqual(hooks.usage, { kind: "investigation-review", provider: "test", model: "reviewer", usage: { output: 7 } });
  assert.deepEqual(await report(hooks), before);
});

test("review suppresses provider details and releases the command after failure", async () => {
  const hooks = setup("checkpoint");
  await save(hooks, { objective: "why", hypothesis: "race" });
  const messages = [];
  const ctx = { model: {}, ui: { notify: text => messages.push(text) },
    modelRegistry: { streamSimple() { throw new Error("private provider details"); } } };
  for (let i = 0; i < 2; i++) await hooks.command("review", ctx);
  assert.equal(messages.length, 2);
  for (const message of messages) {
    assert.match(message, /Review failed/);
    assert.doesNotMatch(message, /private/);
  }
});

test("an aborted response with no usage preserves the last measured context size", async () => {
  const hooks = setup("gated");
  for (const totalTokens of [121713, 0]) {
    hooks.message_end({ message: { role: "assistant", content: [], model: "test",
      stopReason: totalTokens ? "toolUse" : "aborted",
      usage: { input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens } } });
  }
  assert.equal((await report(hooks)).contextTokens, 121713);
});

test("DeepSeek guide requires an explicit setting, matching model and visible tool", () => {
  assert.equal(setup("gated").before_agent_start, undefined);
  writeFileSync(settingsPath, '{"deepseekGuide":"true"}');
  assert.throws(() => setup("gated"), /boolean.*deepseekGuide/);
  writeFileSync(settingsPath, '{"deepseekGuide":true}');
  const hooks = setup("gated");
  function prompt(id, selectedTools = ["investigation"], hiddenTools = []) {
    const opts = { model: { id }, selectedTools, hiddenTools, appendSystemPrompt: "Existing" };
    for (let i = 0; i < 2; i++) hooks.before_agent_start({ systemPromptOptions: opts }, {});
    return opts.appendSystemPrompt;
  }
  const id = "deepseek-v4.1-flash-1214-derisked";
  assert.equal(prompt(id, ["read"]), "Existing");
  assert.equal(prompt(id, ["investigation"], ["investigation"]), "Existing");
  assert.equal(prompt("other-model"), "Existing");
  assert.equal(prompt("deepseek-v4.1-pro"), "Existing");
  assert.match(prompt(id), /^Existing\n\nFor debugging/);
  assert.equal(prompt("local/" + id).split("Omit hypothesisAction").length, 2);
});

const flash = "deepseek-v4.1-flash-1214-derisked";

test("guided changes require a decision while allowing tests of competing causes", async () => {
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "1";
  for (const mode of ["gated", "strict"]) {
    const hooks = setup(mode);
    assert.match(hooks.start(flash), /refine.*replace.*outcome and reason/);
    const first = await save(hooks, { objective: "missing pixels", hypothesis: "culling", next: "inspect order" });
    await save(hooks, { questions: "partial damage?", next: "inspect repaint region" });
    toolTurn(hooks, read(["x".repeat(96000)]));
    const before = await report(hooks);
    await assert.rejects(hooks.execute({ hypothesis: "damage", facts: "discard" }), /refine.*replace/);
    for (const update of [
      { hypothesisAction: "replace", hypothesis: "damage" },
      { hypothesisAction: "replace", hypothesis: "damage", outcome: "supported", reason: " " },
      { insufficientEvidence: "missing trace", next: "check logs" },
      { hypothesis: "" },
    ]) await assert.rejects(hooks.execute(update), /outcome and reason/);
    assert.deepEqual(await report(hooks), before);
    assert.ok(hooks.tool_call({ toolName: "read" }).block);
    const refined = await save(hooks, {
      hypothesisAction: "refine", hypothesis: "opaque culling", facts: "scene.c:4 subtracts opaque regions",
    });
    assert.equal(hooks.tool_call({ toolName: "read" }), undefined);
    const replaced = await save(hooks, { hypothesisAction: "replace", hypothesis: "damage",
      outcome: "contradicted", reason: "draw order excludes culling", next: "compare regions" });
    const closed = await save(hooks, { hypothesisAction: "resolve", outcome: "supported", reason: "partial repaint" });
    const stats = await report(hooks);
    assert.equal(stats.hypothesisRefinements, 1);
    assert.equal(stats.hypothesisChanges, 2);
    assert.equal(stats.progress.resolutionPercent, 100);
    assert.equal(stats.activeHypothesis, false);
    assert.deepEqual(stats.pendingReviews, []);
    hooks.session_tree({}, { sessionManager: { getBranch: () => [first, refined, replaced, closed] } });
    assert.equal((await report(hooks)).progress.resolutionPercent, 100);
  }
});

test("guided replacement permits uncertainty and preserves old pending reviews on replay", async () => {
  const legacy = setup("gated");
  const branch = [
    await save(legacy, { objective: "why", hypothesis: "first" }),
    await save(legacy, { hypothesis: "second" }),
  ];
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "1";
  const hooks = setup("gated");
  hooks.start(flash);
  hooks.session_tree({}, { sessionManager: { getBranch: () => branch } });
  await save(hooks, { hypothesisAction: "replace", hypothesis: "third", outcome: "unresolved",
    reason: "missing order", next: "check ordering" });
  const stats = await report(hooks);
  assert.deepEqual(stats.pendingReviews, [1]);
  assert.equal(stats.progress.reviewedUnresolved, 1);
  await save(hooks, { reviewId: 1, outcome: "contradicted", reason: "trace" });
  assert.deepEqual((await report(hooks)).pendingReviews, []);
});

test("guide override respects the current model, visibility, advisory modes and file defaults", async () => {
  writeFileSync(settingsPath, '{"deepseekGuide":true}');
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "0";
  assert.equal(setup("gated").before_agent_start, undefined);
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "invalid";
  assert.throws(() => setup("gated"), /PI_INVESTIGATION_DEEPSEEK_GUIDE/);
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "1";
  for (const mode of ["gated", "investigate"]) {
    const hooks = setup(mode);
    hooks.start(flash);
    await save(hooks, { objective: "why", hypothesis: "first" });
    if (mode === "gated") hooks.start("other");
    await save(hooks, { hypothesis: "second" });
    hooks.start(flash, false);
    await save(hooks, { hypothesis: "third" });
    assert.deepEqual((await report(hooks)).pendingReviews, [1, 2]);
  }
});

test("guided refinements need new evidence and failed attempts preserve the block", async () => {
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "1";
  for (const mode of ["gated", "strict"]) {
    const hooks = setup(mode);
    hooks.start(flash);
    const facts = "cache.c:7 skips updates";
    await save(hooks, { objective: "why", hypothesis: "cache", next: "inspect invalidation", facts });
    toolTurn(hooks, read(["x".repeat(96000)]));
    const before = await report(hooks);
    const change = { hypothesisAction: "refine", hypothesis: "stale cache" };
    for (const extra of [{}, { facts: "  " + facts }, { next: "another check" }, { questions: "race?" }]) {
      await assert.rejects(hooks.execute({ ...change, ...extra }), /new observation.*omit hypothesis/);
    }
    assert.deepEqual(await report(hooks), before);
    assert.ok(hooks.tool_call({ toolName: "read" }).block);
    await save(hooks, { ...change, ruledOut: "race: single writer" });
    assert.equal(hooks.tool_call({ toolName: "read" }), undefined);
    assert.equal((await report(hooks)).hypothesisRefinements, 1);
    await assert.rejects(hooks.execute({ ...change, hypothesis: "older cache", ruledOut: "race: single writer" }), /new observation/);
    await save(hooks, { next: "compare versions" });
    await save(hooks, { hypothesisAction: "resolve", outcome: "supported", reason: "versions differ" });
    assert.equal((await report(hooks)).activeHypothesis, false);
  }
});

test("evidence saved separately supports one refinement on the current branch only", async () => {
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "1";
  const hooks = setup("gated");
  hooks.start(flash);
  const first = await save(hooks, { objective: "why", hypothesis: "race" });
  const fact = await save(hooks, { facts: "a.c:2 two writers" });
  const check = await save(hooks, { next: "check locks" });
  const change = { hypothesisAction: "refine", hypothesis: "two writers race" };
  const resume = branch => hooks.session_tree({}, { sessionManager: { getBranch: () => branch } });
  resume([first]);
  await assert.rejects(hooks.execute(change), /new observation/);
  resume([first, fact, check]);
  const refined = await save(hooks, change);
  resume([first, fact, check, refined]);
  assert.equal((await report(hooks)).refinementsWithoutEvidence, 0);
  await assert.rejects(hooks.execute({ ...change, hypothesis: "two unlocked writers" }), /new observation/);
  await save(hooks, { facts: "a.c:3 locked" });
  await save(hooks, { hypothesisAction: "replace", hypothesis: "cache", outcome: "contradicted", reason: "locked" });
  await assert.rejects(hooks.execute({ ...change, hypothesis: "stale cache" }), /new observation/);
});

test("guided advisory modes still allow a refinement without evidence", async () => {
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "1";
  const hooks = setup("investigate");
  hooks.start(flash);
  const first = await save(hooks, { objective: "why", hypothesis: "cache" });
  const refined = await save(hooks, { hypothesisAction: "refine", hypothesis: "old cache" });
  assert.equal((await report(hooks)).refinementsWithoutEvidence, 1);
  const replay = setup("gated");
  replay.start(flash);
  replay.session_tree({}, { sessionManager: { getBranch: () => [first, refined] } });
  assert.equal((await report(replay)).refinementsWithoutEvidence, 1);
});

test("a guided single-line refine label retains facts and still requires evidence", async () => {
  process.env.PI_INVESTIGATION_DEEPSEEK_GUIDE = "1";
  const hooks = setup("gated");
  hooks.start(flash);
  await save(hooks, { objective: "why", hypothesis: "race" });
  const update = { hypothesis: "refine: two writers race" };
  await assert.rejects(hooks.execute(update), /new observation/);
  for (const extra of [
    { hypothesis: "refine: two writers\nreplace: cache" }, { hypothesis: "maybe refine: two writers" },
    { reviewId: 3 }, { outcome: "supported", reason: "trace" }, { extra: "unknown" },
  ]) await assert.rejects(hooks.execute({ ...update, facts: "trace:2", ...extra }), /No changes saved/);
  const saved = await save(hooks, { ...update, facts: "trace:2", next: "check locks" });
  assert.match(saved.message.content[0].text, /Moved the refine label/);
  assert.deepEqual(saved.message.details.update, {
    facts: "trace:2", hypothesis: "two writers race", hypothesisAction: "refine", next: "check locks",
  });
  assert.equal((await report(hooks)).refinementsWithoutEvidence, 0);
  assert.deepEqual((await report(hooks)).pendingReviews, []);
});

test("review compares only the preceding revision of the active cause on this branch", async () => {
  const hooks = setup("gated");
  const first = await save(hooks, { objective: "why", hypothesis: "first " + "x".repeat(1000) });
  const second = await save(hooks, { hypothesisAction: "refine", hypothesis: "second" });
  await save(hooks, { hypothesisAction: "refine", hypothesis: "third" });
  const sent = [];
  const ctx = {
    model: { id: "test", provider: "local" }, ui: { notify() {} },
    modelRegistry: { streamSimple(_, input) {
      sent.push(JSON.parse(input.messages[0].content));
      return { result: async () => ({ content: [{ type: "text", text: "done" }], stopReason: "stop", usage: {} }) };
    } },
  };
  await hooks.command("review", ctx);
  assert.equal(sent[0].previousRevision, "second");
  hooks.session_tree({}, { sessionManager: { getBranch: () => [first, second] } });
  await hooks.command("review", ctx);
  assert.equal(sent[1].previousRevision.length, 600);
  assert.match(sent[1].previousRevision, /^first .*\.\.\.$/);
  assert.equal(sent[1].notes.hypothesis, "second");
  await save(hooks, { hypothesisAction: "replace", hypothesis: "other", outcome: "contradicted", reason: "trace" });
  await hooks.command("review", ctx);
  assert.equal(sent[2].previousRevision, undefined);
});

test("source checks warn about ranges and identifiers without rejecting facts", async () => {
  const cwd = mkdtempSync(join(temp, "sources-"));
  writeFileSync(join(cwd, "sample.c"), "void read_value() {}\nint count;\n");
  const facts = "sample.c:2 read_value uses count\nsample.c:1-3 range\nmissing.c:1 path";
  const normal = setup("gated", {}, { cwd });
  assert.equal((await normal.execute({ objective: "check", facts })).details.warnings, undefined);
  writeFileSync(settingsPath, '{"checkReferences":true}');
  const hooks = setup("gated", {}, { cwd });
  const result = await hooks.execute({ objective: "check", facts });
  assert.equal(result.details.checkpoint.facts, facts);
  assert.equal(result.details.warnings.length, 3);
  hooks.message_end({ message: { role: "toolResult", toolName: "investigation", ...result } });
  assert.equal((await report(hooks)).referenceWarnings, 3);
  assert.match(result.content[0].text, /does not contain read_value/);
  assert.match(result.content[0].text, /invalid range/);
  assert.match(result.content[0].text, /could not be checked/);
  assert.equal((await hooks.execute({ objective: "check", facts: "sample.c:1-2 read_value" })).details.warnings, undefined);
});

test("reference checks skip traversal and refuse symlink targets", async () => {
  const { checkReferences } = await import("../references.ts");
  const cwd = mkdtempSync(join(temp, "paths-"));
  writeFileSync(join(temp, "private.ts"), "private");
  symlinkSync(join(temp, "private.ts"), join(cwd, "link.ts"));
  assert.deepEqual(await checkReferences(cwd, "../private.ts:80\n/etc/hosts.txt:99\nlink.ts:2"), ["link.ts:2 could not be checked"]);
});

const longRead = () => read(["x".repeat(192004)]);
function finish(hooks, ctx = {}) {
  const message = longRead();
  hooks.message_end({ message });
  return hooks.turn_end({ toolResults: [message] }, ctx);
}
const stall = result => result?.entries.find(e => e.customType === "investigation-stall");

test("stale hypothesis feedback fires once until an exclusion and survives replay", async () => {
  const hooks = setup("investigate");
  const entry = await save(hooks, { objective: "bug", hypothesis: "cache", facts: "file.c:1" });
  assert.equal(stall(hooks.turn_end({ toolResults: [entry.message] })), undefined);
  const first = stall(finish(hooks));
  assert.match(first.content, /contrary evidence/);
  assert.equal(stall(finish(hooks)), undefined);
  const branch = [entry, { type: "message", message: longRead() }, first];
  hooks.session_tree({}, { sessionManager: { getBranch: () => branch } });
  assert.equal(stall(finish(hooks)), undefined);
  await save(hooks, { ruledOut: "Ordering is correct." });
  assert.equal(stall(hooks.turn_end({ toolResults: [entry.message] })), undefined);
  assert.ok(stall(finish(hooks)));
});

test("short tasks, passive modes and missing hypotheses skip stale feedback", async () => {
  for (const mode of ["nudge", "recap", "investigate"]) {
    const hooks = setup(mode);
    await save(hooks, { objective: "bug", hypothesis: mode === "investigate" ? undefined : "cache" });
    assert.equal(stall(finish(hooks)), undefined);
  }
});

test("automatic review is optional, bounded, recorded and delivered once per stalled interval", async () => {
  let requests = 0;
  const ctx = {
    model: { id: "test", provider: "test" }, ui: { notify() {} },
    modelRegistry: { streamSimple(_, request, options) {
      requests++;
      assert.equal(options.maxRetries, 0);
      assert.equal(request.tools, undefined);
      assert.match(request.systemPrompt, /contradiction/);
      return { result: async () => ({ stopReason: "stop", usage: { output: 25 },
        content: [{ type: "thinking", thinking: "SECRET" }, { type: "text", text: "Test ordering." }] }) };
    } },
  };
  const notes = { objective: "bug", hypothesis: "z order", facts: "scene.c:3" };
  const plain = setup("gated");
  await save(plain, notes);
  await finish(plain, ctx);
  assert.equal(requests, 0);
  writeFileSync(settingsPath, '{"autoReview":true}');
  const hooks = setup("gated");
  const entry = await save(hooks, notes);
  const first = stall(await finish(hooks, ctx));
  assert.match(first.content, /Test ordering/);
  assert.doesNotMatch(first.content, /SECRET/);
  assert.equal(hooks.usage.kind, "investigation-review");
  assert.equal((await report(hooks)).automaticReviews, 1);
  const branch = [entry, { type: "message", message: longRead() }, first];
  hooks.session_tree({}, { sessionManager: { getBranch: () => branch } });
  await finish(hooks, ctx);
  const replay = await report(hooks);
  assert.equal(replay.stallPrompts, 1);
  assert.equal(replay.automaticReviews, 1);
  assert.equal(requests, 1);
  await save(hooks, { ruledOut: "mask" });
  await finish(hooks, ctx);
  assert.equal(requests, 2);
});

test("automatic review failure leaves the local reminder and avoids retry loops", async () => {
  writeFileSync(settingsPath, '{"autoReview":true}');
  const hooks = setup("investigate");
  await save(hooks, { objective: "bug", hypothesis: "stale cache" });
  let requests = 0;
  const ctx = { model: { id: "test" }, ui: { notify() {} },
    modelRegistry: { streamSimple() { requests++; throw Error("provider secret"); } } };
  const first = stall(await finish(hooks, ctx));
  assert.match(first.content, /contrary evidence/);
  assert.doesNotMatch(first.content, /secret/);
  assert.equal(stall(await finish(hooks, ctx)), undefined);
  assert.equal(requests, 1);
});

test("review and source settings support environment overrides", async () => {
  const { loadSettings } = await import("../settings.ts");
  writeFileSync(settingsPath, '{"mode":"strict","autoReview":true,"checkReferences":false}');
  const settings = loadSettings(agent, { PI_INVESTIGATION_AUTO_REVIEW: "0", PI_INVESTIGATION_CHECK_REFERENCES: "1" });
  assert.equal(settings.autoReview, false);
  assert.equal(settings.checkReferences, true);
  assert.throws(() => loadSettings(agent, { PI_INVESTIGATION_AUTO_REVIEW: "yes" }), /1 or 0/);
});

test("stalled evidence can receive a review before the first hypothesis", async () => {
  writeFileSync(settingsPath, '{"autoReview":true}');
  const hooks = setup("gated");
  await save(hooks, { objective: "bug", facts: "scene.c:5 render" });
  let prompt;
  const ctx = { model: { id: "test" }, ui: { notify() {} },
    modelRegistry: { streamSimple(_, request) {
      prompt = request.systemPrompt;
      return { result: async () => ({ stopReason: "stop", usage: {}, content: [{ type: "text", text: "Check the render order." }] }) };
    } } };
  const first = stall(await finish(hooks, ctx));
  assert.match(prompt, /No hypothesis is active/);
  assert.match(first.content, /missing evidence/);
  assert.match(first.content, /Check the render order/);
  assert.equal(stall(await finish(hooks, ctx)), undefined);
});

test("decision gate blocks exploration after sustained hypothesis without blocking edit and resets on contradicted replace", async () => {
  writeFileSync(settingsPath, JSON.stringify({
    mode: "skill", storage: "session", checkpointTokens: 1000, enforceTokens: 24000,
    decisionCheckpoints: 3, decisionTokens: 4000, decisionMinTokens: 4000,
  }));
  const hooks = setup(undefined);
  await save(hooks, { objective: "exp vs act", hypothesis: "cause A", next: "check 1" });
  hooks.message_end({ message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(10000) }] } });
  await save(hooks, { facts: "a.c:10", hypothesisAction: "refine", hypothesis: "cause A refined", next: "check 2" });
  hooks.message_end({ message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(10000) }] } });
  await save(hooks, { facts: "a.c:20", next: "check 3" });

  const blk = hooks.tool_call({ toolName: "read", input: {} });
  assert.equal(blk?.block, true);
  assert.match(blk.reason, /^Decision required:/);
  assert.equal(hooks.tool_call({ toolName: "edit", input: {} }), undefined);

  const refineRes = await save(hooks, { facts: "a.c:30", hypothesisAction: "refine", hypothesis: "cause A again" });
  assert.match(refineRes.message.content[0].text, /Decision still required/);
  assert.equal(hooks.tool_call({ toolName: "grep", input: {} })?.block, true);

  await save(hooks, { hypothesisAction: "replace", outcome: "contradicted", reason: "a.c:30 disproves A", hypothesis: "cause B", next: "check B" });
  assert.equal(hooks.tool_call({ toolName: "read", input: {} }), undefined);
});

test("post-resolve lock prevents bypassing edit via plain hypothesis reopen and clears after edit", async () => {
  writeFileSync(settingsPath, JSON.stringify({
    mode: "skill", storage: "session", checkpointTokens: 1000, enforceTokens: 24000,
    decisionCheckpoints: 3, decisionTokens: 4000, decisionMinTokens: 4000,
  }));
  const hooks = setup(undefined);
  await save(hooks, { objective: "exp vs act", hypothesis: "cause A", next: "check" });
  hooks.message_end({ message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(20000) }] } });
  await save(hooks, { hypothesisAction: "resolve", outcome: "supported", reason: "a.c:10 confirmed" });
  hooks.message_end({ message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(18000) }] } });

  const blk = hooks.tool_call({ toolName: "read", input: {} });
  assert.equal(blk?.block, true);
  assert.match(blk.reason, /already confirmed the root cause as supported/);
  assert.equal(hooks.tool_call({ toolName: "edit", input: {} }), undefined);

  // Re-opening a plain hypothesis without contradicting must not bypass the post-resolve lock.
  await save(hooks, { hypothesis: "refined cause A", next: "more checks" });
  assert.equal(hooks.tool_call({ toolName: "bash", input: {} })?.block, true);

  // A successful edit clears the lock permanently.
  hooks.message_end({ message: { role: "toolResult", toolName: "edit", isError: false, content: [{ type: "text", text: "edited" }] } });
  assert.equal(hooks.tool_call({ toolName: "read", input: {} }), undefined);
});

test("insufficientEvidence grants a bounded grace window before requiring a hypothesis again", async () => {
  writeFileSync(settingsPath, JSON.stringify({
    mode: "skill", storage: "session", checkpointTokens: 1000, enforceTokens: 40000,
    decisionCheckpoints: 2, decisionTokens: 4000, decisionMinTokens: 4000,
  }));
  const hooks = setup(undefined);
  await save(hooks, { objective: "exp vs act", hypothesis: "cause A", next: "check 1" });
  hooks.message_end({ message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "x".repeat(20000) }] } });
  await save(hooks, { facts: "a.c:10", next: "check 2" });
  assert.equal(hooks.tool_call({ toolName: "read", input: {} })?.block, true);

  await save(hooks, { insufficientEvidence: "Need to check caller in b.c" });
  assert.equal(hooks.tool_call({ toolName: "read", input: {} }), undefined);

  await save(hooks, { facts: "b.c:1" });
  await save(hooks, { facts: "b.c:2" });
  const reBlocked = hooks.tool_call({ toolName: "read", input: {} });
  assert.equal(reBlocked?.block, true);
  assert.match(reBlocked.reason, /suspected cause in hypothesis/);
});

test("decision gate settings support environment overrides", async () => {
  const { loadSettings } = await import("../settings.ts");
  writeFileSync(settingsPath, '{"mode":"skill","decisionCheckpoints":5,"decisionTokens":60000,"decisionMinTokens":120000}');
  const settings = loadSettings(agent, {
    PI_INVESTIGATION_DECISION_CHECKPOINTS: "3",
    PI_INVESTIGATION_DECISION_TOKENS: "32000",
    PI_INVESTIGATION_DECISION_MIN_TOKENS: "80000",
  });
  assert.equal(settings.decisionCheckpoints, 3);
  assert.equal(settings.decisionTokens, 32000);
  assert.equal(settings.decisionMinTokens, 80000);
  assert.throws(() => loadSettings(agent, { PI_INVESTIGATION_DECISION_CHECKPOINTS: "-1" }), /non-negative integer/);
});
