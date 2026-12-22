import { isViewPath, viewIdentityFromPath } from "./paths";
import { parseRemoteConversationId } from "@stella/contracts/p2p";

export type ViewAuthor = { kind: "stella" } | { kind: "task"; agentId: string; title?: string } | { kind: "restore"; from: number };

export type ConversationView = {
  filePath: string;
  slug?: string;
  title?: string;
  source: string;
  kind?: "app" | "view";
  data?: unknown;
  dataAt?: number;
  createdAt: number;
  by?: ViewAuthor;
  problems?: true;
  /** The chat list's shortened copy of a >4 KiB event: `source` and `data` are cut and never stand in for the view. */
  cut?: true;
  /** Authoritative copy from `viewIndex.get` (`open-indexed-view.ts`), never from chat timeline projection. */
  indexed?: true;
};

export function viewResultHasProblems(payload: unknown): boolean {
  const p = record(payload);
  const details = record(p?.details) ?? record(p?.result) ?? p;
  return Array.isArray(details?.problems) && details.problems.length > 0;
}

export const supersedesConversationView = (next: Pick<ConversationView, "createdAt" | "problems">, previous: Pick<ConversationView, "createdAt" | "problems">): boolean =>
  Boolean(next.problems) === Boolean(previous.problems) ? next.createdAt >= previous.createdAt : !next.problems;

export const viewAuthorOf = (details: Record<string, unknown>): ViewAuthor => {
  if (typeof details.restoredFrom === "number" && Number.isFinite(details.restoredFrom)) return { kind: "restore", from: details.restoredFrom };
  if (typeof details.agentId === "string" && details.agentId) {
    return { kind: "task", agentId: details.agentId, ...(typeof details.agentTitle === "string" && details.agentTitle ? { title: details.agentTitle } : {}) };
  }
  return { kind: "stella" };
};

export const viewOwnedBy = (view: { filePath: string; slug?: string }, conversationId: string | null | undefined): boolean => {
  const named = viewIdentityFromPath(view.filePath);
  if (!named) return true;
  if (view.slug !== undefined && view.slug !== named.slug) return false;
  const own = parseRemoteConversationId(conversationId)?.conversationId ?? conversationId;
  return !own || named.conversationId === own;
};

export type ViewToolEvent = {
  type?: string;
  requestId?: string;
  timestamp?: number;
  payload?: unknown;
};

export const VIEW_TOOL = "view";

export const VIEW_CLOCK_SKEW_MS = 5 * 60_000;

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The chat list keeps >4 KiB tool events shortened (`768` chars + `"…"`, lists cut to `10`, or `detailOmitted`) until full detail loads. */
export const isCutViewToolEvent = (event: ViewToolEvent): boolean => {
  const payload = record(event.payload);
  if (!payload) return false;
  if (payload.detailOmitted === true) return true;
  return record(payload.__stellaEagerProjection)?.truncated === true;
};

export type ViewToolCall = { args: Record<string, unknown> | null; cut: boolean };

export function viewToolCallArgs(event: ViewToolEvent): Record<string, unknown> | null {
  if (event.type !== "tool_request") return null;
  const payload = record(event.payload);
  return payload && !isCutViewToolEvent(event) && payload.toolName === VIEW_TOOL ? record(payload.args) : null;
}

export function viewToolCall(event: ViewToolEvent): ViewToolCall | null {
  if (event.type !== "tool_request") return null;
  const payload = record(event.payload);
  if (!payload) return null;
  const cut = isCutViewToolEvent(event);
  if (payload.toolName === VIEW_TOOL) return { args: record(payload.args), cut };
  if (cut && payload.detailOmitted === true) return { args: null, cut: true };
  return null;
}

