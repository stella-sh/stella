// Names in this namespace are neither conversation ids nor public broker session ids.
// Check the actual target *before* resolving a stub, including cancel, admin and Slack.
const HOST_PREFIX = "!pi-host:";
export const isHelperHostName = (id: string): boolean => id.startsWith(HOST_PREFIX);

export const conversationName = (id: string): string => {
  if (isHelperHostName(id)) throw new Error("Conversation not found.");
  return id;
};

export interface HelperHost {
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  incarnation: string;
  serial: number;
}

export const helperHostName = (host: HelperHost): string =>
  HOST_PREFIX + JSON.stringify([host.ownerId, host.ownerGeneration, conversationName(host.conversationId), host.incarnation, host.serial]);

export const sameHost = (a: HelperHost, b: HelperHost): boolean =>
  a.ownerId === b.ownerId && a.ownerGeneration === b.ownerGeneration &&
  a.conversationId === b.conversationId && a.incarnation === b.incarnation && a.serial === b.serial;