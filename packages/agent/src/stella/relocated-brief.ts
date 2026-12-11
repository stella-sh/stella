export const moveEnds = (
  from: { name: string; deviceId?: string },
  to: { name: string; deviceId: string },
): { from: string; fromName: string; where: string } => {
  if (to.deviceId === "cloud") return { from: from.name, fromName: from.name, where: "in Stella's cloud" };
  const same = from.name === to.name && from.deviceId !== undefined && from.deviceId !== to.deviceId;
  return same
    ? { from: `${from.name} (device_id ${from.deviceId})`, fromName: from.name, where: `on ${to.name} (device_id ${to.deviceId})` }
    : { from: from.name, fromName: from.name, where: `on ${to.name}` };
};

export const relocatedAgentBrief = (moved: {
  from: string;
  fromName?: string;
  where: string;
  by?: { label: string; threadId: string };
  why: string;
  entries: number;
  cwd?: string;
  message: string;
  unstarted?: string;
  unstartedAttachments?: boolean;
}): string =>
  [
    `[${moved.by ? `The agent that started you, ${moved.by.label} (thread_id ${moved.by.threadId}),` : "Stella"} moved you here from ${moved.from}, because ${moved.fromName ?? moved.from} ${moved.why}: you run ${moved.where} now. ${
      moved.entries > 0
        ? `Your conversation above is as it was last saved to Stella's cloud; anything you did on ${moved.fromName ?? moved.from} after that was not saved, so check before you rely on it.`
        : `None of your work on ${moved.fromName ?? moved.from} reached Stella's cloud, so you start here from this message alone.`
    } Files in your working folder on ${moved.fromName ?? moved.from}${moved.cwd ? ` (${moved.cwd})` : ""} and anything you had running there did not come with you. What follows is ${moved.by ? "its" : "Stella's"} message to you.]`,
    moved.message,
    ...(moved.unstarted
      ? [
          `[This was also waiting for you on ${moved.fromName ?? moved.from} and never reached you there${
            moved.unstartedAttachments ? " (its attachments did not come with it)" : ""
          }; it is yours to handle now:]`,
          moved.unstarted,
        ]
      : []),
  ].join("\n\n");