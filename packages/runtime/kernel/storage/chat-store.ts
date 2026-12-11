import { SessionStore } from "@stella/node-shared/storage/session-store.js";
import {
  eventTextFromPayload,
  parseJsonRecord,
  requireConversationId,
} from "@stella/node-shared/storage/shared.js";

export type LegacyLocalLogMessage = {
  id: string;
  seq: number;
  role: "user" | "assistant";
  text: string;
  timestamp: number;
};

const READ_LEGACY_FAST_SQL = `SELECT id, seq, created_at AS timestamp, type,
         COALESCE(json_extract(payload, '$.contextText'), json_extract(payload, '$.text')) AS text,
         json_extract(payload, '$.metadata.writer') AS writer
  FROM entry
  WHERE conversation_id = ?
    AND seq > ?
    AND type IN ('user_message', 'assistant_message')
    AND visible = 1
  ORDER BY seq ASC
  LIMIT ?`;

const READ_LEGACY_FALLBACK_SQL = `SELECT id, seq, created_at AS timestamp, type, payload AS payloadJson
  FROM entry
  WHERE conversation_id = ?
    AND seq > ?
    AND type IN ('user_message', 'assistant_message')
    AND visible = 1
  ORDER BY seq ASC
  LIMIT ?`;

const READ_LEGACY_TAIL_FAST_SQL = `SELECT id, seq, created_at AS timestamp, type,
         COALESCE(json_extract(payload, '$.contextText'), json_extract(payload, '$.text')) AS text,
         json_extract(payload, '$.metadata.writer') AS writer
  FROM entry
  WHERE conversation_id = ?
    AND seq > ?
    AND type IN ('user_message', 'assistant_message')
    AND visible = 1
  ORDER BY seq DESC
  LIMIT ?`;

const READ_LEGACY_TAIL_FALLBACK_SQL = `SELECT id, seq, created_at AS timestamp, type, payload AS payloadJson
  FROM entry
  WHERE conversation_id = ?
    AND seq > ?
    AND type IN ('user_message', 'assistant_message')
    AND visible = 1
  ORDER BY seq DESC
  LIMIT ?`;

export class ChatStore extends SessionStore {
  readLegacyLocalLogMessages(
    conversationId: string,
    afterSeq: number,
    limit: number,
    excludeIdPrefix: string,
    excludeWriter: string,
  ): {
    messages: LegacyLocalLogMessage[];
    throughSeq: number;
    complete: boolean;
  } {
    const id = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(limit));
    try {
      const rows = this.db.statements
        .prepare(READ_LEGACY_FAST_SQL)
        .all(id, afterSeq, normalizedLimit) as Array<{
        id: string;
        seq: number;
        timestamp: number;
        type: string;
        text: unknown;
        writer: unknown;
      }>;
      const messages: LegacyLocalLogMessage[] = [];
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row.id.startsWith(excludeIdPrefix) || row.writer === excludeWriter) continue;
        if (typeof row.text !== "string") continue;
        const text = row.text.trim();
        if (!text) continue;
        messages.push({
          id: row.id,
          seq: row.seq,
          role: row.type === "user_message" ? "user" : "assistant",
          text,
          timestamp: row.timestamp,
        });
      }
      return {
        messages,
        throughSeq: rows.length > 0 ? rows[rows.length - 1]!.seq : afterSeq,
        complete: rows.length < normalizedLimit,
      };
    } catch {
      const rows = this.db.statements
        .prepare(READ_LEGACY_FALLBACK_SQL)
        .all(id, afterSeq, normalizedLimit) as Array<{
        id: string;
        seq: number;
        timestamp: number;
        type: string;
        payloadJson: string | null;
      }>;
      const messages: LegacyLocalLogMessage[] = [];
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]!;
        if (row.id.startsWith(excludeIdPrefix)) continue;
        const payload = parseJsonRecord(row.payloadJson);
        const metadata = payload?.metadata;
        if (
          metadata &&
          typeof metadata === "object" &&
          (metadata as { writer?: unknown }).writer === excludeWriter
        ) {
          continue;
        }
        const text = eventTextFromPayload(payload);
        if (!text) continue;
        messages.push({
          id: row.id,
          seq: row.seq,
          role: row.type === "user_message" ? "user" : "assistant",
          text,
          timestamp: row.timestamp,
        });
      }
      return {
        messages,
        throughSeq: rows.length > 0 ? rows[rows.length - 1]!.seq : afterSeq,
        complete: rows.length < normalizedLimit,
      };
    }
  }

  readLegacyLocalLogTail(
    conversationId: string,
    afterSeq: number,
    limit: number,
    excludeIdPrefix: string,
    excludeWriter: string,
  ): {
    messages: LegacyLocalLogMessage[];
    throughSeq: number;
    hasOlder: boolean;
  } {
    const id = requireConversationId(conversationId);
    const normalizedLimit = Math.max(1, Math.floor(limit));
    const fetchLimit = normalizedLimit + 1;
    try {
      const rows = this.db.statements
        .prepare(READ_LEGACY_TAIL_FAST_SQL)
        .all(id, afterSeq, fetchLimit) as Array<{
        id: string;
        seq: number;
        timestamp: number;
        type: string;
        text: unknown;
        writer: unknown;
      }>;
      const hasOlder = rows.length > normalizedLimit;
      const end = hasOlder ? normalizedLimit : rows.length;
      const messages: LegacyLocalLogMessage[] = [];
      for (let i = end - 1; i >= 0; i -= 1) {
        const row = rows[i]!;
        if (row.id.startsWith(excludeIdPrefix) || row.writer === excludeWriter) continue;
        if (typeof row.text !== "string") continue;
        const text = row.text.trim();
        if (!text) continue;
        messages.push({
          id: row.id,
          seq: row.seq,
          role: row.type === "user_message" ? "user" : "assistant",
          text,
          timestamp: row.timestamp,
        });
      }
      return {
        messages,
        throughSeq: rows.length > 0 ? rows[0]!.seq : afterSeq,
        hasOlder,
      };
    } catch {
      const rows = this.db.statements
        .prepare(READ_LEGACY_TAIL_FALLBACK_SQL)
        .all(id, afterSeq, fetchLimit) as Array<{
        id: string;
        seq: number;
        timestamp: number;
        type: string;
        payloadJson: string | null;
      }>;
      const hasOlder = rows.length > normalizedLimit;
      const end = hasOlder ? normalizedLimit : rows.length;
      const messages: LegacyLocalLogMessage[] = [];
      for (let i = end - 1; i >= 0; i -= 1) {
        const row = rows[i]!;
        if (row.id.startsWith(excludeIdPrefix)) continue;
        const payload = parseJsonRecord(row.payloadJson);
        const metadata = payload?.metadata;
        if (
          metadata &&
          typeof metadata === "object" &&
          (metadata as { writer?: unknown }).writer === excludeWriter
        ) {
          continue;
        }
        const text = eventTextFromPayload(payload).trim();
        if (!text) continue;
        messages.push({
          id: row.id,
          seq: row.seq,
          role: row.type === "user_message" ? "user" : "assistant",
          text,
          timestamp: row.timestamp,
        });
      }
      return {
        messages,
        throughSeq: rows.length > 0 ? rows[0]!.seq : afterSeq,
        hasOlder,
      };
    }
  }
}
