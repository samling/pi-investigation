import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function requestedTool(text: string) {
  const request = text.replace(/^please\s+/i, "");
  if (/^(?:check|show|list|get)\b/i.test(request)
    && /\b(?:diagnostics|lsp (?:errors|warnings))\b/i.test(request)) return "lens_diagnostics";
  if (/^delegate\b.+\bto (?:an? )?(?:explore |general-purpose )?subagent\b/i.test(request)
    || /^(?:have|ask) (?:an? )?(?:separate )?(?:general-purpose |explore )?(?:agent|subagent) (?:to )?(?:independently )?(?:review|search|inspect|find)\b/i.test(request)) {
    return "Agent";
  }
}

function lookupTool(text: string) {
  if (!/^(?:please )?(?:where is|locate|find|show|what(?:'s| is| does))\b/i.test(text)) return;
  if (/\b(?:edit|fix|change|modify|replace|rename|refactor|delete|run|implement|also|avoid|without|don't|do not|only|then)\b/i.test(text)) return;
  if (/\b(?:bash|rg|grep|symbol_search|read_symbol|read_enclosing|use|using|instead|tools?|shell|commands?|terminal|search with)\b/i.test(text)) return;
  if (/\band\s+(?!line\b)/i.test(text)) return;

  const file = /(?:^|[\s`"'])(?:[\w.\/-]+\/)?[\w-]+\.(?:[cm]?[jt]sx?|py|rs|go|c|cc|cpp|cxx|h|hpp|java|kt|swift|rb|cs|lua|zig)\b/i;
  if (file.test(text)) {
    if (/\bline\s+\d+\b/i.test(text)) return "read_enclosing";
    const named = /\b(?:function|method|symbol|body of|implementation of|class)\s+(?!in\b|of\b)[\w.:]+/i;
    const behavior = /^what does\s+[\w.:]+\s+(?:do\s+)?in\b/i;
    if (named.test(text) || behavior.test(text)) return "read_symbol";
    return;
  }

  const location = /\bwhere is (?:the (?:method|function|class) )?[\w.:]+ (?:defined|implemented)\b/i;
  if (location.test(text) || /\b(?:definition|implementation) of [\w.:]+/i.test(text)) return "symbol_search";
}

export function guidance(prompt: string, selected: readonly string[], hidden: readonly string[]) {
  if (prompt.length > 400) return "";
  const text = prompt.trim().replace(/`([\w./:-]+)`/g, "$1");
  if (/[\r\n]/.test(text)) return "";
  const visible = (name: string) => selected.includes(name) && !hidden.includes(name);
  const requested = requestedTool(text);
  if (requested) {
    if (!visible(requested) || /\b(?:no|never|not|don't|without|avoid|instead|(?<!read-)only|before|after|then|first|if|bash|tools?|shell|commands?|background|use|using)\b/i.test(text)) return "";
    return `For this request, make exactly one tool call on the first turn: ${requested}.`;
  }
  const tool = lookupTool(text);
  if (!tool || !visible(tool)) return "";
  const fallback = visible("grep") ? "grep" : visible("bash") ? "rg via bash" : undefined;
  const retry = fallback ? ` If it fails, try ${fallback}.` : "";
  return `For this lookup, make exactly one tool call on the first turn: ${tool}.${retry}`;
}

export default function toolChoice(pi: ExtensionAPI) {
  pi.on("before_agent_start", (event, ctx) => {
    if (event.messageType !== "user") return;
    const opts = event.systemPromptOptions;
    const id = opts.model?.id ?? ctx.model?.id;
    if (!id || !/(^|\/)deepseek-v4(?:[.-]|$)/i.test(id)) return;
    const hint = guidance(event.prompt, opts.selectedTools, opts.hiddenTools);
    if (hint && !opts.promptGuidelines.includes(hint)) opts.promptGuidelines.push(hint);
  });
}
