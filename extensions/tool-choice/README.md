# DeepSeek tool choice for Pi

This optional extension suggests one tool for direct code lookups, diagnostic checks and explicit requests to delegate a task.
It works independently of Pi investigation.

## Install

Run this command at the root of the repository.

```sh
pi install "$PWD/extensions/tool-choice"
```

Start a new Pi session or enter `/reload`.
Use `pi list` to check the package path.

## How it works

The extension checks short, single-line English requests of up to 400 characters for DeepSeek V4 models.
The extension asks the model to make one tool call on its first turn.
It adds this guideline only if Pi exposes the matching tool to the model.
You can enclose a symbol or file path in backticks.

| Example request | Suggested first tool |
| --- | --- |
| Where is resize defined? | `symbol_search` |
| What does resize in src/widget.cpp return? | `read_symbol` |
| Show the function at line 42 in src/widget.cpp. | `read_enclosing` |
| Check the cached diagnostics for app.ts. | `lens_diagnostics` |
| Delegate a search for resize to an Explore subagent. | `Agent` |

The extension never starts an agent itself. Pi and the model handle the request.
If a source lookup fails, the guideline suggests `grep` or `rg` through `bash` when available.
The extension uses text patterns. It can miss a request or select the wrong tool.
The model can ignore the suggestion or call more than one tool.
A search result can rank files without identifying the definition line.
Check the source before you report an exact line number.

The extension adds no tools, permissions, or model requests.
The first-tool guidance in [@bacnh85/pi-deepseek-tools](https://pi.dev/packages/@bacnh85/pi-deepseek-tools) inspired this approach.

## Remove

Run this command at the root of the repository.

```sh
pi remove "$PWD/extensions/tool-choice"
```
