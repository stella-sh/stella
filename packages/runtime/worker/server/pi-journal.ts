import { ATTACHED_FILES_ONLY_PROMPT, withAttachmentsOnlyDisplay } from "@stella/contracts/chat-attachments";
import { refusedAttachmentLimit, withinAttachmentLimit } from "@stella/contracts/turn-plane/turn-attachments";
import { PASTED_TEXT_ONLY_PROMPT } from "@stella/contracts/pasted-text";
import { putSignedUpload } from "@stella/contracts/request-deadline";
import { noteServerDate } from "@stella/contracts/server-clock";
import { ConversationGoneError, conversationGoneStatus } from "@stella/contracts/conversation-gone";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DesktopJournal, JournalReadRecord, RelayedMessage } from "@stella/agent/host/desktop-journal";
import { BackendClient } from "@stella/contracts/backend/client";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { accountOfToken, inWorkOf, signInForWork } from "../../kernel/shared/work-accounts.js";
import type { OpenSession } from "./sessions.js";
import { JOURNAL_CHECKPOINT_PATH, parseJournalErased, type JournalCheckpointPublish } from "@stella/contracts/journal-checkpoint";
import { HISTORY_IMAGE_OP, type HistoryImageResponse } from "@stella/contracts/conversation-image-ref";
import {
  TURN_ATTACHMENTS_MAX,
  TURN_CONTEXT_DISPLAY_MAX_CHARS,
  TURN_CONTEXT_TEXT_MAX_CHARS,
  TURN_PLANE_PROTOCOL,
  turnStartPath,
  type CloudTurnContext,
  type CloudTurnStartRequest,
} from "@stella/contracts/turn-plane/turn-start";

const READ_TIMEOUT_MS = 30_000;
const LIVE_FRAME_TIMEOUT_MS = 10_000;
const RELAY_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

type RelayUpload = { path: string; contentType: string };
type SiteAuth = { baseUrl: string; authToken: string };

const relayUploads = new Map<string, Promise<RelayUpload[]>>();

const throwIfGone = (response: Response, what: string): void => {
  const gone = conversationGoneStatus(response.status);
  if (gone) throw new ConversationGoneError(`${what} (${gone === 404 ? "not in this account" : "deleted"}).`, gone);
};

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const safeName = (name: string): string =>
  name.replace(/[\u0000-\u001f\u007f/\\]/g, "-").trim().slice(-80) || "attachment";

const relayFileBytes = async (
  file: NonNullable<RelayedMessage["files"]>[number],
): Promise<{ bytes: Buffer; contentType: string; name: string } | null> => {
  const source = file.url?.trim() ?? "";
  const dataMatch = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(source);
  if (dataMatch) {
    return {
      bytes: dataMatch[2] ? Buffer.from(dataMatch[3] ?? "", "base64") : Buffer.from(decodeURIComponent(dataMatch[3] ?? ""), "utf8"),
      contentType: attachmentContentType({ declared: file.mimeType || dataMatch[1], name: file.name }),
      name: file.name || "attachment",
    };
  }
  const localPath = file.path?.trim() || (source.startsWith("file:") ? fileURLToPath(source) : "");
  if (!localPath) throw new Error("An attached file has no source on this computer.");
  const bytes = await fs.readFile(localPath).catch((error: unknown) => {
    if (typeof (error as { code?: unknown } | null)?.code === "string") return null;
    throw error;
  });
  if (!bytes) return null;
  const name = file.name || localPath.split(/[\\/]/).pop() || "attachment";
  return {
    bytes,
    contentType: attachmentContentType({ declared: file.mimeType, name, bytes }),
    name,
  };
};

const RELAY_UPLOAD_CONCURRENCY = 4;
let cachedRelayClient: { baseUrl: string; account: string | null; client: BackendClient; getAuth: () => SiteAuth | null } | null = null;

const sharedRelayClient = (auth: () => SiteAuth | null, first: SiteAuth): BackendClient => {
  const account = accountOfToken(first.authToken);
  if (cachedRelayClient && cachedRelayClient.baseUrl === first.baseUrl && cachedRelayClient.account === account) {
    cachedRelayClient.getAuth = auth;
    return cachedRelayClient.client;
  }
  cachedRelayClient?.client.dispose();
  const entry = {
    baseUrl: first.baseUrl,
    account,
    getAuth: auth,
    client: null as unknown as BackendClient,
  };
  entry.client = new BackendClient({
    baseUrl: first.baseUrl,
    getToken: async () => entry.getAuth()?.authToken ?? first.authToken,
  });
  cachedRelayClient = entry;
  return entry.client;
};

