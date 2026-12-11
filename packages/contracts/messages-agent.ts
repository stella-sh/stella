/** The agent an @stella mention in Messages starts: it reads that conversation and replies there, nothing else. */
export const MESSAGES_AGENT_TYPE = "messages";

export type MessagesAgentType = typeof MESSAGES_AGENT_TYPE;

/** Every tool it has, on every engine. A host that can't hold an agent to these must not run it. */
export const MESSAGES_AGENT_TOOLS: readonly string[] = ["messages", "web"];

/** A computer advertises this once its runtime runs the messages agent with only MESSAGES_AGENT_TOOLS. */
export const MESSAGES_AGENT_CAPABILITY = "messages-agent";

export const isMessagesAgentType = (value: unknown): value is MessagesAgentType => value === MESSAGES_AGENT_TYPE;