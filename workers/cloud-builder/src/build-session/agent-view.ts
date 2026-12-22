import { cloudViewLinks } from "../publish-cloud-files.js";
import type { RpcResponse } from "@stella/contracts/backend/protocol";
import type { CloudViewDataResponse, CloudViewLookupResponse, CloudViewRemoveResponse, CloudViewResponse, CloudViewSavedResponse, CloudViewShotResponse } from "@stella/executor-cloud/cloud-view-protocol";
import { viewIndexId, type IndexedViewSource, type RemovedViewResult, type ViewIndexSetDataResult } from "@stella/contracts/backend/view-index";
import { ownerGateStub } from "../rpc-release.js";
import { renderCloudViewShot } from "../cloud-view-shot.js";
import type { ViewSaved } from "@stella/contracts/backend/view-storage";
import type { TurnRequest } from "./shared/types.js";

const reply = (body: CloudViewResponse | CloudViewDataResponse | CloudViewLookupResponse | CloudViewRemoveResponse | CloudViewSavedResponse | CloudViewShotResponse) => Response.json(body, { headers: { "cache-control": "no-store" } });

export const serveAgentViewRequest = async (
  env: Pick<Cloudflare.Env, "OWNER_GATES"> & Partial<Pick<Cloudflare.Env, "BROWSER_GATEWAY">> & { CANVAS_SHARE_BASE_URL?: string },
  turn: Pick<TurnRequest, "ownerId" | "ownerGeneration" | "conversationId" | "originConversationId" | "threadId" | "description" | "agentRole">,
  body: Record<string, unknown>,
  remember: (paths: Set<string>) => Promise<void>,
): Promise<Response> => {
  if (turn.agentRole === "orchestrator" || !turn.threadId) return reply({ ok: false, error: "Only a task posts views this way." });
  const conversationId = turn.conversationId ?? turn.originConversationId;
  if (!conversationId) return reply({ ok: false, error: "This task has no chat to show the view in." });
  if (body.shot === true) {
    if (typeof body.title !== "string" || typeof body.source !== "string" || !body.source) return reply({ ok: false, error: "shot needs a title and source." });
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
  if (body.remove === true) {
    if (typeof body.slug !== "string" || !body.slug) return reply({ ok: false, error: "remove needs a slug." });
    const removed = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
      name: "viewIndex.removeView",
      args: { conversationId, slug: body.slug },
      ownerGeneration: turn.ownerGeneration,
    })) as RpcResponse<RemovedViewResult>;
    if (!removed.ok) return reply({ ok: false, error: removed.error.message });
    return reply({ ok: true, removed: removed.value });
  }
  if (body.saved === true) {
    if (typeof body.slug !== "string" || !body.slug) return reply({ ok: false, error: "saved needs a slug." });
    const saved = (await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
      name: "viewStorage.saved",
      args: { conversationId, slug: body.slug, ...(body.changes !== undefined ? { changes: body.changes } : {}) },
      ownerGeneration: turn.ownerGeneration,
    })) as RpcResponse<ViewSaved>;
    if (!saved.ok) return reply({ ok: false, error: saved.error.message });
    return reply({ ok: true, saved: saved.value });
  }  const source = typeof body.source === "string" ? body.source : "";
  // A task sends the result of an edit, not an edit list. Do not register
  // references that were merely inherited from a previous or imported View.
  let prior: IndexedViewSource | null = null;
  const dataJson = body.dataOnly === true ? undefined : JSON.stringify(body.data);
  if ((source.includes("/workspace/world/") || dataJson?.includes("/workspace/world/")) && typeof body.slug === "string") {
    const found = await ownerGateStub(env.OWNER_GATES, turn.ownerId).ownerInternal({
      name: "viewIndex.get", args: { id: viewIndexId(conversationId, body.slug) }, ownerGeneration: turn.ownerGeneration,
    }) as RpcResponse<IndexedViewSource | null>;
    if (!found.ok) return reply({ ok: false, error: found.error.message });
    prior = found.value;
  }
  const inherited = prior && dataJson && dataJson === JSON.stringify(prior.data);
  const links = await cloudViewLinks(
    { conversationId, threadId: turn.threadId }, source, inherited ? undefined : body.data,
    prior ? (start, end) => !prior.source.includes(source.slice(start, end)) : undefined,
  );
  if (links.paths.size) await remember(links.paths);
  body = { ...body, source: links.source, data: inherited ? body.data : links.data };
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