const uploadRelayed = async (auth: () => SiteAuth | null, message: RelayedMessage): Promise<RelayUpload[]> => {
  const first = auth();
  if (!first) throw new Error("Sign in to send this message on to where Stella runs.");
  const items = [
    ...(message.images ?? []).map((image, index) => ({
      bytes: Buffer.from(image.data, "base64"),
      contentType: image.mimeType,
      name: `image-${index + 1}.${IMAGE_EXTENSIONS[image.mimeType.toLowerCase()] ?? "img"}`,
    })),
    ...(await Promise.all((message.files ?? []).map(relayFileBytes))).filter((item) => item !== null),
  ];
  if (items.length === 0) return [];
  for (const item of items) {
    if (item.bytes.byteLength <= 0 || item.bytes.byteLength > RELAY_ATTACHMENT_MAX_BYTES) {
      throw new Error(`${item.name} is too large to send on to where Stella runs.`);
    }
  }
  const client = sharedRelayClient(auth, first);
  const { uploadDriveFile } = await import("@stella/contracts/backend/drive-upload");
  const uploaded = new Array<RelayUpload>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index]!;
      const record = await uploadDriveFile(
        client,
        {
          path: `Chat Attachments/relayed/${message.clientMsgId}/${String(index + 1).padStart(2, "0")}-${safeName(item.name)}`,
          sizeBytes: item.bytes.byteLength,
          contentType: item.contentType,
          sendWithoutSavingIfFull: true,
          source: "desktop-relay",
        },
        async (prepared) => {
          const response = await putSignedUpload({
            url: prepared.uploadUrl,
            contentType: prepared.contentType,
            body: item.bytes,
            label: `Uploading ${item.name}`,
          });
          if (!response.ok) throw new Error(`Uploading ${item.name} failed (${response.status}).`);
        },
        "replace",
      );
      uploaded[index] = { path: record.path, contentType: record.contentType };
    }
  };
  await Promise.all(Array.from({ length: Math.min(RELAY_UPLOAD_CONCURRENCY, items.length) }, worker));
  return uploaded;
};

const relayContext = (context: RelayedMessage["context"]): CloudTurnContext | undefined => {
  if (!context) return undefined;
  const text = context.text?.trim() ? context.text : undefined;
  if (text && text.length > TURN_CONTEXT_TEXT_MAX_CHARS) {
    throw Object.assign(
      new Error(
        `The pasted text is too long to send on to where Stella runs (${text.length} characters; the limit is ${TURN_CONTEXT_TEXT_MAX_CHARS}).`,
      ),
      { status: 413, retryable: false },
    );
  }
  const display =
    context.display && JSON.stringify(context.display).length <= TURN_CONTEXT_DISPLAY_MAX_CHARS
      ? context.display
      : undefined;
  return text || display ? { ...(text ? { text } : {}), ...(display ? { display } : {}) } : undefined;
};

const promptSeqs = new Map<string, number>();
export const latestPromptSeq = (conversationId: string): number | undefined => promptSeqs.get(conversationId);

/** The erase each chat's copy here has been cleaned for: what a session begun from it may be synced as. */
const erasedEpochs = new Map<string, number>();
export const erasedEpochOf = (conversationId: string): number | undefined => erasedEpochs.get(conversationId);
export const noteErasedEpoch = (conversationId: string, epoch: number): void => {
  erasedEpochs.set(conversationId, epoch);
};

