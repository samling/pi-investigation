import { test } from "node:test";
import assert from "node:assert/strict";
import install, { guidance } from "../extensions/tool-choice/index.ts";

const target = "litellm/DeepSeek-V4.1-flash-1214-derisked";

function start(id, ctxId) {
  let handler;
  install({ on(event, callback) {
    assert.equal(event, "before_agent_start");
    handler = callback;
  } });
  const opts = {
    model: id ? { id } : undefined,
    selectedTools: ["symbol_search", "read", "bash"],
    hiddenTools: [],
    promptGuidelines: ["Keep this guideline."],
  };
  const ctx = { model: { id: ctxId } };
  for (let i = 0; i < 2; i++) assert.equal(handler({ messageType: "user", prompt: "Where is foo defined?", systemPromptOptions: opts }, ctx), undefined);
  return opts.promptGuidelines;
}

test("adds one guideline and preserves other extensions' instructions", () => {
  const lines = start(target, "other");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "Keep this guideline.");
  assert.match(lines[1], /symbol_search/);
  assert.match(lines[1], /rg via bash/);
  assert.equal(start(undefined, "deepseek-v4-flash").length, 2);
});

test("follows the request model after a switch", () => {
  for (const id of ["deepseek-v3", "deepseek-v40", "other-deepseek-v4", "other"]) {
    assert.equal(start(id, target).length, 1);
  }
});

const tools = ["read_symbol", "read_enclosing", "symbol_search", "bash"];

test("selects one tool for a direct source lookup", () => {
  for (const [prompt, expected] of [
    ["Where is Foo::bar implemented?", "symbol_search"],
    ["Where is `Foo::bar` implemented? Give the source path and line.", "symbol_search"],
    ["What does `resize` do in `src/widget.cpp`?", "read_symbol"],
    ["Find the definition of resize.", "symbol_search"],
    ["What does resize in src/widget.cpp return?", "read_symbol"],
    ["What does resize do in src/widget.cpp?", "read_symbol"],
    ["Show the body of resize in src/widget.cpp.", "read_symbol"],
    ["What's in the function surrounding line 42 of src/widget.cpp?", "read_enclosing"],
  ]) {
    assert.equal(guidance(prompt, tools, []),
      `For this lookup, make exactly one tool call on the first turn: ${expected}. If it fails, try rg via bash.`);
  }
});

test("respects hidden and missing tools", () => {
  const prompt = "Locate the definition of resize.";
  assert.equal(guidance(prompt, tools, ["symbol_search"]), "");
  assert.equal(guidance(prompt, ["bash"], []), "");
  assert.doesNotMatch(guidance(prompt, tools, ["bash"]), /bash|grep/);
  assert.match(guidance(prompt, [...tools, "grep"], []), /try grep/);
});

test("leaves general work and explicit tool constraints alone", () => {
  for (const prompt of [
    "Is my working tree clean?",
    "Find the definition of resize and rename it.",
    "Show the first 20 lines of main.c.",
    "Where is foo defined? Use only bash.",
    "Where is foo defined? Use rg.",
    "Where is foo defined? No tools.",
    "Find the definition of foo and explain its callers.",
    "Where is foo defined?\nRead the docs.",
    "Where is foo defined? " + "a".repeat(400),
  ]) assert.equal(guidance(prompt, tools, []), "");
});

test("direct diagnostics and explicit delegation use the requested visible tool", () => {
  const selected = ["lens_diagnostics", "Agent", "bash"];
  for (const [prompt, tool] of [
    ["Check the cached diagnostics for app.ts.", "lens_diagnostics"],
    ["Show current LSP errors in app.ts.", "lens_diagnostics"],
    ["Delegate a read-only search for foo to an Explore subagent.", "Agent"],
    ["Have a separate general-purpose agent independently review the diff.", "Agent"],
  ]) {
    assert.equal(guidance(prompt, selected, []),
      `For this request, make exactly one tool call on the first turn: ${tool}.`);
    assert.equal(guidance(prompt, selected, [tool]), "");
    assert.equal(guidance(prompt, ["bash"], []), "");
  }
  for (const prompt of [
    "Review the current diff.", "Should we delegate this to an agent?",
    "Show diagnostics using bash.", "Check the diagnostics after running the tests.",
    "Ask an agent to review only if necessary.", "Check diagnostics. No tools.",
    "Delegate the search to a background subagent.",
  ]) assert.equal(guidance(prompt, selected, []), "");
});
