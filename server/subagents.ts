import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

type SubagentToolCallItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type SubagentToolStatus = "pending" | "in_progress" | "completed" | "failed";
type TurnOutcome = "completed" | "failed" | "canceled";

type PendingSpawn = {
  toolCallId: string;
  title?: string;
  task?: string;
  parentAgentId?: string;
};

type ChildToolCallSnapshot = {
  id: string;
  name?: string;
  title: string;
  kind?: string;
  status: SubagentToolStatus;
  input: JsonValue;
  output: JsonValue;
  locations: readonly string[];
  content?: JsonValue;
};

type ActiveTextBlock = {
  kind: "reasoning" | "assistant_message";
  id: string;
  text: string;
  messageId?: string;
};

type ChildState = {
  agentId: string;
  sessionId: string;
  parentSessionId: string;
  spawningToolCallId?: string;
  isBackground: boolean;
  title: string;
  description?: string;
  turnSeq: number;
  activeTurnId: string | null;
  turnHasAssistantMessage: boolean;
  itemSeq: number;
  activeTextBlock: ActiveTextBlock | null;
  lastUserPrompt: string | null;
  toolCalls: Map<string, ChildToolCallSnapshot>;
  openToolCallIds: Set<string>;
};

type CachedSubagentItem = {
  ownerSessionId: string;
  item: SubagentToolCallItem;
};

type ParentState = {
  boundarySessionId: string;
  nativeSessionId: string | null;
  cwd: string;
  history: "replay" | "skip";
  opened: boolean;
  bufferedEvents: ProviderEvent[];
  pendingSpawns: PendingSpawn[];
  spawnToChildSessionId: Map<string, string>;
  cachedSubagentItems: Map<string, CachedSubagentItem>;
  children: Map<string, ChildState>;
};

export type SpawnCallMessage = {
  sessionId?: string;
  toolCallId?: string;
  rawInput?: unknown;
};

export interface SubagentTracker {
  onSessionOpenInput: (input: Extract<ProviderInput, { type: "session.open" }>) => void;
  onSessionOpenFailed: (boundarySessionId: string) => void;
  onSessionCloseInput: (boundarySessionId: string) => void;
  onBaseEvent: (event: ProviderEvent) => ProviderEvent;
  flushPending: (boundarySessionId: string) => void;
  onSpawnCall: (nativeSessionId: string | undefined, msg: SpawnCallMessage) => void;
  onSubagentUpdate: (nativeSessionId: string | undefined, update: Record<string, unknown>) => void;
  dispose: () => void;
}

/**
 * Shapes Devin CLI's `run_subagent` and `read_subagent` tool calls into readable
 * `sub_agent` and `plain_text` timeline cards on the parent session.
 */
export const subagentToolCalls: AcpTransformer = {
  toolCall(toolCall) {
    const detail = buildDevinSubagentDetail({
      title: toolCall.title,
      input: toolCall.input,
      content: toolCall.content,
    });
    return detail ? { ...toolCall, detail } : toolCall;
  },
};

function buildDevinSubagentDetail(args: {
  title: string;
  input: unknown;
  content: unknown;
}): ProviderToolCallDetail | null {
  const input = asRecord(args.input);
  if (!input) return null;

  if (typeof input.task === "string" && typeof input.profile === "string") {
    const trimmedTitle = typeof input.title === "string" ? input.title.trim() : "";
    return {
      type: "sub_agent",
      subAgentType: formatSubagentType(input.profile),
      description: trimmedTitle.length > 0 ? trimmedTitle : input.task,
      log: contentText(args.content) ?? input.task,
    };
  }

  if (typeof input.agent_id === "string") {
    return {
      type: "plain_text",
      icon: "bot",
      label: args.title,
      text: contentText(args.content),
    };
  }

  return null;
}

/**
 * Tracks Devin ACP subagent lifecycle events forwarded over bridge IPC and maps them
 * into native Paseo child sessions (`restoration: "parent"`), timeline items, turns,
 * and `childSessionId` links on the parent's `run_subagent` tool cards.
 */
