# @pi-kode/permissions

Standalone `pi` governance extension providing tool permissions, planning mode, lifecycle hooks, and policy-enforced subagents.

## What's new in 0.4.0

- Toggle Plan mode with `/plan`: enter planning, then run it again to approve the draft or explicitly leave without approving it. Both choices restore the previous permission mode.
- Plan reviews open as a focused, full-width overlay. Headings, actions, and key hints stay fixed while the draft scrolls under a line-range indicator; press `r` to toggle the exact source and Esc to dismiss.
- Approval controls only accept input while the overlay fits the terminal. A window too short to show the actions now prompts you to resize, and stale selections cannot approve; Esc still dismisses.
- Drafts render Markdown subsections in your pi theme without leaking `###` markers, and control characters and terminal hyperlink escapes are neutralized so a draft cannot drive the review surface.
- Drafts are restored on restart and kept separate when branching. Plan mode also blocks executable hooks, project permission changes, and general-purpose subagents.
- Agent-initiated `EnterPlanMode` always asks first: the TUI shows bordered **Yes, start a plan** / **No, not now** option cards and only enters Plan mode after you pick Yes. Unattended calls fail explicitly instead of assuming consent.
- Plan mode prompts render each pickable option as a bordered card in the TUI: the start confirmation, `AskUserQuestion` choices, and the plan review actions.

## Capabilities

### 1. Permissions and policy rules

Intercepts tool calls and evaluates them against the active permission mode and configured `allow`, `ask`, and `deny` rules.

#### Permission modes

Run `/permissions` or `/permissions mode` to open the picker, or switch directly with `/permissions mode <mode>`. In the TUI the picker opens in place of the composer and is searchable: type to filter access modes, use Up/Down or PgUp/PgDn to move, Enter to switch modes, and Esc to cancel. Non-TUI and RPC sessions fall back to the plain mode selector.

- **Auto Accept** (`auto-accept`, default): automatically allows workspace reads (`Read`, `Glob`, `Grep`, `TaskGet`, `TaskList`, `TaskOutput` within the workspace), read-only subagents (`Explore`, `Plan`), workflow tools, and non-dangerous read-only shell commands. Safe shell commands are limited to strict tokenization with no pipes, redirections, expansions, or compound operators: `ls` within the workspace; `cat`, `head`, `tail`, and `wc` on workspace files that are not sensitive (such as `.env*`, keys, credentials, or `.git`); `pwd`; and read-only git queries (`status`, `diff`, `log`, `show`, `blame`, `branch` listing, `rev-parse`, `describe`, `ls-files`, `ls-tree`, `grep`, `shortlog`) with dangerous output/execution options blocked. `git --no-pager` is supported for these queries, and `git -C <workspace directory> status` works too. File mutations, other shell commands, paths outside the workspace, and sensitive files require approval unless matched by an `allow` rule; explicit `ask` and `deny` rules take precedence.
- **Ask Everything** (`ask`): requires approval before every tool call, including reads and calls covered by `allow` rules. Session approvals are not reused. Explicit `deny` rules still block.
- **Accept Edits** (`acceptEdits`): like Qwen Code's Auto-Edit, allows workspace reads and edits without prompting. Shell commands (including read-only shell commands) and edits that resolve outside the workspace still ask unless matched by an `allow` rule. Explicit `ask` and `deny` rules take precedence.
- **Full Access** (`fullAccess`): allows operations without approval, including those covered by `ask` rules. Explicit `deny` rules still apply. Full Access does not grant operating-system privileges or bypass external sandboxes.
- **Plan** (`plan`): blocks source edits and shell while the agent researches and drafts a plan. Restore the previous mode by approving the reviewed revision or explicitly leaving without approval via `/plan`.

Use `/permissions mode acceptEdits` to stop approving routine edits without granting Full Access. For a command you trust in a trusted project, add an exact rule such as `/permissions allow Bash(npm test)`. Only allow commands whose effects you trust: a test or build script can execute arbitrary code, and permission rules are not an OS sandbox. To start new sessions in Accept Edits, set `permissions.defaultMode` to `acceptEdits`.

The old `safe` ID is accepted in commands, settings, and saved sessions as an alias for `auto-accept`. Legacy `default` session state also restores as `auto-accept`. Legacy modes `dontAsk` and `bypassPermissions` remain supported. Mode selection is persisted per session branch.

