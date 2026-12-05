// When the chat has settled whose chats it shows at launch (use-full-shell-chat.ts): its first settle
// closes the panel's open items when that differs from the last run's, so something opened into the
// panel at launch (a catalog App from a `stella://app` link) waits for it.
let settled = false;
const waiting = new Set<() => void>();

export const markChatScopeSettled = (): void => {
  if (settled) return;
  settled = true;
  for (const resolve of [...waiting]) resolve();
  waiting.clear();
};

export const whenChatScopeSettled = (): Promise<void> =>
  settled ? Promise.resolve() : new Promise((resolve) => waiting.add(resolve));