export function createSubagentTracker(
  emit: (event: ProviderEvent) => void,
  options?: { supportsSubsession?: boolean },
): SubagentTracker {
  const supportsSubsession = options?.supportsSubsession ?? true;
  const parents = new Map<string, ParentState>();
  const nativeToBoundary = new Map<string, string>();

  const resolveParent = (nativeSessionId: string | undefined): ParentState | null => {
    if (!nativeSessionId) return null;
    const boundaryId = nativeToBoundary.get(nativeSessionId);
    return boundaryId ? (parents.get(boundaryId) ?? null) : null;
  };

  const emitForParent = (parent: ParentState, event: ProviderEvent) => {
    if (!parent.opened) {
      parent.bufferedEvents.push(event);
      return;
    }
    emit(event);
  };

  const emitChildToolCall = (
    parent: ParentState,
    child: ChildState,
    item: SubagentToolCallItem,
    timestamp?: string,
  ) => {
    emitForParent(parent, {
      type: "timeline.item",
      sessionId: child.sessionId,
      item,
      ...(timestamp ? { timestamp } : {}),
    });
  };

  const terminalizeChildTools = (
    parent: ParentState,
    child: ChildState,
    outcome: TurnOutcome,
    timestamp?: string,
  ) => {
    if (child.openToolCallIds.size === 0) return;
    const nextStatus: SubagentToolStatus = outcome === "failed" ? "failed" : "completed";
    for (const callId of [...child.openToolCallIds]) {
      child.openToolCallIds.delete(callId);
      const snapshot = child.toolCalls.get(callId);
      if (!snapshot) continue;
      const updated: ChildToolCallSnapshot = {
        ...snapshot,
        status: nextStatus,
      };
      child.toolCalls.set(callId, updated);
      const detail = buildChildToolDetail(updated);
      const base = {
        type: "tool_call" as const,
        id: updated.id,
        callId: updated.id,
        name: updated.name ?? updated.title,
        detail,
      };
      const item: SubagentToolCallItem =
        outcome === "failed"
          ? {
              ...base,
              status: "failed",
              error: updated.output !== null ? updated.output : { message: "Subagent failed" },
            }
          : {
              ...base,
              status: outcome,
              error: null,
            };
      emitForParent(parent, {
        type: "timeline.item",
        sessionId: child.sessionId,
        item,
        ...(timestamp ? { timestamp } : {}),
      });
    }
  };

  const finishChildTurn = (
    parent: ParentState,
    child: ChildState,
    outcome: TurnOutcome,
    turnOptions?: { summary?: string; timestamp?: string },
  ) => {
    terminalizeChildTools(parent, child, outcome, turnOptions?.timestamp);
    child.activeTextBlock = null;
    const summary = turnOptions?.summary?.trim();
    if (!child.turnHasAssistantMessage && summary) {
      child.turnHasAssistantMessage = true;
      emitForParent(parent, {
        type: "timeline.item",
        sessionId: child.sessionId,
        item: {
          type: "assistant_message",
          id: `${child.sessionId}:assistant_message:${++child.itemSeq}`,
          text: turnOptions!.summary!,
        },
        ...(turnOptions?.timestamp ? { timestamp: turnOptions.timestamp } : {}),
      });
    }
    const turnId = child.activeTurnId ?? `${child.sessionId}:turn:${++child.turnSeq}`;
    child.activeTurnId = null;
    emitForParent(parent, {
      type: "session.turn",
      sessionId: child.sessionId,
      turnId,
      state: outcome,
    });
  };

  const closeParentChildren = (
    parent: ParentState,
    turnOutcome: TurnOutcome,
    error?: { message: string; code?: string; diagnostic?: string },
  ) => {
    if (parent.opened) {
      const orderedChildren = [...parent.children.values()].reverse();
      for (const child of orderedChildren) {
        if (child.activeTurnId !== null) {
          finishChildTurn(parent, child, turnOutcome);
        }
        emitForParent(parent, {
          type: "session.closed",
          sessionId: child.sessionId,
          ...(error ? { error } : {}),
        });
      }
    }
    parent.bufferedEvents.length = 0;
    parent.children.clear();
    parent.pendingSpawns.length = 0;
    parent.spawnToChildSessionId.clear();
    parent.cachedSubagentItems.clear();
    if (parent.nativeSessionId && nativeToBoundary.get(parent.nativeSessionId) === parent.boundarySessionId) {
      nativeToBoundary.delete(parent.nativeSessionId);
    }
    parents.delete(parent.boundarySessionId);
  };

  const matchPendingSpawn = (
    parent: ParentState,
    opts: { title?: string; task?: string; parentAgentId?: string },
  ): PendingSpawn | undefined => {
    const candidates = parent.pendingSpawns
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.parentAgentId === opts.parentAgentId);
    if (candidates.length === 0) return undefined;

    let match =
      opts.task && opts.title
        ? candidates.find(({ entry }) => entry.task === opts.task && entry.title === opts.title)
        : undefined;
    if (!match && opts.task) {
      match = candidates.find(({ entry }) => entry.task === opts.task);
    }
    if (!match && opts.title) {
      match = candidates.find(({ entry }) => entry.title === opts.title);
    }
    if (!match) {
      match = candidates[0];
    }
    parent.pendingSpawns.splice(match.index, 1);
    return match.entry;
  };

  const bindSpawnToChild = (
    parent: ParentState,
    spawningToolCallId: string,
    childSessionId: string,
  ) => {
    parent.spawnToChildSessionId.set(spawningToolCallId, childSessionId);
    const cached = parent.cachedSubagentItems.get(spawningToolCallId);
    if (!cached || cached.item.detail.type !== "sub_agent") return;
    if (cached.item.detail.childSessionId === childSessionId) return;
    const updatedItem: SubagentToolCallItem = {
      ...cached.item,
      detail: {
        ...cached.item.detail,
        childSessionId,
      },
    };
    parent.cachedSubagentItems.set(spawningToolCallId, {
      ownerSessionId: cached.ownerSessionId,
      item: updatedItem,
    });
    emitForParent(parent, {
      type: "timeline.item",
      sessionId: cached.ownerSessionId,
      item: updatedItem,
    });
  };

  const ensureChild = (
    parent: ParentState,
    agentId: string,
    opts?: {
      title?: string;
      description?: string;
      isBackground?: boolean;
      parentAgentId?: string;
      spawningToolCallId?: string;
    },
  ): ChildState => {
    const existing = parent.children.get(agentId);
    if (existing) {
      if (opts?.spawningToolCallId && !existing.spawningToolCallId) {
        existing.spawningToolCallId = opts.spawningToolCallId;
        bindSpawnToChild(parent, opts.spawningToolCallId, existing.sessionId);
      }
      return existing;
    }

    const parentAgentId =
      opts?.parentAgentId && opts.parentAgentId !== agentId ? opts.parentAgentId : undefined;
    const parentSessionId = parentAgentId
      ? ensureChild(parent, parentAgentId).sessionId
      : parent.boundarySessionId;

    const childSessionId = `${parent.boundarySessionId}:${agentId}`;
    const child: ChildState = {
      agentId,
      sessionId: childSessionId,
      parentSessionId,
      spawningToolCallId: opts?.spawningToolCallId,
      isBackground: opts?.isBackground ?? false,
      title: opts?.title ?? agentId,
      description: opts?.description,
      turnSeq: 0,
      activeTurnId: null,
      turnHasAssistantMessage: false,
      itemSeq: 0,
      activeTextBlock: null,
      lastUserPrompt: null,
      toolCalls: new Map(),
      openToolCallIds: new Set(),
    };
    parent.children.set(agentId, child);

    if (child.spawningToolCallId) {
      bindSpawnToChild(parent, child.spawningToolCallId, child.sessionId);
    }

    emitForParent(parent, {
      type: "session.opened",
      sessionId: child.sessionId,
      parentSessionId: child.parentSessionId,
      ...(child.spawningToolCallId ? { toolCallId: child.spawningToolCallId } : {}),
      capabilities: supportsSubsession ? ["session.subsession"] : [],
      restoration: "parent",
      title: child.title,
      ...(child.description ? { description: child.description } : {}),
      cwd: parent.cwd,
    });

    return child;
  };

  const startChildTurn = (parent: ParentState, child: ChildState) => {
    if (child.activeTurnId !== null) return;
    child.turnSeq += 1;
    child.activeTurnId = `${child.sessionId}:turn:${child.turnSeq}`;
    child.turnHasAssistantMessage = false;
    child.activeTextBlock = null;
    emitForParent(parent, {
      type: "session.turn",
      sessionId: child.sessionId,
      turnId: child.activeTurnId,
      state: "started",
    });
  };

  const buildChildToolDetail = (snapshot: ChildToolCallSnapshot): ProviderToolCallDetail => {
    const custom = buildDevinSubagentDetail({
      title: snapshot.title,
      input: snapshot.input,
      content: snapshot.content,
    });
    if (custom) {
      return custom;
    }
    const call: AcpToolCallSnapshot = {
      id: snapshot.id,
      name: snapshot.name,
      title: snapshot.title,
      kind: snapshot.kind,
      status: snapshot.status,
      input: snapshot.input,
      output: snapshot.output,
      locations: snapshot.locations,
      content: snapshot.content,
    };
    return mapChildToolCallDetail(call);
  };

  const attachChildLinkIfSubagent = (
    parent: ParentState,
    ownerSessionId: string,
    item: SubagentToolCallItem,
  ): SubagentToolCallItem => {
    if (item.detail.type !== "sub_agent") return item;
    const childSessionId = parent.spawnToChildSessionId.get(item.callId);
    if (childSessionId) {
      const updated =
        item.detail.childSessionId === childSessionId
          ? item
          : {
              ...item,
              detail: {
                ...item.detail,
                childSessionId,
              },
            };
      parent.cachedSubagentItems.set(item.callId, { ownerSessionId, item: updated });
      return updated;
    }
    parent.cachedSubagentItems.set(item.callId, { ownerSessionId, item });
    return item;
  };

  const recordSpawnCall = (
    parent: ParentState,
    toolCallId: unknown,
    rawInput: unknown,
    parentAgentId?: string,
  ) => {
    if (typeof toolCallId !== "string" || toolCallId.length === 0) return;
    const input = asRecord(rawInput);
    const title = readNonEmptyString(input?.title);
    const task = readNonEmptyString(input?.task);
    parent.pendingSpawns.push({
      toolCallId,
      ...(title ? { title } : {}),
      ...(task ? { task } : {}),
      ...(parentAgentId ? { parentAgentId } : {}),
    });
  };

  const handleChildContextUpdate = (
    parent: ParentState,
    child: ChildState,
    update: Record<string, unknown>,
    meta: Record<string, unknown>,
    timestamp?: string,
  ) => {
    const kind = readNonEmptyString(update.sessionUpdate);
    if (!kind) return;

    if (kind === "agent_thought_chunk" || kind === "agent_message_chunk") {
      const text = extractTextChunk(update.content);
      if (!text) return;
      const itemKind = kind === "agent_thought_chunk" ? "reasoning" : "assistant_message";
      const messageId = readNonEmptyString(update.messageId);
      if (
        !child.activeTextBlock ||
        child.activeTextBlock.kind !== itemKind ||
        (messageId !== undefined && child.activeTextBlock.messageId !== messageId)
      ) {
        child.activeTextBlock = {
          kind: itemKind,
          id: `${child.sessionId}:${itemKind}:${++child.itemSeq}`,
          text: "",
          ...(messageId ? { messageId } : {}),
        };
      }
      child.activeTextBlock.text += text;
      if (itemKind === "assistant_message") {
        child.turnHasAssistantMessage = true;
      }
      const item: ProviderTimelineItem =
        itemKind === "assistant_message"
          ? {
              type: "assistant_message",
              id: child.activeTextBlock.id,
              text: child.activeTextBlock.text,
              ...(child.activeTextBlock.messageId
                ? { messageId: child.activeTextBlock.messageId }
                : {}),
            }
          : {
              type: "reasoning",
              id: child.activeTextBlock.id,
              text: child.activeTextBlock.text,
            };
      emitForParent(parent, {
        type: "timeline.item",
        sessionId: child.sessionId,
        item,
        ...(timestamp ? { timestamp } : {}),
      });
      return;
    }

    if (kind === "user_message_chunk") {
      const text = extractTextChunk(update.content);
      if (!text || text === child.lastUserPrompt) return;
      child.activeTextBlock = null;
      child.lastUserPrompt = text;
      emitForParent(parent, {
        type: "timeline.item",
        sessionId: child.sessionId,
        item: {
          type: "user_message",
          id: `${child.sessionId}:user:${++child.itemSeq}`,
          text,
          ...(readNonEmptyString(update.messageId)
            ? { messageId: readNonEmptyString(update.messageId) }
            : {}),
        },
        ...(timestamp ? { timestamp } : {}),
      });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      child.activeTextBlock = null;
      const toolCallId = readNonEmptyString(update.toolCallId);
      if (!toolCallId) return;
      const inferenceToolName = readNonEmptyString(meta["cognition.ai/inferenceToolName"]);
      if (kind === "tool_call" && inferenceToolName === "run_subagent") {
        recordSpawnCall(parent, toolCallId, update.rawInput, child.agentId);
      }

      const prev = child.toolCalls.get(toolCallId);
      const rawName = readNonEmptyString(update.name) ?? inferenceToolName;
      const nextName = rawName ?? prev?.name;
      const nextTitle =
        readNonEmptyString(update.title) ?? prev?.title ?? nextName ?? "Tool call";
      const nextKind = readNonEmptyString(update.kind) ?? prev?.kind;
      const rawStatus = readNonEmptyString(update.status);
      const nextStatus: SubagentToolStatus =
        rawStatus === "pending" ||
        rawStatus === "in_progress" ||
        rawStatus === "completed" ||
        rawStatus === "failed"
          ? rawStatus
          : (prev?.status ?? "pending");
      const nextInput =
        update.rawInput !== undefined ? toJsonValue(update.rawInput) : (prev?.input ?? null);
      const nextOutput =
        update.rawOutput !== undefined ? toJsonValue(update.rawOutput) : (prev?.output ?? null);
      const nextLocations = extractLocations(update.locations) ?? prev?.locations ?? [];
      const nextContent =
        update.content !== undefined ? toJsonValue(update.content) : prev?.content;

      const snapshot: ChildToolCallSnapshot = {
        id: toolCallId,
        name: nextName,
        title: nextTitle,
        kind: nextKind,
        status: nextStatus,
        input: nextInput,
        output: nextOutput,
        locations: nextLocations,
        content: nextContent,
      };
      child.toolCalls.set(toolCallId, snapshot);
      if (nextStatus === "pending" || nextStatus === "in_progress") {
        child.openToolCallIds.add(toolCallId);
      } else {
        child.openToolCallIds.delete(toolCallId);
      }

      const detail = attachChildLinkIfSubagentInDetail(
        parent,
        toolCallId,
        buildChildToolDetail(snapshot),
      );
      const item = buildToolCallItem(snapshot, detail);
      if (item.detail.type === "sub_agent" && !item.detail.childSessionId) {
        parent.cachedSubagentItems.set(toolCallId, { ownerSessionId: child.sessionId, item });
      }
      emitChildToolCall(parent, child, item, timestamp);
      return;
    }

    if (kind === "plan" && Array.isArray(update.entries)) {
      child.activeTextBlock = null;
      const items = update.entries.flatMap((entry, index) => {
        const record = asRecord(entry);
        const text = record ? readNonEmptyString(record.content) : undefined;
        if (!text) return [];
        const rawStatus = record ? readNonEmptyString(record.status) : undefined;
        const status: "pending" | "in_progress" | "completed" =
          rawStatus === "pending" || rawStatus === "in_progress" || rawStatus === "completed"
            ? rawStatus
            : "pending";
        return [
          {
            id: String(index),
            text,
            completed: status === "completed",
            status,
          },
        ];
      });
      emitForParent(parent, {
        type: "timeline.item",
        sessionId: child.sessionId,
        item: {
          type: "todo",
          id: `${child.sessionId}:plan`,
          items,
        },
        ...(timestamp ? { timestamp } : {}),
      });
    }
  };

  const attachChildLinkIfSubagentInDetail = (
    parent: ParentState,
    toolCallId: string,
    detail: ProviderToolCallDetail,
  ): ProviderToolCallDetail => {
    if (detail.type !== "sub_agent") return detail;
    const childSessionId = parent.spawnToChildSessionId.get(toolCallId);
    return childSessionId ? { ...detail, childSessionId } : detail;
  };

  return {
    onSessionOpenInput(input) {
      const nativeId = extractNativeSessionIdFromPersistence(input.persistence);
      const state: ParentState = {
        boundarySessionId: input.sessionId,
        nativeSessionId: nativeId,
        cwd: input.config.cwd,
        history: input.history,
        opened: false,
        bufferedEvents: [],
        pendingSpawns: [],
        spawnToChildSessionId: new Map(),
        cachedSubagentItems: new Map(),
        children: new Map(),
      };
      parents.set(input.sessionId, state);
      if (nativeId) {
        nativeToBoundary.set(nativeId, input.sessionId);
      }
    },

    onSessionOpenFailed(boundarySessionId) {
      const parent = parents.get(boundarySessionId);
      if (!parent) return;
      closeParentChildren(parent, "canceled");
    },

    onSessionCloseInput(boundarySessionId) {
      const parent = parents.get(boundarySessionId);
      if (!parent) return;
      closeParentChildren(parent, "canceled");
    },

    onBaseEvent(event) {
      if (event.type === "session.opened") {
        const nativeId = extractNativeSessionIdFromPersistence(event.persistence);
        const existing = parents.get(event.sessionId);
        if (existing) {
          existing.opened = true;
          existing.cwd = event.cwd;
          if (nativeId) {
            if (existing.nativeSessionId && existing.nativeSessionId !== nativeId) {
              nativeToBoundary.delete(existing.nativeSessionId);
            }
            existing.nativeSessionId = nativeId;
            nativeToBoundary.set(nativeId, event.sessionId);
          }
        } else {
          const state: ParentState = {
            boundarySessionId: event.sessionId,
            nativeSessionId: nativeId,
            cwd: event.cwd,
            history: "skip",
            opened: true,
            bufferedEvents: [],
            pendingSpawns: [],
            spawnToChildSessionId: new Map(),
            cachedSubagentItems: new Map(),
            children: new Map(),
          };
          parents.set(event.sessionId, state);
          if (nativeId) {
            nativeToBoundary.set(nativeId, event.sessionId);
          }
        }
        if (supportsSubsession && !event.capabilities.includes("session.subsession")) {
          return {
            ...event,
            capabilities: [...event.capabilities, "session.subsession"],
          };
        }
        return event;
      }

      if (event.type === "timeline.item") {
        const parent = parents.get(event.sessionId);
        if (
          parent &&
          event.item.type === "tool_call" &&
          event.item.detail.type === "sub_agent"
        ) {
          const linked = attachChildLinkIfSubagent(parent, event.sessionId, event.item);
          if (linked !== event.item) {
            return { ...event, item: linked };
          }
        }
        return event;
      }

      if (event.type === "session.turn" && event.state !== "started") {
        const parent = parents.get(event.sessionId);
        if (parent) {
          for (const child of parent.children.values()) {
            if (child.activeTurnId === null) continue;
            if (event.state === "canceled" || event.state === "failed") {
              finishChildTurn(parent, child, event.state);
            } else if (event.state === "completed" && !child.isBackground) {
              finishChildTurn(parent, child, "completed");
            }
          }
        }
        return event;
      }

      if (event.type === "session.closed" || event.type === "session.runtime_failed") {
        const parent = parents.get(event.sessionId);
        if (parent) {
          closeParentChildren(
            parent,
            event.type === "session.runtime_failed" ? "failed" : "canceled",
            event.type === "session.runtime_failed" ? event.error : undefined,
          );
        }
        return event;
      }

      return event;
    },

    flushPending(boundarySessionId) {
      const parent = parents.get(boundarySessionId);
      if (!parent || !parent.opened || parent.bufferedEvents.length === 0) return;
      const queued = parent.bufferedEvents.splice(0, parent.bufferedEvents.length);
      for (const event of queued) {
        emit(event);
      }
    },

    onSpawnCall(nativeSessionId, msg) {
      if (!supportsSubsession) return;
      const parent = resolveParent(nativeSessionId);
      if (!parent || (parent.history === "skip" && !parent.opened)) return;
      recordSpawnCall(parent, msg.toolCallId, msg.rawInput, undefined);
    },

    onSubagentUpdate(nativeSessionId, update) {
      if (!supportsSubsession) return;
      const parent = resolveParent(nativeSessionId);
      if (!parent || (parent.history === "skip" && !parent.opened)) return;

      const meta = asRecord(update._meta);
      if (!meta) return;

      const timestamp = normalizeTimestamp(meta["cognition.ai/timestamp"]);
      const started = asRecord(meta["cognition.ai/subagent_started"]);
      const completed = asRecord(meta["cognition.ai/subagent_completed"]);
      const subCtx = asRecord(meta["cognition.ai/subagent_context"]);
      const rawParentAgentId = readNonEmptyString(subCtx?.parentAgentId);
      const parentAgentId = rawParentAgentId === "root" ? undefined : rawParentAgentId;

      if (update.sessionUpdate === "usage_update") {
        return;
      }

      if (started) {
        const agentId =
          readNonEmptyString(started.agentId) ?? readNonEmptyString(update.toolCallId);
        if (!agentId) return;

        const nestedParentAgentId =
          parentAgentId && parentAgentId !== agentId ? parentAgentId : undefined;
        const title = readNonEmptyString(started.title) ?? agentId;
        const task = readNonEmptyString(started.task);
        const profile = readNonEmptyString(started.profile);
        const model = readNonEmptyString(started.model);
        const description = [profile, model].filter(Boolean).join(" · ") || undefined;
        const isBackground = typeof started.isBackground === "boolean" ? started.isBackground : false;

        const matchedSpawn = matchPendingSpawn(parent, {
          title,
          task,
          parentAgentId: nestedParentAgentId,
        });

        const child = ensureChild(parent, agentId, {
          title,
          description,
          isBackground,
          parentAgentId: nestedParentAgentId,
          spawningToolCallId: matchedSpawn?.toolCallId,
        });
        child.isBackground = isBackground;

        startChildTurn(parent, child);
        if (task && task !== child.lastUserPrompt) {
          child.lastUserPrompt = task;
          emitForParent(parent, {
            type: "timeline.item",
            sessionId: child.sessionId,
            item: {
              type: "user_message",
              id: `${child.sessionId}:task:${++child.itemSeq}`,
              text: task,
            },
            ...(timestamp ? { timestamp } : {}),
          });
        }
        return;
      }

      if (completed) {
        const agentId =
          readNonEmptyString(completed.agentId) ?? readNonEmptyString(update.toolCallId);
        if (!agentId) return;

        const success = completed.success !== false;
        const child = ensureChild(parent, agentId, {
          title: success ? "Subagent" : "Subagent failed",
          parentAgentId,
        });
        const outcome: TurnOutcome = success ? "completed" : "failed";
        const summary = typeof completed.summary === "string" ? completed.summary : undefined;
        finishChildTurn(parent, child, outcome, { summary, timestamp });
        return;
      }

      if (meta["cognition.ai/subagent_paused"] !== undefined) {
        return;
      }

      if (parentAgentId) {
        const child = ensureChild(parent, parentAgentId);
        startChildTurn(parent, child);
        handleChildContextUpdate(parent, child, update, meta, timestamp);
      }
    },

    dispose() {
      parents.clear();
      nativeToBoundary.clear();
    },
  };
}