Use `/permissions status` to inspect the active mode (for example, `Auto Accept (auto-accept)`), loaded rules, session approval count, and session wildcard rules. While in Plan mode, use `/plan` to open the review instead of the mode picker. The agent can request approval with `ExitPlanMode`.

#### Interactive approvals and session grants

When a tool call requires approval, the UI prompts with:

- `Allow once`
- `Allow this exact call for session` (bound to tool name, input hash, canonical target path, policy fingerprint, and mode; not offered in `ask` mode)
- Session wildcard rules where applicable, such as `Bash(<prefix>:*)`, `Edit(<dir>/**)`, or `Grep(<dir>/**)` (not offered in `ask` mode)
- `Deny`

Before allowing execution after an approval prompt, the extension re-checks the policy fingerprint, input hash, and canonical path so changes during approval are rejected. Session grants and session rules persist in the session branch and are restored on session load or tree navigation.

#### Policy rules and tool aliasing

Add persistent project rules with `/permissions allow <Rule>`, `/permissions ask <Rule>`, or `/permissions deny <Rule>` (saved to `.pi/settings.local.json`; requires project trust).

Rules are evaluated in order: `deny`, then `ask`, then `allow`.

- **Tool rules**: `Bash`, `Edit`, `Write`, `Read`, `Glob`, `Grep`, `NotebookEdit`, `Agent`, etc.
- **Path globs**: e.g. `Edit(src/**)` or `Read(/path/to/file)`. Both lexical and canonical (symlink-resolved) paths are checked.
- **Shell rules**: exact commands (`Bash(npm test)`) or safe command prefixes (`Bash(npm test:*)`). Shell prefix parsing rejects compound operators (`;`, `&&`, `||`, `|`), redirections, expansions (`$`, backticks), and newlines, and normalizes redundant `cd <cwd> && ...` prefixes.
- **Tool aliases**: native `pi` tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) map to `Read`, `Write`, `Edit`, `Bash`, `Grep`, `Glob`. Rules can match either the dispatched name or its alias (for example, `edit(src/**)` or `Edit(src/**)`). `TaskRun` shares `Bash` policy, `AgentBatch` shares `Agent` policy, and `NotebookEdit` shares `Edit` policy.

### 2. Planning mode and user clarification

| Command | Behavior |
| --- | --- |
| `/plan` | Enter Plan mode. If already planning, open the review or leave without approving, even if no draft has been written. |
| `/plan <task>` | Enter Plan mode if needed and send a planning task to the assistant. |
| `/plan-path` | Show the full path of the current or most recent draft. |

You can also enter from the `/permissions` mode picker or with `EnterPlanMode`. When the agent calls `EnterPlanMode`, it first asks **“Would you like to start a plan?”** with explicit bordered **Yes, start a plan** and **No, not now** options; Plan mode starts only after you choose Yes, and a declined or dismissed prompt leaves the current mode unchanged. Set `permissions.defaultMode` to `plan` to start new sessions in Plan mode with Auto Accept as the return mode.

- The composer shows the planning status. Use **`/plan-path`** to reveal the full draft path on demand. Each new plan gets its own private draft. Navigating to a branch with an inherited draft copies it before that branch can edit; restarting on the same branch restores the draft without restoring its outstanding review.
- Plan mode allows permission-checked reads, read-only subagents, workflow metadata tools, and `Write` or `Edit` on the designated draft only. It blocks other writes, unknown tools, shell (including `!` and background launches), executable lifecycle hooks, and changes to project permission rules. Entry is refused while tracked mutating tools, hooks, or background jobs are active. This is a tool policy, not an OS sandbox; it cannot stop external processes.
- The review opened by **`/plan`** or **`ExitPlanMode`** shows the full revision and names the permission mode that approval restores. In the terminal it opens as a focused, full-width overlay that renders the draft as Markdown in your pi theme, keeping the title, actions, and key hints visible while the draft scrolls under a line-range indicator. Use arrow or page keys to scroll, `r` to toggle source, Tab or Shift+Tab to move between the bordered action cards, Enter to choose, and Esc to dismiss. If the window is too short to show every action, the overlay asks you to resize it and ignores all other input until it fits, so a stale selection cannot approve. RPC clients get the draft as text. **Keep planning** accepts optional feedback; **Edit plan** saves changes for a fresh review. The agent's `ExitPlanMode` tool can leave only after explicit approval of the unchanged revision. The **Leave without approving** action is available only through the user's `/plan` command; it restores the prior mode without marking the draft approved or starting a turn. Approving via `/plan` also does not start a turn; the reviewed snapshot is available to the assistant on the next prompt.
- **`AskUserQuestion`** asks 1–4 structured single-select questions (each with 2–4 options plus a custom free-text option) via TUI/RPC UI. In the TUI each option is a bordered, arrow-key selectable card; RPC clients get the plain selector with the same labels. Fails explicitly in unattended/non-UI sessions.

