import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as readline from "node:readline";

import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { createSubagentTracker } from "./subagents";

type ElicitationSchemaOption = {
  const: string;
  title?: string;
  _meta?: Record<string, unknown>;
};

type ElicitationProperty = {
  type?: string;
  title?: string;
  description?: string;
  enum?: string[];
  oneOf?: ElicitationSchemaOption[];
  items?: {
    enum?: string[];
    anyOf?: ElicitationSchemaOption[];
  };
};

type ElicitationParams = {
  mode?: string;
  sessionId?: string;
  message?: string;
  requestedSchema?: {
    type?: string;
    title?: string;
    description?: string;
    properties?: Record<string, ElicitationProperty>;
    required?: string[];
  };
  _meta?: Record<string, unknown>;
};

type ShimToHostMessage =
  | { type: "session_bound"; sessionId: string }
  | { type: "elicit_request"; rpcId: string | number; params: ElicitationParams }
  | { type: "subagent_spawn_call"; sessionId?: string; toolCallId?: string; rawInput?: unknown }
  | { type: "subagent_update"; sessionId?: string; update: Record<string, unknown> };

type HostToShimMessage = {
  type: "elicit_response";
  rpcId: string | number;
  result: { action: "accept"; content: Record<string, unknown> } | { action: "decline" } | { action: "cancel" };
};

type QuestionEntry = {
  propKey: string;
  header: string;
  kind: "string" | "array" | "boolean" | "number" | "integer";
  multiSelect: boolean;
  required: boolean;
  labelToValue: Map<string, string>;
};

type PaseoQuestion = {
  question: string;
  header: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
  allowOther: boolean;
  allowEmpty: boolean;
};

type PendingElicitation = {
  permissionId: string;
  sessionId: string;
  rpcId: string | number;
  socket: Socket;
  entries: QuestionEntry[];
  settled: boolean;
};

function readOptionDescription(option: ElicitationSchemaOption): string | undefined {
  const desc = option._meta?.["cognition.ai/description"];
  return typeof desc === "string" && desc.trim().length > 0 ? desc : undefined;
}

function extractChoices(
  prop: ElicitationProperty,
): Array<{ label: string; value: string; description?: string }> {
  const structured = prop.oneOf ?? prop.items?.anyOf;
  if (Array.isArray(structured) && structured.length > 0) {
    return structured
      .filter((item) => typeof item?.const === "string")
      .map((item) => ({
        label: typeof item.title === "string" && item.title.length > 0 ? item.title : item.const,
        value: item.const,
        description: readOptionDescription(item),
      }));
  }
  const plainEnum = prop.enum ?? prop.items?.enum;
  if (Array.isArray(plainEnum) && plainEnum.length > 0) {
    return plainEnum.filter((v) => typeof v === "string").map((value) => ({ label: value, value }));
  }
  return [];
}

function uniqueHeader(raw: string, index: number, used: Set<string>): string {
  const base = raw.trim() || `Question ${index + 1}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base} (${suffix})`)) suffix += 1;
  const deduped = `${base} (${suffix})`;
  used.add(deduped);
  return deduped;
}

/**
 * Converts an ACP `elicitation/create` (`mode: "form"`) payload into Paseo's
 * `kind: "question"` permission input and keeps the reverse field mapping.
 */