export const cloudJournalFor = (
  session: OpenSession,
  conversationId: string,
): DesktopJournal | undefined => {
  if (conversationId.startsWith("local_")) return undefined;
  const deviceId = session.config.deviceId;
  let liveFrames: Promise<void> = Promise.resolve();
  const liveFrame = (operation: "tool" | "hold", update: { localTurnId: string; leaseToken: string }) => {
    liveFrames = liveFrames
      .then(async () => {
        const auth = ownAuth();
        if (!auth) return;
        const response = await fetch(
          `${auth.baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(conversationId)}/local-turns/${operation}`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${auth.authToken}`, "content-type": "application/json" },
            body: JSON.stringify({ deviceId, ...update }),
            signal: AbortSignal.timeout(LIVE_FRAME_TIMEOUT_MS),
          },
        );
        await response.body?.cancel().catch(() => undefined);
      })
      .catch(() => undefined);
  };
  const runner = () => {
    const current = session.runnerCell.get();
    if (!current) throw new Error("Stella's runtime is restarting.");
    return current;
  };
  const ownAuth = () => inWorkOf(conversationId, () => signInForWork(runner().getStellaSiteAuth()));
  /** Checked again once it is read, so what is kept for the chat never names another account's data. */
  const ownGeneration = async () => {
    ownAuth();
    const generation = await runner().cloudJournal.ownerGeneration(conversationId);
    ownAuth();
    return generation;
  };
  return {
    deviceId,
    start: async () => {
      const window = await runner().cloudJournal.history(conversationId);
      return {
        contextStartSeq: window.contextStartSeq,
        ...(window.contextEndSeq < 0 ? { empty: true as const } : {}),
        ...(window.checkpoint ? { checkpoint: window.checkpoint } : {}),
      };
    },
    publishCheckpoint: async ({ summary, firstKept, erasedEpoch }) => {
      const expectedOwnerGeneration = await ownGeneration();
      const auth = ownAuth();
      if (!auth) throw new Error("Sign in to sync this conversation.");
      const body: JournalCheckpointPublish = {
        expectedOwnerGeneration,
        deviceId,
        summary,
        firstKept,
        ...(erasedEpoch !== undefined ? { erasedEpoch } : {}),
      };
      const response = await fetch(
        `${auth.baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(conversationId)}${JOURNAL_CHECKPOINT_PATH}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${auth.authToken}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        },
      );
      if (response.status >= 500 || response.status === 401 || response.status === 429) {
        throw new Error(`The conversation's checkpoint was not saved (${response.status}).`);
      }
    },
    read: async (afterSeq) => {
      const auth = ownAuth();
      if (!auth) throw new Error("Sign in to sync this conversation.");
      const response = await fetch(
        `${auth.baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(conversationId)}/history/query`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${auth.authToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            op: "read",
            withErased: true,
            fromSeq: afterSeq + 1,
            toSeq: Number.MAX_SAFE_INTEGER,
          }),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        },
      );
      noteServerDate(response);
      throwIfGone(response, "The conversation's history did not load");
      const body = (await response.json().catch(() => null)) as {
        records?: JournalReadRecord[];
        complete?: boolean;
        erased?: unknown;
        error?: string;
      } | null;
      if (!response.ok || !body) {
        throw new Error(body?.error ?? `The conversation's history did not load (${response.status}).`);
      }
      const erased = parseJournalErased(body.erased);
      return { records: body.records ?? [], complete: body.complete !== false, ...(erased ? { erased } : {}) };
    },
    image: async (ref) => {
      const auth = ownAuth();
      if (!auth) throw new Error("Sign in to sync this conversation.");
      const response = await fetch(
        `${auth.baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(conversationId)}/history/query`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${auth.authToken}`, "content-type": "application/json" },
          body: JSON.stringify({ op: HISTORY_IMAGE_OP, ref }),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        },
      );
      throwIfGone(response, "The conversation's image did not load");
      const body = (await response.json().catch(() => null)) as (Partial<HistoryImageResponse> & { error?: string }) | null;
      if (response.ok && body && "image" in body && body.image) return body.image;
      if (response.ok && body && "missing" in body && body.missing) return "missing";
      // A cloud from before image reads refuses the op itself; the reference stays as it is.
      if (response.status === 400 && /history query op must be/u.test(body?.error ?? "")) return "unsupported";
      throw new Error(body?.error ?? `The conversation's image did not load (${response.status}).`);
    },
    usageLimitHolds: async () => {
      const auth = ownAuth();
      if (!auth) throw new Error("Sign in to sync this conversation.");
      const response = await fetch(
        `${auth.baseUrl.replace(/\/+$/, "")}/conversations/${encodeURIComponent(conversationId)}/history/query`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${auth.authToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ op: "usageLimitHolds" }),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        },
      );
      throwIfGone(response, "The conversation's held work did not load");
      const body = (await response.json().catch(() => null)) as {
        holds?: import("@stella/contracts/claude-usage-limit").UsageLimitHold[];
        error?: string;
      } | null;
      if (!response.ok || !body) {
        throw new Error(body?.error ?? `The conversation's held work did not load (${response.status}).`);
      }
      return body.holds ?? [];
    },
    ownTurn: (turnId) =>
      turnId.startsWith(`desktop:${deviceId}:pi:`) ||
      turnId.startsWith(`voice:${deviceId}:pi:`),
    begin: async (turn) => {
      const ownerGeneration =
        turn.ownerGeneration ?? (await ownGeneration());
      const ack = await runner().cloudJournal.begin({
        conversationId,
        ownerGeneration,
        localTurnId: turn.localTurnId,
        clientMsgId: turn.clientMsgId,
        userMessageJson: turn.userMessageJson,
        ...(turn.hidden ? { hidden: true } : {}),
        ...(turn.adopt ? { adoptExisting: true } : {}),
        ...(turn.onLeaseLost ? { onLeaseLost: turn.onLeaseLost } : {}),
      });
      const promptSeq = turn.hidden ? undefined : await runner().cloudJournal.promptSeq(conversationId, ack);
      if (promptSeq !== undefined) promptSeqs.set(conversationId, Math.max(promptSeqs.get(conversationId) ?? 0, promptSeq));
      return { leaseToken: ack.leaseToken, ownerGeneration, ...(promptSeq === undefined ? {} : { promptSeq }) };
    },
    finish: async (turn) => {
      const status = await runner().cloudJournal.finish({
        conversationId,
        ownerGeneration: turn.ownerGeneration,
        localTurnId: turn.localTurnId,
        leaseToken: turn.leaseToken,
        records: turn.records,
        phase: turn.phase,
        ...(turn.notice ? { notice: turn.notice } : {}),
        ...(turn.safeguard ? { safeguard: turn.safeguard } : {}),
        ...(turn.onDeliveryFailure ? { onDeliveryFailure: turn.onDeliveryFailure } : {}),
      });
      if (!status.queued) {
        throw new Error(`A turn was too large for the cloud journal (${status.reason}).`);
      }
    },
    finishOutcome: (localTurnId) => runner().cloudJournal.finishOutcome(conversationId, localTurnId),
    relay: async (message) => {
      const { clientMsgId } = message;
      const auth = ownAuth();
      if (!auth) throw new Error("Sign in to send this message on to where Stella runs.");
      let uploads = relayUploads.get(clientMsgId);
      if (!uploads) {
        uploads = uploadRelayed(ownAuth, message);
        relayUploads.set(clientMsgId, uploads);
        uploads.catch(() => relayUploads.delete(clientMsgId));
      }
      const uploaded = await uploads;
      const relayed = relayContext(message.context);
      const post = (limit: number) => {
        const { prompt, attachments, context: carried } = withinAttachmentLimit(
          { prompt: message.prompt, attachments: uploaded.map((upload) => upload.path), context: relayed },
          limit,
        );
        const attachmentsOnly = !prompt && !carried?.text;
        const context = attachmentsOnly ? withAttachmentsOnlyDisplay(carried) : carried;
        const body: CloudTurnStartRequest = {
          protocol: TURN_PLANE_PROTOCOL,
          clientMsgId,
          prompt: prompt || (attachmentsOnly ? ATTACHED_FILES_ONLY_PROMPT : PASTED_TEXT_ONLY_PROMPT),
          ...(attachments.length ? { attachments } : {}),
          ...(context ? { context } : {}),
          lane: "chat",
          source: "desktop",
        };
        return fetch(`${auth.baseUrl.replace(/\/+$/, "")}${turnStartPath(conversationId)}`, {
          method: "POST",
          headers: { authorization: `Bearer ${auth.authToken}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
      };
      const answerOf = async (response: Response) => {
        throwIfGone(response, "Where Stella runs did not take this message");
        const detail = await response.text().catch(() => "");
        let said: { message?: unknown; retryable?: unknown } | undefined;
        try {
          said = (JSON.parse(detail) as { error?: { message?: unknown; retryable?: unknown } }).error;
        } catch {}
        return { detail, said };
      };
      let response = await post(TURN_ATTACHMENTS_MAX);
      let answer = response.ok ? undefined : await answerOf(response);
      const limit = refusedAttachmentLimit(answer?.said?.message);
      if (limit !== null && uploaded.length > limit) {
        response = await post(limit);
        answer = response.ok ? undefined : await answerOf(response);
      }
      if (answer) {
        const { detail, said } = answer;
        const reason = typeof said?.message === "string" && said.message ? said.message : detail.slice(0, 300);
        throw Object.assign(new Error(`Where Stella runs did not take this message (${response.status}): ${reason}`), {
          status: response.status,
          retryable:
            typeof said?.retryable === "boolean"
              ? said.retryable
              : response.status >= 500 || response.status === 408 || response.status === 429,
        });
      }
      relayUploads.delete(clientMsgId);
      await response.body?.cancel().catch(() => undefined);
    },
    tools: (update) => liveFrame("tool", update),
    hold: (update) => liveFrame("hold", update),
    appendHistory: async ({ appendId, records }) => {
      await runner().cloudJournal.append({
        conversationId,
        ownerGeneration: await ownGeneration(),
        appendId,
        records: records.map((record) => ({ kind: "message", ...record })),
        source: "import",
      });
    },
    appendNote: async ({ appendId, payloadJson }) => {
      await runner().cloudJournal.append({
        conversationId,
        ownerGeneration: await ownGeneration(),
        appendId,
        records: [{ kind: "message", role: "user", payloadJson, hidden: true }],
        source: "note",
      });
    },
    appendVoice: async (said) => {
      await runner().cloudJournal.append({
        conversationId,
        ownerGeneration: await ownGeneration(),
        appendId: said.appendId,
        records: [
          {
            kind: "message",
            role: said.role,
            payloadJson: said.payloadJson,
            ...(said.hidden ? { hidden: true } : {}),
          },
        ],
      });
    },
  };
};
