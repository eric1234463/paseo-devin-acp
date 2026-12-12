# AGENTS.md

## What this is

A Paseo plugin (`paseo-devin-ultrafast`, provider ID `devin-ultrafast`) that exposes the
signed-in Devin CLI as an ACP provider inside Paseo. It offers five model entries —
Fusion Opus + SWE-2.1, Fusion Neon + SWE-2.1, Fusion Astra 6.3 + SWE-2.1, SWE-2.1, and SWE-2.1 Ultrafast (default) —
and a usage source showing the Devin account's daily/weekly quota in the composer context ring.

## Layout

- `index.server.ts` — plugin entry. Registers the ACP provider (`runAcpProvider` from
  `@getpaseo/plugin/server/acp`) with `command: ["devin", "acp", "--model", swe-2-1-lightning]`
  and the model transformers that map the two SWE speed entries onto Devin's native
  `model`/`speed` config.
- `server/acp-shim.ts` — inline stdio shim (`wrapLaunchWithAcpShim`) delaying
  `available_commands_update` until after `session/new` resolves, advertising
  `clientCapabilities.elicitation.form` and `cognition.ai/subagentSupport`, and
  forwarding `elicitation/create` and subagent `session/update` notifications over IPC.
- `server/elicitation.ts` — `createElicitationBridge()`. Bridges `elicitation/create`
  requests from `server/acp-shim.ts` to Paseo `kind: "question"` permission prompts and
  routes subagent IPC messages into `server/subagents.ts`.
- `server/subagents.ts` — `subagentToolCalls` transformer (`run_subagent`/`read_subagent`
  cards) and `createSubagentTracker()`, mapping Devin ACP subagent events into native
  Paseo child sessions (`restoration: "parent"`) and timelines.
- `server/usage.ts` — `createUsageSource()`. Reads `~/.local/share/devin/credentials.toml`
  (or `$XDG_DATA_HOME/devin/credentials.toml`) and queries GetUserStatus for quota.
- `paseo-plugin.json` — plugin manifest; requires Paseo `>=0.17.6`.
- `OVERVIEW.md` — user-facing plugin overview.

## Commands

- Typecheck (verification after any change): `npm run typecheck`
- Install/reload the plugin: `paseo plugin install "$PWD"`

## Runtime dependency

The daemon needs a signed-in Devin CLI on its PATH. Check account availability and pricing
with `devin models`.

## Conventions

- TypeScript, zod for validation, no build step — Paseo loads the `.ts` directly.
- Keep `files` in `package.json` in sync with what the plugin ships.

## Pitfalls & Verification

- **`session.subsession` negotiation & replay order**: `runAcpProvider` does not advertise
  `"session.subsession"`. Whenever emitting child `session.opened` (`parentSessionId`),
  gate on `request.capabilities.includes("session.subsession")`, include `"session.subsession"`
  in `ProviderConnection.capabilities`, parent `session.opened.capabilities`, and child
  `session.opened.capabilities` (for nested depth-2). During `session/load` replay,
  `runAcpProvider` replays updates before emitting parent `session.opened`; buffer child
  events until parent `session.opened` has been emitted, then flush before `session.ready`.
- **Devin ACP quirks**:
  - `initialize` must set `clientCapabilities._meta["cognition.ai/subagentSupport"] = true`
    to receive full subagent thoughts/tools/messages.
  - `usage_update` carries `cognition.ai/subagent_context.parentAgentId === "root"` for the
    root session (pass through) and `<agentId>` for children (hold so child context does not
    overwrite the parent context ring).
  - `ACP_SHIM_SOURCE` is a TypeScript template literal run via `node -e`: never use unescaped
    backticks, `${...}`, or literal `\n`, and keep IPC independent of `bypassElicitation`.
- **Reloading safely**:
  - Check `paseo plugin ls` (`DIRECTORY` column) before reloading — worktree edits are not
    loaded until merged into the installed checkout (or reinstalled from the worktree).
  - Never run `paseo plugin reload paseo-devin-ultrafast` from inside a `devin-ultrafast`
    agent session; it terminates the caller's own provider connection mid-turn.
- **Verify beyond `paseo plugin ls`**: Paseo's `PluginRuntime` closes a provider connection
  on protocol violations without crashing the plugin process, so `paseo plugin ls` still shows
  `running`. After any bridge/shim change, run `npm run typecheck`, reload, trigger a real
  session open/resume, and check `~/.paseo/daemon.log` for `session.subsession` or
  `Provider connection is closed` errors.
