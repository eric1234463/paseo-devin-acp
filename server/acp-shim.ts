import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

/**
 * Self-contained stdio shim executed via `node -e <source> -- <executable> [args...]`.
 *
 * Devin CLI emits `available_commands_update` before its `session/new` JSON-RPC response,
 * and `@getpaseo/plugin`'s ACP adapter drops `session/update` notifications whose
 * `sessionId` does not yet match `nativeSessionId` (which is only learned from that
 * response). This shim holds `available_commands_update` for unconfirmed sessions and
 * flushes the latest snapshot ~25ms after `session/new` resolves so it arrives in a
 * subsequent read once `nativeSessionId` is registered.
 */
export const ACP_SHIM_SOURCE = `"use strict";
const { spawn } = require("node:child_process");
const readline = require("node:readline");

// Under \`node -e "..." -- <executable> [args...]\`, \`--\` is stripped by Node
// and process.argv.slice(1) starts directly at <executable>.
const [executable, ...args] = process.argv.slice(1);
if (!executable) {
  process.stderr.write("usage: node -e <acp-shim> -- <command> [args...]\\n");
  process.exit(2);
}

const env = { ...process.env };
const origElectronRunAsNode = env.PASEO_DEVIN_ORIG_ELECTRON_RUN_AS_NODE;
delete env.PASEO_DEVIN_ORIG_ELECTRON_RUN_AS_NODE;
if (origElectronRunAsNode !== undefined) {
  env.ELECTRON_RUN_AS_NODE = origElectronRunAsNode;
} else {
  delete env.ELECTRON_RUN_AS_NODE;
}

const child = spawn(executable, args, { stdio: ["pipe", "pipe", "inherit"], env });
child.on("error", (err) => {
  process.stderr.write((err && err.message ? err.message : String(err)) + "\\n");
  process.exit(1);
});

process.stdout.on("error", () => {});
child.stdin.on("error", () => {});

const confirmedSessions = new Set();
const pendingNewSessions = new Set();
const heldCommands = new Map();
const flushTimers = new Map();
let exiting = false;
let outputChain = Promise.resolve();

function writeLine(line) {
  outputChain = outputChain.then(
    () =>
      new Promise((resolve) => {
        if (process.stdout.destroyed || !process.stdout.writable) {
          resolve();
          return;
        }
        if (process.stdout.write(line + "\\n")) {
          resolve();
        } else {
          const done = () => {
            process.stdout.off("drain", done);
            process.stdout.off("close", done);
            process.stdout.off("error", done);
            resolve();
          };
          process.stdout.on("drain", done);
          process.stdout.on("close", done);
          process.stdout.on("error", done);
        }
      }),
  );
}

const inbound = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
inbound.on("line", (line) => {
  try {
    const message = JSON.parse(line);
    if (message && message.method === "session/new" && message.id !== undefined) {
      pendingNewSessions.add(message.id);
    } else if (message && message.method === "session/load") {
      const sessionId = message.params && message.params.sessionId;
      if (typeof sessionId === "string") confirmedSessions.add(sessionId);
    }
  } catch {}
  if (!child.stdin.destroyed && child.stdin.writable) {
    child.stdin.write(line + "\\n");
  }
});
inbound.on("close", () => {
  if (!child.stdin.destroyed) child.stdin.end();
});

const outbound = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
outbound.on("line", (line) => {
  let hold = false;
  try {
    const message = JSON.parse(line);
    if (message && message.method === "session/update") {
      const sessionId = message.params && message.params.sessionId;
      const kind =
        message.params &&
        message.params.update &&
        message.params.update.sessionUpdate;
      if (typeof sessionId === "string" && kind === "available_commands_update") {
        if (!confirmedSessions.has(sessionId)) {
          heldCommands.set(sessionId, line);
          hold = true;
        } else if (flushTimers.has(sessionId)) {
          clearTimeout(flushTimers.get(sessionId));
          flushTimers.delete(sessionId);
          heldCommands.delete(sessionId);
        }
      }
    } else if (
      message &&
      message.method === undefined &&
      message.id !== undefined &&
      pendingNewSessions.delete(message.id)
    ) {
      const sessionId = message.result && message.result.sessionId;
      if (typeof sessionId === "string") {
        confirmedSessions.add(sessionId);
        writeLine(line);
        hold = true;
        if (heldCommands.has(sessionId)) {
          const timer = setTimeout(() => {
            flushTimers.delete(sessionId);
            const held = heldCommands.get(sessionId);
            heldCommands.delete(sessionId);
            if (held && !exiting) writeLine(held);
          }, 25);
          flushTimers.set(sessionId, timer);
        }
      } else if (pendingNewSessions.size === 0) {
        heldCommands.clear();
      }
    }
  } catch {}
  if (!hold) writeLine(line);
});

child.once("close", (code, signal) => {
  exiting = true;
  for (const timer of flushTimers.values()) clearTimeout(timer);
  flushTimers.clear();
  outputChain.then(() => process.exit(signal ? 1 : (code ?? 0)));
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {}
  });
}
`;

/**
 * Wraps a provider launch so `process.execPath` runs the inline ACP stdio shim
 * (with `ELECTRON_RUN_AS_NODE=1` for Electron-based Paseo daemons) and spawns
 * the original command with its original `ELECTRON_RUN_AS_NODE` environment.
 */
export function wrapLaunchWithAcpShim(launch: ProviderLaunch): ProviderLaunch {
  const env: Record<string, string> = {
    ...launch.env,
    ELECTRON_RUN_AS_NODE: "1",
  };
  if (launch.env.ELECTRON_RUN_AS_NODE !== undefined) {
    env.PASEO_DEVIN_ORIG_ELECTRON_RUN_AS_NODE = launch.env.ELECTRON_RUN_AS_NODE;
  } else {
    delete env.PASEO_DEVIN_ORIG_ELECTRON_RUN_AS_NODE;
  }
  return {
    command: process.execPath,
    args: ["-e", ACP_SHIM_SOURCE, "--", launch.command, ...launch.args],
    env,
  };
}