export function viewFromToolEvent(
  event: ViewToolEvent,
  callOrRequest?: ViewToolCall | Record<string, unknown> | null,
): (Omit<ConversationView, "data"> & { data?: unknown; hasData: boolean }) | null {
  if (event.type !== "tool_result") return null;
  const payload = record(event.payload);
  if (!payload || payload.toolName !== VIEW_TOOL || payload.error) return null;
  const isRequestWrapper = Boolean(callOrRequest && typeof callOrRequest === "object" && "cut" in callOrRequest && typeof (callOrRequest as ViewToolCall).cut === "boolean" && "args" in callOrRequest);
  const call = isRequestWrapper ? (callOrRequest as ViewToolCall).args : (callOrRequest as Record<string, unknown> | null | undefined);
  const cut = (isRequestWrapper && (callOrRequest as ViewToolCall).cut) || isCutViewToolEvent(event);
  const details = record(payload.details) ?? record(payload.result) ?? payload;
  const filePath = typeof details.filePath === "string" ? details.filePath : "";
  if (!filePath || !isViewPath(filePath)) return null;
  const rawSource = typeof call?.source === "string" ? call.source : typeof details.source === "string" ? details.source : "";
  // When `tool_request` was cut to `detailOmitted: true`, `rawSource` may be empty; keep a `cut: true` stub so `kind`, `viewId`, and `conversationOf` still bind.
  if (!rawSource && !cut) return null;
  const from = call && "data" in call ? call : details;
  const kind = call?.kind ?? details.kind;
  const stamped = typeof event.timestamp === "number" && Number.isFinite(event.timestamp) ? event.timestamp : null;
  const claimed = typeof details.createdAt === "number" && Number.isFinite(details.createdAt) ? details.createdAt : null;
  const createdAt = Math.max(0, claimed === null ? (stamped ?? 0) : stamped === null ? claimed : Math.min(claimed, stamped + VIEW_CLOCK_SKEW_MS));
  return {
    filePath,
    source: rawSource,
    createdAt,
    by: viewAuthorOf(details),
    ...(cut ? { cut: true as const } : {}),
    ...(!cut && details.indexed === true ? { indexed: true as const } : {}),
    ...(kind === "app" || kind === "view" ? { kind } : {}),
    ...(typeof details.slug === "string" ? { slug: details.slug } : {}),
    ...(typeof details.title === "string" ? { title: details.title } : typeof call?.title === "string" ? { title: call.title } : {}),
    hasData: !cut && "data" in from,
    ...(!cut && "data" in from ? { data: from.data } : {}),
  };
}

export function latestConversationViews(events: Iterable<ViewToolEvent>, into = new Map<string, ConversationView>()): Map<string, ConversationView> {
  const calls = new Map<string, ViewToolCall>();
  for (const event of events) {
    const call = viewToolCall(event);
    if (call) {
      if (event.requestId) calls.set(event.requestId, call);
      continue;
    }
    const found = viewFromToolEvent(event, event.requestId ? calls.get(event.requestId) : null);
    if (!found) continue;
    const view = viewResultHasProblems(event.payload) ? { ...found, problems: true as const } : found;
    const held = into.get(view.filePath);
    if (view.cut && held && !held.cut) {
      if (view.kind && !held.kind) held.kind = view.kind;
      continue;
    }
    const previous = held?.cut && !view.cut ? undefined : held;
    if (previous && !supersedesConversationView(view, previous)) {
      if (!view.cut && !view.problems && view.hasData && previous.data === undefined) {
        previous.data = view.data;
        previous.dataAt = view.createdAt;
      }
      continue;
    }
    const { hasData, ...rest } = view;
    into.set(view.filePath, {
      ...rest,
      ...(rest.kind === undefined && held?.kind ? { kind: held.kind } : {}),
      ...(!view.cut && hasData
        ? { data: view.data, dataAt: view.createdAt }
        : !view.cut && previous && previous.data !== undefined
          ? { data: previous.data, ...(previous.dataAt !== undefined ? { dataAt: previous.dataAt } : {}) }
          : {}),
    });
  }
  return into;
}