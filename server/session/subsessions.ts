import type { ProviderCatalog, ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { ZCodeTransport } from "../transport/stdio";
import type { V4SessionPhase } from "../v4/conversation-frame";
import { historySnapshotFrameSchema, readOlderHistory } from "../v4/history";
import { createV4SessionProjection } from "../v4/projection";
import {
  mergeSubagentDescriptor,
  type V4SubagentDescriptor,
  type V4SubagentStatus,
} from "../v4/subagents";
import { subscribeToSnapshot, unsubscribeV4 } from "../v4/subscription";
import { resolveThinkingOptionsForModel } from "./configuration";
import { applySessionFrame, createFrameRecovery, type FrameRecoveryContext } from "./recovery";
import { findRootSessionId, type ActiveSession, type SessionFrame } from "./state";

export interface SubsessionContext {
  transport: ZCodeTransport;
  connectionId: string;
  capabilities: readonly string[];
  sessions: Map<string, ActiveSession>;
  sessionsByTopic: Map<string, ActiveSession>;
  openingFrames: Map<string, SessionFrame[]>;
  openingSubsessions: Set<string>;
  isClosed: () => boolean;
  emit: (event: ProviderEvent) => void;
  catalog: () => ProviderCatalog;
  frameRecovery: FrameRecoveryContext;
}

export function isSubsessionEvent(event: ProviderEvent): boolean {
  return event.type === "timeline.item" || event.type === "session.turn";
}

/** What ZCode named in the first frame of a subagent, of what the subagent runs with. */
interface SubagentRunConfig {
  model?: string;
  thought?: string;
}

function named(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function labelOf(id: string, options: ReadonlyArray<{ id: string; label: string }>): string {
  return options.find((option) => option.id === id)?.label ?? id;
}

/**
 * The title of a subagent, which Paseo shows under its description: its type, then the model and
 * the thinking level it runs with, as ZCode names both in the first frame of the subagent.
 *
 * The permission mode is left out. ZCode names `build` as the mode of every subagent until the
 * subagent changes it, and the profile of a subagent can set a mode of its own, so neither what
 * the subagent reports nor the mode of its parent says which one it runs in.
 */
export function subagentTitle(
  descriptor: V4SubagentDescriptor,
  runConfig: SubagentRunConfig | undefined,
  catalog: ProviderCatalog,
): string {
  const model = named(runConfig?.model);
  const thought = named(runConfig?.thought);
  const parts = [
    descriptor.title,
    model ? labelOf(model, catalog.models) : undefined,
    thought ? labelOf(thought, resolveThinkingOptionsForModel(catalog, model)) : undefined,
  ].flatMap((part) => (part ? [part] : []));
  // Escaped on purpose: the agent tools that edit this workspace turn a middle dot into ASCII.
  return parts.join(" \u00B7 ");
}

export function mergeSubagentDescriptors(
  groups: readonly (readonly V4SubagentDescriptor[])[],
): V4SubagentDescriptor[] {
  const merged = new Map<string, V4SubagentDescriptor>();
  for (const group of groups) {
    for (const descriptor of group) {
      merged.set(
        descriptor.childSessionId,
        mergeSubagentDescriptor(merged.get(descriptor.childSessionId), descriptor),
      );
    }
  }
  return Array.from(merged.values());
}

function terminalTurnEvent(
  sessionId: string,
  phase: V4SessionPhase | null,
  lastErrorMessage: string | null,
  descriptorStatus: V4SubagentStatus,
  hasPendingWork: boolean,
): ProviderEvent | null {
  if (hasPendingWork) {
    return null;
  }
  const turnId = `zcode-subsession-final-${sessionId}`;
  if (phase === "completedSuccess") {
    return { type: "session.turn", sessionId, turnId, state: "completed" };
  }
  if (phase === "completedInterrupted") {
    return { type: "session.turn", sessionId, turnId, state: "canceled" };
  }
  if (phase === "error") {
    return {
      type: "session.turn",
      sessionId,
      turnId,
      state: "failed",
      error: { message: lastErrorMessage ?? "ZCode subagent failed" },
    };
  }
  if (phase !== "running" && phase !== "prewarming" && descriptorStatus !== "running") {
    if (descriptorStatus === "completed") {
      return { type: "session.turn", sessionId, turnId, state: "completed" };
    }
    if (descriptorStatus === "canceled") {
      return { type: "session.turn", sessionId, turnId, state: "canceled" };
    }
    return {
      type: "session.turn",
      sessionId,
      turnId,
      state: "failed",
      error: { message: lastErrorMessage ?? "ZCode subagent failed" },
    };
  }
  return null;
}

function shouldOpenSubagent(
  parent: ActiveSession,
  descriptor: V4SubagentDescriptor,
  context: SubsessionContext,
): boolean {
  const childId = descriptor.childSessionId;
  if (parent.failedSubagentIds.has(childId)) {
    return false;
  }
  if (parent.settledSubagentIds.has(childId)) {
    if (descriptor.status !== "running") {
      return false;
    }
    parent.settledSubagentIds.delete(childId);
  }
  const topic = `conversation/${childId}`;
  return (
    !context.sessionsByTopic.has(topic) &&
    !context.openingFrames.has(topic) &&
    !context.openingSubsessions.has(childId)
  );
}

async function openSubsession(
  parent: ActiveSession,
  descriptor: V4SubagentDescriptor,
  context: SubsessionContext,
  options: { closeTerminal: boolean },
): Promise<void> {
  // Capture the transport that owns this subsession before any await, so a process restart cannot
  // redirect an unsubscribe onto the replacement process.
  const currentTransport = context.transport;
  const childId = descriptor.childSessionId;
  const topic = `conversation/${childId}`;
  context.openingSubsessions.add(childId);
  const pendingFrames: SessionFrame[] = [];
  context.openingFrames.set(topic, pendingFrames);
  let ownsOpening = true;
  let subscriptionId: string | undefined;
  let registered: ActiveSession | undefined;
  let keepSubscription = false;

  try {
    const subscribed = await subscribeToSnapshot(
      currentTransport,
      topic,
      context.connectionId,
      historySnapshotFrameSchema,
    );
    subscriptionId = subscribed.subscriptionId;
    if (context.isClosed() || context.sessions.get(parent.paseoSessionId) !== parent) {
      return;
    }

    const olderHistory = await readOlderHistory(currentTransport, childId, subscribed.snapshot, {
      isSubsession: true,
    });
    if (context.isClosed() || context.sessions.get(parent.paseoSessionId) !== parent) {
      return;
    }

    const childProjection = createV4SessionProjection(
      childId,
      true,
      false,
      true,
      olderHistory.rowProjection,
    );
    const childSession: ActiveSession = {
      paseoSessionId: childId,
      parentSessionId: parent.paseoSessionId,
      zcodeSessionId: childId,
      workspacePath: parent.workspacePath,
      topic,
      subscriptionId,
      projection: childProjection,
      frameRecovery: createFrameRecovery(),
      childSessionIds: new Set(),
      settledSubagentIds: new Set(),
      failedSubagentIds: new Set(),
      autoApprovedPermissions: new Set(),
      mode: parent.mode,
      planEnabled: false,
      zcodeConfig: null,
    };
    registered = childSession;

    context.sessions.set(childId, childSession);
    context.sessionsByTopic.set(topic, childSession);
    parent.childSessionIds.add(childId);

    const title = subagentTitle(descriptor, subscribed.snapshot.config, context.catalog());
    context.emit({
      type: "session.opened",
      sessionId: childId,
      parentSessionId: parent.paseoSessionId,
      ...(descriptor.toolCallId ? { toolCallId: descriptor.toolCallId } : {}),
      ...(title ? { title } : {}),
      ...(descriptor.description ? { description: descriptor.description } : {}),
      capabilities: ["session.subsession"],
      restoration: "parent",
      cwd: parent.workspacePath,
    });

    for (const { item, timestamp } of olderHistory.items) {
      context.emit({
        type: "timeline.item",
        sessionId: childId,
        item,
        ...(timestamp ? { timestamp } : {}),
      });
    }

    let sawTerminalTurn = false;
    for (const frame of pendingFrames) {
      if (frame.subscriptionId !== subscriptionId) {
        continue;
      }
      for (const event of applySessionFrame(childSession, frame.params, context.frameRecovery)) {
        if (!isSubsessionEvent(event)) {
          continue;
        }
        if (event.type === "session.turn" && event.state !== "started") {
          sawTerminalTurn = true;
        }
        context.emit(event);
      }
    }

    if (context.openingFrames.get(topic) === pendingFrames) {
      context.openingFrames.delete(topic);
    }
    if (ownsOpening) {
      context.openingSubsessions.delete(childId);
      ownsOpening = false;
    }

    const grandchildren = mergeSubagentDescriptors([
      olderHistory.subagents,
      childProjection.getSubagents(),
    ]);
    if (grandchildren.length > 0) {
      if (options.closeTerminal) {
        await hydrateSubsessions(childSession, grandchildren, context, { closeTerminal: true });
      } else {
        for (const grandchild of grandchildren) {
          if (shouldOpenSubagent(childSession, grandchild, context)) {
            void openSubsession(childSession, grandchild, context, { closeTerminal: false });
          }
        }
      }
    }

    if (context.isClosed() || context.sessions.get(childId) !== childSession) {
      return;
    }

    const childState = childProjection.getState();
    const terminalEvent = sawTerminalTurn
      ? null
      : terminalTurnEvent(
          childId,
          childState.phase,
          childState.lastErrorMessage,
          descriptor.status,
          childState.hasPendingWork,
        );
    if (terminalEvent) {
      context.emit(terminalEvent);
    }

    const isTerminal = !childState.hasPendingWork && (sawTerminalTurn || terminalEvent !== null);
    if (options.closeTerminal && isTerminal) {
      context.sessions.delete(childId);
      context.sessionsByTopic.delete(topic);
      parent.childSessionIds.delete(childId);
      parent.settledSubagentIds.add(childId);
      context.emit({ type: "session.closed", sessionId: childId });
      return;
    }

    keepSubscription = true;
    if (!options.closeTerminal) {
      settleEndedSubsessions(childSession, context);
    }
  } catch (error) {
    if (registered && context.sessions.get(childId) === registered) {
      // The subscription is released below; a session kept registered could never receive a frame.
      context.sessions.delete(childId);
      if (context.sessionsByTopic.get(topic) === registered) {
        context.sessionsByTopic.delete(topic);
      }
      parent.childSessionIds.delete(childId);
    }
    if (!context.isClosed() && context.sessions.get(parent.paseoSessionId) === parent) {
      parent.failedSubagentIds.add(childId);
      context.emit({
        type: "session.notice",
        sessionId: findRootSessionId(parent, context.sessions),
        notice: {
          id: `zcode-subsession-${childId}`,
          severity: "warning",
          title: "Could not load ZCode subagent session",
          description: error instanceof Error ? error.message : String(error),
        },
      });
    }
  } finally {
    if (context.openingFrames.get(topic) === pendingFrames) {
      context.openingFrames.delete(topic);
    }
    if (ownsOpening) {
      context.openingSubsessions.delete(childId);
      ownsOpening = false;
    }
    if (!keepSubscription && subscriptionId) {
      await unsubscribeV4(currentTransport, topic, context.connectionId, subscriptionId);
    }
  }
}

export async function hydrateSubsessions(
  parent: ActiveSession,
  descriptors: readonly V4SubagentDescriptor[],
  context: SubsessionContext,
  options: { closeTerminal: boolean },
): Promise<void> {
  if (!context.capabilities.includes("session.subsession")) {
    return;
  }
  for (const descriptor of descriptors) {
    if (context.isClosed() || context.sessions.get(parent.paseoSessionId) !== parent) {
      return;
    }
    if (!shouldOpenSubagent(parent, descriptor, context)) {
      continue;
    }
    await openSubsession(parent, descriptor, context, options);
  }
}

export function syncLiveSubsessions(parent: ActiveSession, context: SubsessionContext): void {
  if (!context.capabilities.includes("session.subsession")) {
    return;
  }
  if (context.isClosed() || context.sessions.get(parent.paseoSessionId) !== parent) {
    return;
  }
  for (const descriptor of parent.projection.getSubagents()) {
    if (!shouldOpenSubagent(parent, descriptor, context)) {
      continue;
    }
    void openSubsession(parent, descriptor, context, { closeTerminal: false });
  }
}

/**
 * Ends the sessions of live subagents that ZCode reports ended and that have nothing left to run,
 * as the history replay does, because ZCode keeps the publisher of a subagent while it is
 * subscribed. A subagent that runs again is opened again.
 */
export function settleEndedSubsessions(session: ActiveSession, context: SubsessionContext): void {
  const parent = session.parentSessionId && context.sessions.get(session.parentSessionId);
  for (const owner of parent ? [session, parent] : [session]) {
    for (const { childSessionId, status } of owner.projection.getSubagents()) {
      const child = context.sessions.get(childSessionId);
      if (
        status === "running" ||
        !child ||
        !owner.childSessionIds.has(childSessionId) ||
        context.openingSubsessions.has(childSessionId)
      ) {
        continue;
      }
      const { phase, hasPendingWork } = child.projection.getState();
      if (hasPendingWork || phase === "running" || phase === "prewarming") {
        continue;
      }
      const currentTransport = context.transport;
      context.sessions.delete(childSessionId);
      context.sessionsByTopic.delete(child.topic);
      owner.childSessionIds.delete(childSessionId);
      owner.settledSubagentIds.add(childSessionId);
      const descendantsClosed = closeDescendants(child, context);
      context.emit({ type: "session.closed", sessionId: childSessionId });
      void descendantsClosed.then(() =>
        unsubscribeV4(currentTransport, child.topic, context.connectionId, child.subscriptionId),
      );
    }
  }
}

export async function closeDescendants(
  parent: ActiveSession,
  context: SubsessionContext,
): Promise<void> {
  const currentTransport = context.transport;
  // Forgotten before anything is awaited, so that a session Paseo opened again meanwhile is not
  // taken for one of them.
  const descendants: ActiveSession[] = [];
  function forget(session: ActiveSession): void {
    for (const childId of Array.from(session.childSessionIds)) {
      session.childSessionIds.delete(childId);
      const child = context.sessions.get(childId);
      if (!child) {
        continue;
      }
      forget(child);
      context.sessions.delete(childId);
      context.sessionsByTopic.delete(child.topic);
      descendants.push(child);
    }
  }
  forget(parent);
  // Paseo is told before anything is awaited as well: a subagent session keeps the id ZCode gave
  // it, so one Paseo opened again meanwhile would take the news for itself.
  for (const child of descendants) {
    context.emit({ type: "session.closed", sessionId: child.paseoSessionId });
  }
  for (const child of descendants) {
    await unsubscribeV4(currentTransport, child.topic, context.connectionId, child.subscriptionId);
  }
}
