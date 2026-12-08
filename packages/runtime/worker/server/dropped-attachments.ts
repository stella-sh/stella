export type DroppedAttachment = {
  name: string;
  code?: string;
  reason: string;
};

const listNames = (names: readonly string[]): string =>
  names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

export const droppedAttachmentsNotice = (
  dropped: readonly DroppedAttachment[],
): string | undefined => {
  if (dropped.length === 0) return undefined;
  const lines = dropped.map(
    (item) => `- ${JSON.stringify(item.name)}: ${item.reason}${item.code ? ` (${item.code})` : ""}`,
  );
  const one = dropped.length === 1;
  return [
    `The user attached ${one ? "a file" : `${dropped.length} files`} that Stella couldn't read when this message was sent, so ${one ? "it is" : "they are"} not included:`,
    ...lines,
    `Tell the user plainly that ${listNames(dropped.map((item) => JSON.stringify(item.name)))} didn't come through and why, and that they can attach ${one ? "it" : "them"} again. Then help with the rest of the message.`,
  ].join("\n");
};
