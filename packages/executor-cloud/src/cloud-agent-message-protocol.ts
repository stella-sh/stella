export const CLOUD_AGENT_MESSAGE_PATH = "/api/cloud/agent-message";
export const CLOUD_AGENT_MESSAGE_TOOL = "send_message";

export type CloudAgentMessageRequest =
  | {
      turnId: string;
      callId: string;
      to: string;
      message?: string;
      done?: boolean;
      /** The inputs this attempt had admitted when it sent this, so a reply settles only what it had seen. */
      consumed?: string[];
    }
  | { turnId: string; wakers: true; teammates: string[] }
  | { turnId: string; admitted: string[] };

export type CloudAgentMessageResponse =
  | {
      ok: true;
      text: string;
      starter: boolean;
      wakers?: string[];
      startedWork?: true;
      owedHelpers?: true;
      owesStarter?: true;
    }
  | { ok: false; error: string };
