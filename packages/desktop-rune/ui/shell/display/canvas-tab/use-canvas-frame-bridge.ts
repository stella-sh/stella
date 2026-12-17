import type { DocumentAssets } from "@/features/cloud/document-assets";
import { openReplyFile } from "@/features/chat/lib/open-reply-file";
import { useCallback, useEffect, useRef } from "react";
import { cleanCanvasActionFields, isCanvasBridgeAction, type CanvasAction, type CanvasActionEvent } from "@stella/contracts/canvas-actions";
import { resolveCanvasLink, type CanvasDocumentLocation, type CanvasLink } from "@stella/contracts/canvas-links";
import { sendCanvasActionToChat, type CanvasActionOutcome, type CanvasIdentity } from "@/shell/display/canvas-tab/use-canvas-actions";
import { openCanvasLink } from "@/shell/display/canvas-tab/open-canvas-link";
import { onPhone } from "@/shell/phone";
import { useViewerWindow } from "@/shell/workspace-stage/viewer-item-context";
import type { CanvasFrameHost } from "./CanvasFrame";

const OPENS_IN_STELLA: ReadonlySet<CanvasLink["kind"]> = new Set(["web", "drive", "device"]);

/**
 * Whether a message the page posted lacks the user's own gesture, so it may not act for them.
 * The phone's web view says per message (`activated`: a tap or key in the page in the last few
 * seconds); in a browser the page is an iframe, whose activation is its host window's too. On the
 * phone a message without one is refused: its JS window has no `userActivation` to fall back on.
 */
const activationLapsed = (viewerWindow: Window, activated: boolean | undefined): boolean => {
  if (activated !== undefined) return !activated;
  const activation = (viewerWindow.navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
  if (activation) return !activation.isActive;
  return onPhone();
};

export function useCanvasActions(args: {
  actions: readonly CanvasAction[] | undefined;
  identity: CanvasIdentity;
  data?: unknown;
  onAction?: (event: CanvasActionEvent) => Promise<CanvasActionOutcome | undefined> | CanvasActionOutcome | undefined;
}): { onFrameLoad: (host: CanvasFrameHost) => void } {
  const portRef = useRef<{ post: (data: unknown) => void; close: () => void } | null>(null);
  const viewerWindow = useViewerWindow();
  const latest = useRef({ ...args, viewerWindow });
  latest.current = { ...args, viewerWindow };

  const post = useCallback((message: unknown) => portRef.current?.post(message), []);

  const handle = useCallback(
    async (message: unknown, activated: boolean | undefined) => {
      if (!isCanvasBridgeAction(message)) return;
      const { actions, identity, onAction, viewerWindow } = latest.current;
      const declared = actions?.find((action) => action.id === message.id);
      if (!declared || activationLapsed(viewerWindow, activated)) {
        if (!declared) console.warn(`Stella canvas: "${message.id}" is not one of this canvas's declared actions.`);
        post({ type: "state", id: message.id, state: "refused" });
        return;
      }
      const fields = cleanCanvasActionFields(message.fields);
      const event: CanvasActionEvent = { canvas: identity.canvas, title: identity.title, id: declared.id, label: declared.label, ...(fields ? { fields } : {}) };
      let outcome: CanvasActionOutcome;
      try {
        outcome = (onAction ? await onAction(event) : undefined) ?? ((await sendCanvasActionToChat(event)) ? "sent" : "failed");
      } catch {
        outcome = "failed";
      }
      post({ type: "state", id: declared.id, state: outcome });
    },
    [post],
  );

  const onFrameLoad = useCallback(
    (host: CanvasFrameHost) => {
      portRef.current?.close();
      portRef.current = host.openPort((data, activated) => void handle(data, activated));
      if (latest.current.data !== undefined) post({ type: "data", data: latest.current.data });
    },
    [handle, post],
  );

  useEffect(() => {
    if (args.data !== undefined) post({ type: "data", data: args.data });
  }, [args.data, post]);

  useEffect(
    () => () => {
      portRef.current?.close();
      portRef.current = null;
    },
    [],
  );

  return { onFrameLoad };
}


export function useCanvasLinks(
  location: CanvasDocumentLocation | null,
  /** A page in a paired computer's own Drive: its links open that computer's files. */
  owner: string | null = null,
  assets?: DocumentAssets | null,
): (data: { type?: unknown; [key: string]: unknown }, host: CanvasFrameHost, activated: boolean | undefined) => void {
  const viewerWindow = useViewerWindow();
  const locationRef = useRef(location);
  locationRef.current = location;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  return useCallback(
    (data, host, activated) => {
      const href = data.type === "stella:canvas-link" && typeof data.href === "string" ? data.href : data.type === "stella:canvas-open-external" && typeof data.url === "string" ? data.url : null;
      if (href === null || activationLapsed(viewerWindow, activated)) return;
      const link = resolveCanvasLink(href, locationRef.current);
      if (assets !== undefined) {
        const path = assets?.link(href);
        if (path) return void openReplyFile(path);
        if (link.kind === "drive" || link.kind === "device") return;
      }
      if (link.kind === "fragment") {
        host.post({ type: "stella:canvas-scroll", fragment: link.fragment });
        return;
      }
      openCanvasLink(link, ownerRef.current);
      if (viewerWindow !== window && OPENS_IN_STELLA.has(link.kind)) window.desktop?.window?.show?.();
    },
    [viewerWindow, assets],
  );
}
