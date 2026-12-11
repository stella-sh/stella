import "@stella/node-shared/shared/http-proxy.js";
import type { CloudTurnAttemptPaths } from "@stella/contracts/cloud-turn-attempt";
import {
  runOrchestratorTurn,
  type OrchestratorTurnInput,
} from "./orchestrator-turn.js";
import {
  takeTurnBrokerHandoff,
  TurnCredentialBrokerClient,
} from "./turn-credential-broker.js";
import type { AgentTurnResult } from "./turn-state-helpers.js";
import { markTurnStep } from "./turn-timing.js";

export const runOrchestratorCliTurn = async (
  attempt: CloudTurnAttemptPaths,
  input: OrchestratorTurnInput,
): Promise<AgentTurnResult> => {
  const broker = new TurnCredentialBrokerClient(
    await takeTurnBrokerHandoff(input.turnBroker),
  );
  markTurnStep("brokerReady");
  try {
    return await runOrchestratorTurn({ input, broker, inbox: attempt.inbox });
  } finally {
    broker.close();
  }
};