function buildToolCallItem(
  snapshot: ChildToolCallSnapshot,
  detail: ProviderToolCallDetail,
): SubagentToolCallItem {
  const status =
    snapshot.status === "pending" || snapshot.status === "in_progress"
      ? "running"
      : snapshot.status;
  const base = {
    type: "tool_call" as const,
    id: snapshot.id,
    callId: snapshot.id,
    name: snapshot.name ?? snapshot.title,
    detail,
  };
  if (status === "failed") {
    return {
      ...base,
      status: "failed",
      error: snapshot.output !== null ? snapshot.output : { message: "Tool failed" },
    };
  }
  return {
    ...base,
    status,
    error: null,
  };
}

function mapChildToolCallDetail(call: AcpToolCallSnapshot): ProviderToolCallDetail {
  const input = asRecord(call.input) ?? {};
  const output = asRecord(call.output) ?? {};
  const text = contentText(call.content);

  switch (call.kind) {
    case "read":
      return {
        type: "read",
        filePath:
          call.locations[0] ??
          readNonEmptyString(input.file_path, input.path, input.filePath, input.file) ??
          call.title,
        content: text ?? readNonEmptyString(output.content, output.text),
        offset: readFiniteNumber(input.offset, input.line),
        limit: readFiniteNumber(input.limit),
      };
    case "edit":
    case "delete": {
      const diff = contentDiff(call.content);
      const filePath =
        diff?.path ??
        readNonEmptyString(input.file_path, input.filePath, input.path, input.file) ??
        call.locations[0] ??
        "";
      if (call.kind === "delete") {
        return {
          type: "edit",
          filePath,
          oldString: diff?.oldText ?? readString(input.old_string, input.oldString, input.oldText),
          newString: "",
          unifiedDiff: text,
        };
      }
      return {
        type: "edit",
        filePath,
        oldString: diff?.oldText ?? readString(input.old_string, input.oldString, input.oldText),
        newString: diff?.newText ?? readString(input.new_string, input.newString, input.newText),
        unifiedDiff: readNonEmptyString(input.unifiedDiff) ?? text,
      };
    }
    case "write": {
      const diff = contentDiff(call.content);
      return {
        type: "write",
        filePath:
          diff?.path ??
          readNonEmptyString(input.file_path, input.filePath, input.path, input.file) ??
          call.locations[0] ??
          call.title,
        content: text ?? readString(input.content, input.contents, input.text) ?? diff?.newText,
      };
    }
    case "search": {
      const filePaths = collectSearchFilePaths(call.locations, call.content);
      return {
        type: "search",
        query: readNonEmptyString(input.query, input.pattern) ?? call.title,
        toolName: "search",
        content: text ?? readNonEmptyString(output.content, output.text),
        ...(filePaths.length > 0 ? { filePaths } : {}),
      };
    }
    case "execute":
      return {
        type: "shell",
        command: shellCommand(input) ?? call.title,
        cwd: readNonEmptyString(input.cwd, input.working_directory),
        output: text ?? readNonEmptyString(output.output, output.text),
        exitCode: readFiniteNumber(output.exitCode, output.exit_code),
      };
    case "fetch":
      return {
        type: "fetch",
        url: readNonEmptyString(input.url) ?? call.title,
        prompt: readNonEmptyString(input.prompt),
        result: text ?? readNonEmptyString(output.result, output.text, output.content),
        code: readFiniteNumber(output.status, output.code),
      };
    case "think":
      return { type: "plain_text", label: call.title, icon: "brain", text };
    case "switch_mode":
      return { type: "plain_text", label: call.title, icon: "sparkles", text };
    default:
      break;
  }

  if (call.name?.toLowerCase().includes("edit")) {
    const diff = contentDiff(call.content);
    return {
      type: "edit",
      filePath:
        diff?.path ??
        readNonEmptyString(input.file_path, input.filePath, input.path, input.file) ??
        call.locations[0] ??
        "",
      oldString: diff?.oldText ?? readString(input.old_string, input.oldString, input.oldText),
      newString: diff?.newText ?? readString(input.new_string, input.newString, input.newText),
      unifiedDiff: readNonEmptyString(input.unifiedDiff) ?? text,
    };
  }

  if (text !== undefined && call.input === null && call.output === null) {
    return { type: "plain_text", label: call.title, icon: "wrench", text };
  }

  return { type: "unknown", input: call.input, output: call.output };
}

