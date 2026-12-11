import { steadyNow } from "@stella/contracts/server-clock";
import { BrowserWindow } from "../../host/platform/index.ts";
import type {
  CompanionAttachments,
  CompanionDragMove,
  CompanionPanelStatus,
  CompanionSendRequest,
  CompanionState,
  CompanionVisibility,
} from "@stella/contracts/desktop/companion";
import type { CompanionWindowController } from "../windows/companion-window.js";
import { notifyFromWindow, subscribe, type Caller } from "./define.js";
import {
  companionActivity,
  companionLayout,
  companionSendRequested,
  companionSetExpanded,
  companionState,
  companionVisibleChanged,
} from "./events.js";

type WindowManagerLike = {
  getFullWindow: () => BrowserWindow | null;
  ensureFullWindow: () => BrowserWindow;
};

export type CompanionApiOptions = {
  getCompanionController: () => CompanionWindowController | null;
  windowManager: WindowManagerLike;
};

type PendingRequest = {
  payload: CompanionSendRequest;
};

const MAX_PENDING_REQUESTS = 8;

const nonEmptyArray = <T>(value: unknown): T[] | undefined =>
  Array.isArray(value) && value.length > 0 ? (value as T[]) : undefined;

const sanitizeAttachments = (
  value: CompanionAttachments | undefined,
): CompanionAttachments | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const files = nonEmptyArray<NonNullable<CompanionAttachments["files"]>[number]>(
    value.files,
  )?.filter(
    (file) => typeof file?.dataUrl === "string" && typeof file.name === "string",
  );
  const regionScreenshots = nonEmptyArray<
    NonNullable<CompanionAttachments["regionScreenshots"]>[number]
  >(value.regionScreenshots)?.filter(
    (shot) => typeof shot?.dataUrl === "string",
  );
  const pastedTexts = nonEmptyArray<string>(value.pastedTexts)?.filter(
    (text) => typeof text === "string" && text.length > 0,
  );
  const attachments: CompanionAttachments = {
    ...(files?.length ? { files } : {}),
    ...(regionScreenshots?.length ? { regionScreenshots } : {}),
    ...(pastedTexts?.length ? { pastedTexts } : {}),
  };
  return Object.keys(attachments).length > 0 ? attachments : undefined;
};
const PENDING_REQUEST_TTL_MS = 20_000;

export const broadcastCompanionVisibility = (visible: boolean): void => {
  companionVisibleChanged.broadcast(BrowserWindow.getAllWindows(), { visible });
};

export const createCompanionApi = (options: CompanionApiOptions) => {
  const { windowManager } = options;
  const readyBrains = new Set<number>();
  let pending: Array<PendingRequest & { at: number }> = [];

  const fullWindowBrain = (): BrowserWindow | null => {
    const win = windowManager.getFullWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  const flushPending = (win: BrowserWindow) => {
    const now = steadyNow();
    const queue = pending;
    pending = [];
    for (const request of queue) {
      if (now - request.at > PENDING_REQUEST_TTL_MS) continue;
      companionSendRequested.send(win.webContents, request.payload);
    }
  };

  const dispatchToBrain = (request: PendingRequest) => {
    let win = fullWindowBrain();
    if (!win) {
      win = windowManager.ensureFullWindow();
    }
    if (readyBrains.has(win.webContents.id)) {
      companionSendRequested.send(win.webContents, request.payload);
      return;
    }
    pending.push({ ...request, at: steadyNow() });
    if (pending.length > MAX_PENDING_REQUESTS) {
      pending = pending.slice(-MAX_PENDING_REQUESTS);
    }
  };

  // The companion's own windows (its mark and panel) report to their controller; a call from
  // any other window, or while there's no live companion, does nothing.
  const toController =
    <A extends unknown[]>(
      handle: (controller: CompanionWindowController, caller: Caller, ...args: A) => void,
    ) =>
    (caller: Caller, ...args: A) => {
      const controller = options.getCompanionController();
      if (controller?.isLive()) handle(controller, caller, ...args);
    };

  return {
    companion: {
      hello: notifyFromWindow(toController((c, caller) => c.handleHello(caller))),
      onLayout: subscribe(companionLayout),
      setHovered: notifyFromWindow(
        toController((c, caller, hovered: boolean) => c.handleHover(caller, hovered)),
      ),
      reportPanelStatus: notifyFromWindow(
        toController((c, caller, status: CompanionPanelStatus) =>
          c.handlePanelStatus(caller, status),
        ),
      ),
      onActivity: subscribe(companionActivity),
      toggleExpanded: notifyFromWindow(
        toController((c, caller) => c.handleToggleExpanded(caller)),
      ),
      onSetExpanded: subscribe(companionSetExpanded),
      dragStart: notifyFromWindow(
        toController((c, caller, cursor: CompanionDragMove) => c.handleDragStart(caller, cursor)),
      ),
      dragMove: notifyFromWindow(
        toController((c, caller, cursor: CompanionDragMove) => c.handleDragMove(caller, cursor)),
      ),
      dragEnd: notifyFromWindow(toController((c, caller) => c.handleDragEnd(caller))),
      focus: notifyFromWindow(toController((c, caller) => c.handleFocus(caller))),
      openMain: notifyFromWindow(toController((c, caller) => c.handleOpenMain(caller))),
      showContextMenu: notifyFromWindow(
        toController((c, caller) => c.handleShowContextMenu(caller)),
      ),
      send: notifyFromWindow((caller, payload: CompanionSendRequest) => {
        const controller = options.getCompanionController();
        if (!controller?.isSender(caller.sender)) return;
        const text = typeof payload?.text === "string" ? payload.text.trim() : "";
        const attachments = sanitizeAttachments(payload?.attachments);
        if (!text && !attachments) return;
        dispatchToBrain({
          payload: { text, ...(attachments ? { attachments } : {}) },
        });
      }),
      getState: (): CompanionState | null =>
        options.getCompanionController()?.getState() ?? null,
      onState: subscribe(companionState),
      publishState: notifyFromWindow((caller, state: CompanionState) => {
        const controller = options.getCompanionController();
        if (controller?.isSender(caller.sender)) return;
        if (!state || typeof state !== "object") return;
        const win = fullWindowBrain();
        if (win && win.webContents.id === caller.sender.id) {
          const firstPublish = !readyBrains.has(caller.sender.id);
          readyBrains.add(caller.sender.id);
          if (firstPublish) {
            const senderId = caller.sender.id;
            caller.sender.once("destroyed", () => readyBrains.delete(senderId));
          }
          if (firstPublish && pending.length > 0) flushPending(win);
        }
        controller?.setState(state);
      }),
      onSendRequested: subscribe(companionSendRequested),
      getVisible: (): CompanionVisibility => ({
        visible: options.getCompanionController()?.isVisible() ?? false,
      }),
      setVisible: async (visible: boolean): Promise<CompanionVisibility> => {
        const controller = options.getCompanionController();
        if (!controller) return { visible: false };
        if (visible === true) {
          await controller.show({ focus: false });
        } else {
          controller.hide();
        }
        return { visible: controller.isVisible() };
      },
      onVisibleChanged: subscribe(companionVisibleChanged),
    },
  };
};
