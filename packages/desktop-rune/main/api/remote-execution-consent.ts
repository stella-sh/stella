import { executionRemoteRequest, executionTargetSet } from "./events.js";
import { subscribe } from "./define.js";

type RemoteExecutionConsentOptions = {
  getStellaHostRunner: () => {
    answerRemoteExecutionRequest: (params: {
      allow: boolean;
    }) => Promise<{ allow: boolean }>;
  } | null;
  getPendingRequest: () => {
    requestedAt: number;
    requesterLabel?: string;
  } | null;
  clearPendingRequest: () => void;
};

export const createRemoteExecutionConsentApi = (options: RemoteExecutionConsentOptions) => ({
  remoteExecution: {
    onRequest: subscribe(executionRemoteRequest),
    answer: async (allow: boolean) => {
      const runner = options.getStellaHostRunner();
      if (!runner) {
        throw new Error("Stella's runtime is not running on this computer.");
      }
      const answered = await runner.answerRemoteExecutionRequest({ allow: allow === true });
      options.clearPendingRequest();
      return answered;
    },
    pending: async () => options.getPendingRequest(),
  },
  executionTarget: {
    onSet: subscribe(executionTargetSet),
  },
});
