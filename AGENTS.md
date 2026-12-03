# AGENTS.md

## What this is

A Paseo plugin (`paseo-devin-ultrafast`, provider ID `devin-ultrafast`) that exposes the
signed-in Devin CLI as an ACP provider inside Paseo. It offers four model entries —
Fusion Opus + SWE-2.1, Fusion Neon + SWE-2.1, SWE-2.1, and SWE-2.1 Ultrafast (default) —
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
