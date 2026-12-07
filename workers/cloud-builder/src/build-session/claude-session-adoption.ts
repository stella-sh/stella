import {
  claudeSessionChainInput,
  CLAUDE_SESSION_CHAIN_GENESIS,
  isClaudeSessionFilePath,
  type ClaudeSessionCalls,
  type ClaudeSessionManifest,
} from "@stella/contracts/backend/claude-sessions";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { CloudOrchestratorCliAdoptedSession } from "@stella/contracts/cloud-orchestrator-cli";
import { CLOUD_ADOPTED_SESSION_DIR, claudeHydratedSessionKey } from "@stella/contracts/cloud-native-state";
import type { ExecutionSession } from "../sandbox-client.js";
import { sha256Hex } from "../hash.js";
import { log } from "./shared/keys.js";
import { ownerGateStub } from "../rpc-release.js";

const MAX_ADOPTED_BYTES = 64 * 1024 * 1024;

const fromBase64 = (value: string): Uint8Array => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

export const writeAdoptedClaudeSession = async (args: {
  gates: Pick<Cloudflare.Env, "OWNER_GATES">["OWNER_GATES"];
  ownerId: string;
  ownerGeneration: string;
  session: ExecutionSession;
  stateRoot: string;
  adopt: CloudOrchestratorCliAdoptedSession;
}): Promise<{ sessionId: string; cliVersion: string } | undefined> => {
  const call = async (name: string, callArgs: unknown): Promise<unknown> => {
    const response = (await ownerGateStub(args.gates, args.ownerId).ownerInternal({
      name,
      args: callArgs,
      ownerGeneration: args.ownerGeneration,
    })) as RpcResponse;
    if (!response.ok) throw new Error(response.error.message);
    return response.value;
  };
  const refuse = (reason: string) => {
    log("info", "claude_session_adoption_skipped", { threadId: args.adopt.threadId, reason });
    return undefined;
  };
  const manifest = (await call("claudeSessions.latestForRestore", {
    threadId: args.adopt.threadId,
  })) as ClaudeSessionManifest | null;
  if (!manifest || manifest.sessionId !== args.adopt.sessionId) return refuse("session_changed");
  const { sessionId } = manifest;
  const files = manifest.files.filter((file) => isClaudeSessionFilePath(sessionId, file.path));
  if (!files.some((file) => file.path === `${sessionId}.jsonl`)) return refuse("no_transcript");
  if (files.reduce((sum, file) => sum + file.length, 0) > MAX_ADOPTED_BYTES) return refuse("too_large");
  const ADOPT_CHUNK_PREFETCH = 8;
  for (const file of files) {
    let next = 0;
    let chain = CLAUDE_SESSION_CHAIN_GENESIS;
    const prefetched = new Map<number, Promise<ClaudeSessionCalls["claudeSessions.readChunk"]["result"]>>();
    const kickPrefetch = (fromIdx: number) => {
      const end = Math.min(file.chunks.length, fromIdx + ADOPT_CHUNK_PREFETCH);
      for (let i = fromIdx; i < end; i += 1) {
        if (prefetched.has(i)) continue;
        const c = file.chunks[i]!;
        const p = call("claudeSessions.readChunkForRestore", {
          threadId: manifest.threadId,
          sessionId,
          path: file.path,
          generation: file.generation,
          index: c.index,
        }) as Promise<ClaudeSessionCalls["claudeSessions.readChunk"]["result"]>;
        void p.catch(() => undefined);
        prefetched.set(i, p);
      }
    };
    kickPrefetch(0);
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const idx = next;
        const chunk = file.chunks[idx];
        if (!chunk) {
          if (chain !== file.chain) controller.error(new Error(`${file.path} is incomplete in the cloud.`));
          else controller.close();
          return;
        }
        next += 1;
        kickPrefetch(next);
        try {
          const read = await prefetched.get(idx)!;
          prefetched.delete(idx);
          chain = await sha256Hex(claudeSessionChainInput(chain, read.sha256));
          if (read.sha256 !== chunk.sha256 || chain !== chunk.chain) {
            throw new Error(`${file.path} broke its hash chain.`);
          }
          controller.enqueue(fromBase64(read.data));
        } catch (error) {
          controller.error(error);
        }
      },
    });
    await args.session.writeFile(`${args.stateRoot}/${CLOUD_ADOPTED_SESSION_DIR}/${file.path}`, body);
  }
  log("info", "claude_session_adopted", {
    threadId: manifest.threadId,
    sessionId,
    deviceId: manifest.deviceId,
    files: files.length,
  });
  return { sessionId, cliVersion: manifest.cliVersion };
};

export const writeHydratedClaudeSession = async (args: {
  bucket: R2Bucket;
  ownerId: string;
  conversationId: string;
  sessionId: string;
  session: ExecutionSession;
  stateRoot: string;
}): Promise<{ sessionId: string; cliVersion: string; hydrated: true } | undefined> => {
  const key = claudeHydratedSessionKey(args.ownerId, args.conversationId, args.sessionId);
  const object = await args.bucket.get(key);
  if (!object) {
    log("info", "claude_session_hydration_missing", { conversationId: args.conversationId, sessionId: args.sessionId });
    return undefined;
  }
  const text = await object.text();
  if (!text.trim()) return undefined;
  await args.session.writeFile(`${args.stateRoot}/${CLOUD_ADOPTED_SESSION_DIR}/${args.sessionId}.jsonl`, text);
  await args.bucket.delete(key).catch(() => undefined);
  log("info", "claude_session_hydrated", {
    conversationId: args.conversationId,
    sessionId: args.sessionId,
    bytes: text.length,
  });
  return { sessionId: args.sessionId, cliVersion: "unknown", hydrated: true };
};
