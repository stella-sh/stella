export type CloudConversation = {
  conversationId: string;
  ownerId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  lastPreview?: string;
  lastRole?: string;
  activity?: string;
};

export type CloudAgentThread = {
  threadId: string;
  ownerId: string;
  conversationId: string;
  parentTurnId?: string;
  parentThreadId?: string;
  executorDeviceId?: string;
  runsOnDeviceId?: string;
  description: string;
  placement: string;
  agentType: string;
  status: string;
  waitingFor?: string;
  wakers?: string[];
  resultJson?: string;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
};