export function buildPaseoQuestionRequest(params: ElicitationParams): {
  title: string;
  questions: PaseoQuestion[];
  entries: QuestionEntry[];
} | null {
  if (params.mode !== "form") return null;
  const properties = params.requestedSchema?.properties;
  if (!properties || typeof properties !== "object") return null;

  const propEntries = Object.entries(properties);
  if (propEntries.length === 0) return null;

  const requiredSet = new Set(params.requestedSchema?.required ?? []);
  const allowOtherMeta = params._meta?.["cognition.ai/allowOther"];
  const defaultAllowOther = typeof allowOtherMeta === "boolean" ? allowOtherMeta : true;
  const usedHeaders = new Set<string>();
  const questions: PaseoQuestion[] = [];
  const entries: QuestionEntry[] = [];

  for (const [index, [propKey, prop]] of propEntries.entries()) {
    const kind =
      prop.type === "array" ||
      prop.type === "boolean" ||
      prop.type === "number" ||
      prop.type === "integer"
        ? prop.type
        : "string";
    const required = requiredSet.has(propKey);
    const header = uniqueHeader(prop.title ?? propKey, index, usedHeaders);
    const questionText =
      (typeof prop.description === "string" && prop.description.trim().length > 0
        ? prop.description
        : undefined) ??
      (typeof prop.title === "string" && prop.title.trim().length > 0 ? prop.title : undefined) ??
      (propEntries.length === 1 && typeof params.message === "string" ? params.message : propKey);

    const labelToValue = new Map<string, string>();
    let options: Array<{ label: string; description?: string }> = [];
    let multiSelect = false;
    let allowOther = defaultAllowOther;

    if (kind === "boolean") {
      options = [{ label: "Yes" }, { label: "No" }];
      labelToValue.set("Yes", "true");
      labelToValue.set("No", "false");
      allowOther = false;
    } else if (kind === "array") {
      multiSelect = true;
      const choices = extractChoices(prop);
      options = choices.map(({ label, description }) => ({ label, description }));
      for (const choice of choices) labelToValue.set(choice.label, choice.value);
    } else if (kind === "string") {
      const choices = extractChoices(prop);
      options = choices.map(({ label, description }) => ({ label, description }));
      for (const choice of choices) labelToValue.set(choice.label, choice.value);
      if (options.length === 0) allowOther = true;
    } else {
      allowOther = true;
    }

    questions.push({
      question: questionText,
      header,
      options,
      multiSelect,
      allowOther,
      allowEmpty: !required,
    });
    entries.push({
      propKey,
      header,
      kind,
      multiSelect,
      required,
      labelToValue,
    });
  }

  const title =
    (typeof params.message === "string" && params.message.trim().length > 0
      ? params.message
      : undefined) ?? questions[0].question;

  return { title, questions, entries };
}

function splitMultiSelectAnswer(raw: string, labelToValue: Map<string, string>): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  // Paseo's UI joins selected labels (and optional custom text) with ", ".
  // Match known labels greedily from longest to shortest so labels containing commas still parse.
  const labels = [...labelToValue.keys()].sort((a, b) => b.length - a.length);
  const resolved: string[] = [];
  let cursor = 0;

  while (cursor < trimmed.length) {
    const slice = trimmed.slice(cursor);
    const matched = labels.find(
      (label) =>
        slice === label ||
        slice.startsWith(`${label}, `),
    );
    if (matched) {
      resolved.push(labelToValue.get(matched) ?? matched);
      cursor += matched.length;
      if (trimmed.slice(cursor, cursor + 2) === ", ") cursor += 2;
      continue;
    }
    const nextComma = trimmed.indexOf(", ", cursor);
    if (nextComma === -1) {
      resolved.push(trimmed.slice(cursor));
      break;
    }
    const segment = trimmed.slice(cursor, nextComma);
    if (segment) resolved.push(labelToValue.get(segment) ?? segment);
    cursor = nextComma + 2;
  }

  return resolved;
}

/** Converts Paseo's `session.permission` response back into an ACP `CreateElicitationResponse`. */
export function buildElicitationResponse(
  entries: QuestionEntry[],
  response: Extract<ProviderInput, { type: "session.permission" }>["response"],
): HostToShimMessage["result"] {
  if (response.behavior !== "allow") {
    return { action: "cancel" };
  }
  const rawAnswers = response.updatedInput?.answers;
  const answers =
    rawAnswers && typeof rawAnswers === "object" && !Array.isArray(rawAnswers)
      ? (rawAnswers as Record<string, unknown>)
      : {};

  const content: Record<string, unknown> = {};
  for (const entry of entries) {
    const raw = answers[entry.header];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed && !entry.required) continue;

    if (entry.kind === "array") {
      content[entry.propKey] = splitMultiSelectAnswer(raw, entry.labelToValue);
    } else if (entry.kind === "boolean") {
      content[entry.propKey] = trimmed === "Yes" || trimmed.toLowerCase() === "true";
    } else if (entry.kind === "number" || entry.kind === "integer") {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        content[entry.propKey] = entry.kind === "integer" ? Math.trunc(parsed) : parsed;
      }
    } else {
      content[entry.propKey] = entry.labelToValue.get(raw) ?? raw;
    }
  }

  return { action: "accept", content };
}