function collectSearchFilePaths(locations: readonly string[], content: unknown): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const push = (path: string | undefined) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    result.push(path);
  };
  for (const loc of locations) push(loc);
  if (Array.isArray(content)) {
    for (const block of content) {
      const inner = asRecord(asRecord(block)?.content);
      if (inner?.type !== "resource_link") continue;
      const uri = readNonEmptyString(inner.uri);
      if (uri) {
        push(uri.startsWith("file://") ? decodeFileUri(uri) : uri);
      } else {
        push(readNonEmptyString(inner.name));
      }
    }
  }
  return result;
}

function decodeFileUri(uri: string): string {
  try {
    return decodeURIComponent(uri.slice("file://".length));
  } catch {
    return uri.slice("file://".length);
  }
}

function extractTextChunk(content: unknown): string {
  const record = asRecord(content);
  if (record?.type === "text" && typeof record.text === "string") {
    return record.text;
  }
  return "";
}

function extractLocations(locations: unknown): string[] | undefined {
  if (!Array.isArray(locations)) return undefined;
  const paths: string[] = [];
  for (const loc of locations) {
    const path = readNonEmptyString(asRecord(loc)?.path);
    if (path) paths.push(path);
  }
  return paths;
}

function extractNativeSessionIdFromPersistence(persistence: unknown): string | null {
  const data = asRecord(asRecord(persistence)?.data);
  const sessionId = data?.sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

function normalizeTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function formatSubagentType(raw: string): string {
  const stripped = raw.trim().replace(/^subagent_/, "");
  if (!stripped) return "Subagent";
  return stripped
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function shellCommand(input: Record<string, unknown>): string | undefined {
  const command = readNonEmptyString(input.command, input.cmd);
  if (!command) return undefined;
  const args = Array.isArray(input.args)
    ? input.args.filter((arg): arg is string => typeof arg === "string")
    : [];
  return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

function contentDiff(
  content: unknown,
): { path?: string; oldText?: string; newText?: string } | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    const rec = asRecord(block);
    if (rec?.type === "diff") {
      return {
        path: readNonEmptyString(rec.path),
        oldText: typeof rec.oldText === "string" ? rec.oldText : undefined,
        newText: typeof rec.newText === "string" ? rec.newText : undefined,
      };
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function readString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

function readFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    const inner = asRecord(asRecord(block)?.content);
    if (inner?.type === "text" && typeof inner.text === "string" && inner.text.length > 0) {
      parts.push(inner.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => toJsonValue(entry));
  }
  if (typeof value === "object") {
    const out: { [key: string]: JsonValue } = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        out[key] = toJsonValue(entry);
      }
    }
    return out;
  }
  return null;
}
