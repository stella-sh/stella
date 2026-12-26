/**
 * pi-durable records a stopped reply only when one had started streaming (it
 * keeps the partial as an `aborted` assistant entry).
 */
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, LiveDoc, type Conversation, type EntryId, type Harness, type Tx } from "@earendil-works/pi-durable";
import type { StepCutCause } from "@stella/contracts/step-cuts";
import { noteStepCut } from "./agent-doc.ts";
import { JournalSyncDoc, startsJournalTurn } from "./journal-sync.ts";

export async function afterStop(harness: Harness, root: Conversation, context: Context): Promise<void> {
  for (;;) {
    const taskId = (await harness.snapshot(LiveDoc, root.id, context))?.run?.taskId;
    if (taskId === undefined || (await harness.getTask(taskId, context))?.abortRequested !== true) return;
    await harness.waitForTask(taskId, context);
  }
}

const stoppedReply = (model: { provider?: string; modelId?: string } | undefined): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: "stella-stop",
  provider: model?.provider ?? "stella",
  model: model?.modelId ?? "stopped",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "aborted",
  timestamp: Date.now(),
});

const noteStopped = async (harness: Harness, root: Conversation, context: Context, cause: StepCutCause): Promise<void> => {
  const { model } = await root.agent(context);
  await harness.commit(async (tx) => {
    const live = await tx.doc(LiveDoc, root.id);
    if (!live.run) return undefined;
    await noteStepCut(tx, root.id, cause);
    if (live.generation?.message) return undefined;
    await tx.appendEntry(root.id, { kind: AssistantEntry.kind, model: [stoppedReply(model)] });
    return undefined;
  }, context);
};

export async function stopStella(harness: Harness, root: Conversation, context: Context, cause: StepCutCause = "user-stop"): Promise<void> {
  await noteStopped(harness, root, context, cause);
  await root.abort(context);
}

/**
 * Ends all that is under way or waiting in a chat that isn't running, without starting any of it: `abort` on a
 * conversation would let it go on until its mark is written. What is marked ends when the chat goes on.
 */
export async function endUnfinished(harness: Harness, root: Conversation, context: Context, cause: StepCutCause): Promise<void> {
  const { tasks, submissions } = await harness.inspect(context);
  for (const { id, status } of submissions) if (status === "queued") await harness.abortSubmission(id, context);
  await noteStopped(harness, root, context, cause);
  for (const { record } of tasks) await harness.abortTask(record.id, context);
}

const TURN_SCAN_PAGE = 200;

const turnIsNewest = async (tx: Tx, root: Conversation, prompt: EntryId): Promise<boolean> => {
  const opened = await tx.entry(prompt);
  if (!opened || opened.conversationId !== root.id || !startsJournalTurn(opened)) return false;
  let cursor: Parameters<Tx["scanEntries"]>[2];
  for (;;) {
    const page = await tx.scanEntries({ conversationId: root.id, minEntryId: (prompt + 1) as EntryId, order: "ascending" }, TURN_SCAN_PAGE, cursor);
    if (page.items.some(startsJournalTurn)) return false;
    if (page.next === undefined) return true;
    cursor = page.next;
  }
};

export async function stopTurn(
  harness: Harness,
  root: Conversation,
  localTurnId: string,
  context: Context,
  interrupt?: () => () => void,
): Promise<boolean> {
  const [scheme, syncId, entry] = localTurnId.split(":");
  const prompt = Number(entry);
  if (scheme !== "pi" || !syncId || !Number.isSafeInteger(prompt) || prompt <= 0) return false;
  if ((await harness.snapshot(JournalSyncDoc, root.id, context))?.syncId !== syncId) return false;
  return await stopPromptTurn(harness, root, prompt as EntryId, context, interrupt);
}

export async function stopPromptTurn(
  harness: Harness,
  root: Conversation,
  prompt: EntryId,
  context: Context,
  interrupt?: () => () => void,
): Promise<boolean> {
  const { model } = await root.agent(context);
  let marker = true;
  let interruptTurn: (() => void) | undefined;
  for (;;) {
    const taskId = await harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, root.id);
      if (!live.run || !(await turnIsNewest(tx, root, prompt))) return undefined;
      if (marker && !live.generation?.message) await tx.appendEntry(root.id, { kind: AssistantEntry.kind, model: [stoppedReply(model)] });
      await noteStepCut(tx, root.id, "user-stop");
      interruptTurn = interrupt?.();
      return live.run.taskId;
    }, context);
    if (taskId === undefined) return false;
    marker = false;
    if ((await harness.abortTask(taskId, context)) === "marked") break;
  }
  interruptTurn?.();
  await afterStop(harness, root, context);
  return true;
}
