import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { CloudViewDataResponse, CloudViewLookupResponse, CloudViewResponse, CloudViewShotResponse } from "@stella/executor-cloud/cloud-view-protocol";
import { viewIndexId, type IndexedViewSource, type ViewIndexSetDataResult } from "@stella/contracts/backend/view-index";
import { ownerGateStub } from "../rpc-release.js";
import { renderCloudViewShot } from "../cloud-view-shot.js";
import type { TurnRequest } from "./shared/types.js";

const reply = (body: CloudViewResponse | CloudViewDataResponse | CloudViewLookupResponse | CloudViewShotResponse) => Response.json(body, { headers: { "cache-control": "no-store" } });

/** A cloud task's view, put into the chat it works for (`conversations.publishView`). */
export const serveAgentViewRequest = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES"> & Partial<Pick<Cloudflare.Env, "BROWSER_GATEWAY">> & { CANVAS_SHARE_BASE_URL?: string },
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "conversationId" | "originConversationId" | "threadId" | "description" | "agentRole">,
  body: Record<string, unknown>,
): Promise<Response> => {
  if (turn.agentRole === "orchestrator" || !turn.threadId) return reply({ ok: false, error: "Only a task posts views this way." });
  const conversationId = turn.conversationId ?? turn.originConversationId;
  if (!conversationId) return reply({ ok: false, error: "This task has no chat to show the view in." });
  // A picture of the view as the task would save it: its sandbox draws nothing, the cloud browser does.
  if (body.shot === true) {
    if (typeof body.title !== "string" || typeof body.source !== "string" || !body.source) return reply({ ok: false, error: "shot needs a title and source." });
    // Without new data it draws with the data the view already has, which the save keeps.
    let data: { data?: unknown } = body.data !== undefined ? { data: body.data } : {};
    if (body.data === undefined && typeof body.slug === "string" && body.slug) {
      const found = (await ownerGateStub(env.OWNER_GATES, turn.ownerId)
        .ownerInternal({ name: "viewIndex.get", args: { id: viewIndexId(conversationId, body.slug) }, ownerGeneration: turn.ownerGeneration })
        .catch(() => null)) as RpcResponse<IndexedViewSource | null> | null;
      if (found?.ok && found.value?.data !== undefined) data = { data: found.value.data };
    }
    const outcome = await renderCloudViewShot(env, turn.ownerId, { title: body.title, source: body.source, ...data });
    return reply({ ok: true, ...outcome });
  }
  // A view's newest version, wherever it was made, for the task's edits to it.
  if (body.lookup === true) {
    if (typeof body.slug !== "string" || !body.slug) return reply({ ok: false, error: "lookup needs a slug." });
    const found = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
      name: "viewIndex.get",
      args: { id: viewIndexId(conversationId, body.slug) },
      ownerGeneration: turn.ownerGeneration,
    })) as RpcResponse<IndexedViewSource | null>;
    if (!found.ok) return reply({ ok: false, error: found.error.message });
    return reply({ ok: true, view: found.value });
  }
  // New data alone for a view that exists: the view's live data on every device, no new version.
  if (body.dataOnly === true) {
    const updated = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
      name: "viewIndex.setData",
      args: { conversationId, slug: body.slug, data: body.data, createdAt: body.createdAt },
      ownerGeneration: turn.ownerGeneration,
    })) as RpcResponse<ViewIndexSetDataResult>;
    if (!updated.ok) return reply({ ok: false, error: updated.error.message });
    return reply({ ok: true, updated: updated.value.updated, title: updated.value.title, filePath: updated.value.filePath, dataAt: updated.value.dataAt });
  }
  const response = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
    name: "conversations.publishView",
    args: {
      conversationId,
      agentId: turn.threadId,
      ...(turn.description ? { agentTitle: turn.description.slice(0, 200) } : {}),
      filePath: body.filePath,
      slug: body.slug,
      title: body.title,
      source: body.source,
      ...(body.data !== undefined ? { data: body.data } : {}),
      createdAt: body.createdAt,
      ...(body.kind !== undefined ? { kind: body.kind } : {}),
    },
    ownerGeneration: turn.ownerGeneration,
  })) as RpcResponse<{ posted: boolean }>;
  if (!response.ok) return reply({ ok: false, error: response.error.message });
  return reply({ ok: true, posted: response.value.posted });
};
