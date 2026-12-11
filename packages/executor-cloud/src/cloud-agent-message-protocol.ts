export const CLOUD_AGENT_MESSAGE_PATH = "/api/cloud/agent-message";
export const CLOUD_AGENT_MESSAGE_TOOL = "send_message";

export type CloudAgentMessageRequest =
  | {
      turnId: string;
      callId: string;
      to: string;
      message?: string;
      done?: boolean;
    }
  /** Read-only: what can still wake the task (helpers at work, these teammates still at work). Sends nothing. */
  | { turnId: string; wakers: true; teammates: string[] }
  /** Receipt: the model took in these steered messages (owner command ids), so the owner stops holding them. */
  | { turnId: string; admitted: string[] };

export type CloudAgentMessageResponse =
  | {
      ok: true;
      text: string;
      starter: boolean;
      wakers?: string[];
      /** With wakers: the asking turn started one of the helpers or schedules among them. */
      startedWork?: true;
      /** With wakers: a helper it started ended waiting on its reply. */
      owedHelpers?: true;
    }
  | { ok: false; error: string };
