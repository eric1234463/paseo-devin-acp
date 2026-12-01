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
const net = require("node:net");
const readline = require("node:readline");

// Under \`node -e "..." -- <executable> [args...]\`, \`--\` is stripped by Node
// and process.argv.slice(1) starts directly at <executable>.
const [executable, ...args] = process.argv.slice(1);
if (!executable) {
  process.stderr.write("usage: node -e <acp-shim> -- <command> [args...]\\n");
  process.exit(2);
}

const env = { ...process.env };
const elicitSock = env.PASEO_DEVIN_ELICIT_SOCK || "";
delete env.PASEO_DEVIN_ELICIT_SOCK;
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
const pendingElicitRpcIds = new Set();
let bypassElicitation = !elicitSock;
let ipcSocket = null;
let ipcConnected = false;
let ipcClosed = false;
const ipcQueue = [];
let exiting = false;
let outputChain = Promise.resolve();

function writeChildLine(line) {
  if (!child.stdin.destroyed && child.stdin.writable) {
    child.stdin.write(line + "\\n");
  }
}

function cancelPendingElicitations() {
  for (const rpcId of [...pendingElicitRpcIds]) {
    pendingElicitRpcIds.delete(rpcId);
    writeChildLine(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: { action: "cancel" } }));
  }
}

function ensureIpcSocket() {
  if (!elicitSock || ipcSocket || ipcClosed) return ipcSocket;
  const socket = net.createConnection(elicitSock);
  ipcSocket = socket;
  socket.on("connect", () => {
    ipcConnected = true;
    while (ipcQueue.length > 0 && !socket.destroyed && socket.writable) {
      socket.write(ipcQueue.shift());
    }
  });
  const ipcInbound = readline.createInterface({ input: socket, crlfDelay: Infinity });
  ipcInbound.on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg && msg.type === "elicit_response" && pendingElicitRpcIds.delete(msg.rpcId)) {
        writeChildLine(JSON.stringify({ jsonrpc: "2.0", id: msg.rpcId, result: msg.result }));
      }
    } catch {}
  });
  const onDisconnect = () => {
    ipcInbound.close();
    ipcConnected = false;
    ipcClosed = true;
    cancelPendingElicitations();
  };
  socket.on("close", onDisconnect);
  socket.on("error", onDisconnect);
  return socket;
}

function sendIpc(payload) {
  if (bypassElicitation || !elicitSock || ipcClosed) return false;
  ensureIpcSocket();
  const frame = JSON.stringify(payload) + "\\n";
  if (ipcConnected && ipcSocket && !ipcSocket.destroyed && ipcSocket.writable) {
    ipcSocket.write(frame);
  } else {
    ipcQueue.push(frame);
  }
  return true;
}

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
  let outLine = line;
  try {
    const message = JSON.parse(line);
    if (message && message.method === "initialize" && message.id !== undefined) {
      const caps = message.params && message.params.clientCapabilities;
      if ((caps && caps.elicitation) || !elicitSock) {
        bypassElicitation = true;
      } else {
        bypassElicitation = false;
        ensureIpcSocket();
        outLine = JSON.stringify({
          ...message,
          params: {
            ...(message.params || {}),
            clientCapabilities: {
              ...(caps || {}),
              elicitation: { form: {} },
            },
          },
        });
      }
    } else if (message && message.method === "session/new" && message.id !== undefined) {
      pendingNewSessions.add(message.id);
    } else if (message && message.method === "session/load") {
      const sessionId = message.params && message.params.sessionId;
      if (typeof sessionId === "string") {
        confirmedSessions.add(sessionId);
        sendIpc({ type: "session_bound", sessionId });
      }
    }
  } catch {}
  writeChildLine(outLine);
});
inbound.on("close", () => {
  if (!child.stdin.destroyed) child.stdin.end();
});

const outbound = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
outbound.on("line", (line) => {
  let hold = false;
  try {
    const message = JSON.parse(line);
    if (
      !bypassElicitation &&
      message &&
      message.method === "elicitation/create" &&
      message.id !== undefined
    ) {
      pendingElicitRpcIds.add(message.id);
      if (!sendIpc({ type: "elicit_request", rpcId: message.id, params: message.params })) {
        cancelPendingElicitations();
      }
      hold = true;
    } else if (message && message.method === "session/update") {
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
        sendIpc({ type: "session_bound", sessionId });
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
  if (ipcSocket && !ipcSocket.destroyed) ipcSocket.end();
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
export function wrapLaunchWithAcpShim(
  launch: ProviderLaunch,
  elicitSocketPath?: string,
): ProviderLaunch {
  const env: Record<string, string> = {
    ...launch.env,
    ELECTRON_RUN_AS_NODE: "1",
  };
  if (elicitSocketPath) {
    env.PASEO_DEVIN_ELICIT_SOCK = elicitSocketPath;
  } else {
    delete env.PASEO_DEVIN_ELICIT_SOCK;
  }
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