### 3. Lifecycle hooks

Runs configured shell command hooks from `hooks.<Event>` in `.pi/settings.json` / `.pi/settings.local.json` (project hooks require project trust).

Supported events wired in this extension:

- `SessionStart` / `SessionEnd`
- `UserPromptSubmit` (can block prompts or append context)
- `PreToolUse` (can block tool calls; input rewrites on native tools are rejected)
- `PostToolUse` / `PostToolUseFailure` (can append additional context to tool results)
- `Stop` (can keep the agent working when a stop hook blocks settling)

Hooks receive a JSON payload on stdin and `CLAUDE_PROJECT_DIR` in their environment. Tool hooks support `*` or pipe-separated matchers (e.g. `Bash|Edit`) and configurable timeouts (default 30s, max 120s). Exit code `2` denies/blocks the operation; JSON stdout can return `decision`, `continue`, and `hookSpecificOutput` (`permissionDecision`, `additionalContext`).

### 4. Subagents

- **`Agent`**: launches an isolated child `pi` session with role `Explore`, `Plan`, or `general-purpose`, inheriting the parent model, thinking level, and permission policy.
  - `Explore` and `Plan` receive read-only tools (`read`, `grep`, `find`, `ls`). Only these roles can be launched in Plan mode.
  - `general-purpose` (outside `plan` mode) receives `read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`.
  - Recursive delegation is disabled. Child tool calls are evaluated against the parent policy, and approvals route through the parent UI.
  - Supports `resume` by saved agent UUID (keeping the original role), `max_turns` (default 20, max 100), and `timeout` (default 600s, max 3600s).
- **`AgentBatch`**: runs 1–8 independent subagent requests concurrently with a cap of 4 active children at once, preserving individual reports even when a sibling fails.
- **Live dashboard**: open `/agents` or press **Ctrl+Shift+A** in the terminal to inspect subagents without leaving the parent session. Shows queued/running runs, current tool activity, live assistant text and tool output, and completed/failed/cancelled runs.
  - **Tab / Shift+Tab / ← / →**: switch agents. **↑ / ↓ / PgUp / PgDn / Home**: scroll output. **f / End**: follow live output.
  - **c**: cancel the selected queued or running agent; siblings continue. **Esc**: close the dashboard without cancelling work.
  - Permission approvals stay in the parent UI; a child approval closes the dashboard so you can respond. The status widget indicates agents awaiting approval. Reopen the dashboard afterward.
  - Retains up to 40 finished runs and the last 64,000 characters of live output per run in memory. Hidden reasoning is not displayed. History is cleared and active runs are cancelled when the parent session changes or closes; existing saved agent sessions remain available for resume.
  - RPC/non-terminal `/agents` returns a text snapshot instead of an interactive view. The keyboard shortcut requires a terminal that distinguishes Ctrl+Shift+A; `/agents` works without it.

## Configuration

Settings are loaded from:

1. `~/.pi/settings.json`
2. `<workspace>/.pi/settings.json` (when project trust is granted)
3. `<workspace>/.pi/settings.local.json` (when project trust is granted)

Example `.pi/settings.json`:

```json
{
  "permissions": {
    "defaultMode": "auto-accept",
    "allow": ["Bash(npm test:*)"],
    "ask": ["Write(src/**)"],
    "deny": ["Bash(rm -rf:*)"]
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "./scripts/check-command.sh",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

## Installing from npm

The committed `.npmrc` routes `@pi-kode` packages to the public npm registry. The package is published publicly at [npmjs.com/settings/pi-kode/packages](https://www.npmjs.com/settings/pi-kode/packages) and requires no authentication to install:

```sh
npm install @pi-kode/permissions
```

Or install `@pi-kode/permissions` through `pi`'s package manager.

## Contributing & Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for local setup, running tests and type checks, architecture guidelines, and the release process.
