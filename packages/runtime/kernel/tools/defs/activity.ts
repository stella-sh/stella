import type { TraceUpdate } from "@stella/contracts/backend/activity";
import { BackendClient } from "@stella/contracts/backend/client";

export type ActivityWriter = {
  trace(args: { conversationId: string; agentId: string } & TraceUpdate): Promise<unknown>;
};

export const cloudSessionActivityWriter = (
  getCloudBackendAuth: () => { baseUrl: string; authToken: string } | null,
): ActivityWriter => {
  const withClient = async <T>(run: (client: BackendClient) => Promise<T>): Promise<T> => {
    const auth = getCloudBackendAuth();
    if (!auth) throw new Error("Activity isn't available yet: Stella is still starting.");
    const client = new BackendClient({ baseUrl: auth.baseUrl, getToken: async () => getCloudBackendAuth()?.authToken ?? auth.authToken });
    try {
      return await run(client);
    } finally {
      client.dispose();
    }
  };
  return {
    trace: (args) => withClient((client) => client.call("activity.trace", args)),
  };
};