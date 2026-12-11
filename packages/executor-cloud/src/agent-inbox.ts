import { mkdir, readFile, readdir, rename, rm } from "node:fs/promises";
import { CLOUD_TURN_INBOX_MESSAGE_PATTERN } from "@stella/contracts/cloud-turn-attempt";

/** A message steered into a running attempt; messageId is the owner's command id when the sender gave one. */
export type InboxMessage = { text: string; messageId?: string };

export type AgentInbox = {
  take(): Promise<InboxMessage[]>;
  close(): Promise<InboxMessage[]>;
  reopen(): Promise<void>;
  /**
   * The model took this message into its input (its CLI replayed it into the session). Until then the owner keeps it
   * owed and offers it again if the attempt ends, so a message taken from the inbox is never lost with its process.
   */
  admit?(message: InboxMessage): void;
};

export const openAgentInbox = async (
  directory: string,
): Promise<AgentInbox> => {
  const taken = new Set<string>();
  let closings = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };
  const drain = async (from: string): Promise<InboxMessage[]> => {
    const names = (await readdir(from).catch(() => [] as string[]))
      .filter((name) => CLOUD_TURN_INBOX_MESSAGE_PATTERN.test(name))
      .sort();
    const messages: InboxMessage[] = [];
    for (const name of names) {
      const file = `${from}/${name}`;
      const raw = await readFile(file, "utf8").catch(() => "");
      await rm(file, { force: true });
      const idHash = CLOUD_TURN_INBOX_MESSAGE_PATTERN.exec(name)![2]!;
      if (taken.has(idHash)) continue;
      taken.add(idHash);
      try {
        const { text, messageId } = JSON.parse(raw) as { text?: unknown; messageId?: unknown };
        if (typeof text === "string" && text.trim()) {
          messages.push(typeof messageId === "string" && messageId ? { text, messageId } : { text });
        }
      } catch {}
    }
    return messages;
  };
  const open = async (): Promise<void> => {
    await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    });
  };
  await open();
  return {
    take: () => serial(() => drain(directory)),
    close: () =>
      serial(async (): Promise<InboxMessage[]> => {
        closings += 1;
        const closed = `${directory}.closed-${closings}`;
        try {
          await rename(directory, closed);
        } catch {
          return [];
        }
        try {
          return await drain(closed);
        } finally {
          await rm(closed, { recursive: true, force: true });
        }
      }),
    reopen: () => serial(open),
  };
};