function writeSocketMessage(socket: Socket, message: HostToShimMessage): void {
  if (socket.destroyed || !socket.writable) return;
  socket.write(JSON.stringify(message) + "\n");
}

function extractNativeSessionId(event: ProviderEvent): string | null {
  if (event.type !== "session.opened") return null;
  const data = event.persistence?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const sessionId = (data as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

/**
 * Hosts a per-connection Unix domain socket that receives `elicitation/create` and
 * subagent `session/update` IPC messages from `server/acp-shim.ts`, exposing questions
 * as Paseo `kind: "question"` prompts and subagents as native Paseo child sessions.
 */
export async function createElicitationBridge(options?: {
  supportsSubsession?: boolean;
}): Promise<{
  socketPath: string;
  wrapConnection: (base: ProviderConnection) => ProviderConnection;
  dispose: () => Promise<void>;
}> {
  const supportsSubsession = options?.supportsSubsession ?? true;
  const socketPath = join(tmpdir(), `paseo-devin-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
  const nativeToBoundary = new Map<string, string>();
  const socketToNative = new Map<Socket, string>();
  const activeSockets = new Set<Socket>();
  const pending = new Map<string, PendingElicitation>();
  const listeners = new Set<(event: ProviderEvent) => void>();

  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const subagents = createSubagentTracker(emit, { supportsSubsession });

  const settlePending = (item: PendingElicitation, result: HostToShimMessage["result"]) => {
    if (item.settled) return;
    item.settled = true;
    pending.delete(item.permissionId);
    writeSocketMessage(item.socket, {
      type: "elicit_response",
      rpcId: item.rpcId,
      result,
    });
    emit({
      type: "session.permission_resolved",
      sessionId: item.sessionId,
      permissionId: item.permissionId,
    });
  };

  const cancelSessionPending = (sessionId: string) => {
    for (const item of [...pending.values()]) {
      if (item.sessionId === sessionId) {
        settlePending(item, { action: "cancel" });
      }
    }
  };

  const handleShimMessage = (socket: Socket, msg: ShimToHostMessage) => {
    if (msg.type === "session_bound") {
      if (typeof msg.sessionId === "string" && msg.sessionId.length > 0) {
        socketToNative.set(socket, msg.sessionId);
      }
      return;
    }
    if (msg.type === "subagent_spawn_call") {
      const nativeSessionId =
        (typeof msg.sessionId === "string" && msg.sessionId.length > 0
          ? msg.sessionId
          : undefined) ?? socketToNative.get(socket);
      subagents.onSpawnCall(nativeSessionId, msg);
      return;
    }
    if (msg.type === "subagent_update") {
      const nativeSessionId =
        (typeof msg.sessionId === "string" && msg.sessionId.length > 0
          ? msg.sessionId
          : undefined) ?? socketToNative.get(socket);
      if (msg.update && typeof msg.update === "object" && !Array.isArray(msg.update)) {
        subagents.onSubagentUpdate(nativeSessionId, msg.update);
      }
      return;
    }
    if (msg.type !== "elicit_request") return;

    const nativeSessionId =
      (typeof msg.params?.sessionId === "string" && msg.params.sessionId.length > 0
        ? msg.params.sessionId
        : undefined) ?? socketToNative.get(socket);
    const boundarySessionId = nativeSessionId ? nativeToBoundary.get(nativeSessionId) : undefined;
    if (!boundarySessionId) {
      writeSocketMessage(socket, {
        type: "elicit_response",
        rpcId: msg.rpcId,
        result: { action: "cancel" },
      });
      return;
    }

    const parsed = buildPaseoQuestionRequest(msg.params);
    if (!parsed) {
      writeSocketMessage(socket, {
        type: "elicit_response",
        rpcId: msg.rpcId,
        result: { action: "decline" },
      });
      return;
    }

    const permissionId = `elicit:${randomUUID()}`;
    pending.set(permissionId, {
      permissionId,
      sessionId: boundarySessionId,
      rpcId: msg.rpcId,
      socket,
      entries: parsed.entries,
      settled: false,
    });

    emit({
      type: "session.permission",
      sessionId: boundarySessionId,
      request: {
        id: permissionId,
        name: "ask_user_question",
        kind: "question",
        title: parsed.title,
        input: { questions: parsed.questions },
      },
    });
  };

  const server = createServer((socket) => {
    activeSockets.add(socket);
    const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
    rl.on("line", (line) => {
      try {
        const parsed = JSON.parse(line) as ShimToHostMessage;
        handleShimMessage(socket, parsed);
      } catch {
        // Ignore malformed shim IPC frames.
      }
    });
    const cleanupSocket = () => {
      rl.close();
      activeSockets.delete(socket);
      socketToNative.delete(socket);
      for (const item of [...pending.values()]) {
        if (item.socket === socket) {
          settlePending(item, { action: "cancel" });
        }
      }
    };
    socket.on("close", cleanupSocket);
    socket.on("error", cleanupSocket);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const dispose = async () => {
    subagents.dispose();
    for (const item of [...pending.values()]) {
      settlePending(item, { action: "cancel" });
    }
    for (const socket of [...activeSockets]) {
      socket.destroy();
    }
    activeSockets.clear();
    nativeToBoundary.clear();
    socketToNative.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    try {
      rmSync(socketPath, { force: true });
    } catch {
      // Ignore cleanup errors for already-removed socket files.
    }
  };

  const wrapConnection = (base: ProviderConnection): ProviderConnection => {
    const unsubscribeBase = base.onEvent((event) => {
      if (event.type === "session.opened") {
        const nativeId = extractNativeSessionId(event);
        if (nativeId) nativeToBoundary.set(nativeId, event.sessionId);
      } else if (
        event.type === "session.closed" ||
        event.type === "session.runtime_failed" ||
        (event.type === "session.turn" && event.state !== "started")
      ) {
        cancelSessionPending(event.sessionId);
        if (event.type === "session.closed") {
          for (const [nativeId, boundaryId] of nativeToBoundary) {
            if (boundaryId === event.sessionId) nativeToBoundary.delete(nativeId);
          }
        }
      }
      emit(subagents.onBaseEvent(event));
      if (event.type === "session.opened") {
        subagents.flushPending(event.sessionId);
      }
    });

    const capabilities =
      supportsSubsession && !base.capabilities.includes("session.subsession")
        ? [...base.capabilities, "session.subsession"]
        : base.capabilities;

    return {
      version: base.version,
      capabilities,
      onEvent(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async send(input) {
        if (input.type === "session.permission") {
          const item = pending.get(input.permissionId);
          if (item) {
            settlePending(item, buildElicitationResponse(item.entries, input.response));
            return;
          }
        } else if (input.type === "session.interrupt") {
          cancelSessionPending(input.sessionId);
        } else if (input.type === "session.open") {
          subagents.onSessionOpenInput(input);
          try {
            await base.send(input);
          } catch (error) {
            subagents.onSessionOpenFailed(input.sessionId);
            throw error;
          }
          return;
        } else if (input.type === "session.close") {
          cancelSessionPending(input.sessionId);
          try {
            await base.send(input);
          } finally {
            subagents.onSessionCloseInput(input.sessionId);
          }
          return;
        }
        await base.send(input);
      },
      async close() {
        unsubscribeBase();
        await dispose();
        await base.close();
      },
    };
  };

  return { socketPath, wrapConnection, dispose };
}
