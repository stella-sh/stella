/// <reference path="../../js/natives.d.ts" />
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useChatComposer } from "@/context/use-chat-runtime";
import { browserAttachmentUploads, currentBrowserAttachmentOwner } from "@/features/cloud/browser-chat-attachments";
import { platformCapabilities } from "@/platform/capabilities";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import { useT } from "@/shared/i18n";
import type { ChatContext } from "@/shared/types/desktop";
import { attachPathsToContext, fileFromPath } from "../../../desktop-rune/ui/chat/attach-paths";
import { APP_TRACKING } from "../../../desktop-rune/ui/kit/compat";
import { Icon, Icons } from "../../../desktop-rune/ui/kit";
import { radius, useTokens } from "../../../desktop-rune/ui/theme";
import { isPhoneApp, onPhoneEvent, phoneRequest } from "../native/app";
import { phoneNav } from "./nav";

// What was shared to Stella from another app's share sheet (ios/Extensions/StellaShareExtension),
// put in the composer as a draft, as the React Native app 1.0.49 did: the text after what's
// already typed, the images as attachments, and the Chat tab brought up. The app keeps a share
// in its App Group until a composer has taken it (ios/StellaRune/ShareInbox.swift): `share.take`
// answers one without deleting it, and `share.ack` deletes it only once it's in the composer, so
// a share made while signed out, or one taken as the chat went away, waits for the next composer.
// It's asked for when the composer mounts, when the app comes to the front, and when the
// extension opens the app (`phone.share`).
// A share goes in whole or not at all: one whose files the app couldn't all copy (the phone out of
// space), whose manifest can't be read, or that has more files than the draft has room for stays
// in the App Group, and a line above the composer says so, with Retry (which copies only what's
// missing, and never adds a file twice) and Discard.

type Taken = { id: string; text?: string; paths?: string[]; failed?: number; total?: number; noSpace?: boolean; unreadable?: boolean };
/** No room in the draft for all of a share's files: none of them went in. */
type Full = { full: number };
/** Puts a share in its composer; false when it couldn't (that composer is gone). */
type Sink = { take: (share: Taken) => Promise<boolean | Full> };
/** The share that couldn't be taken whole, waiting for Retry or Discard. */
type Stuck = { id: string; reason: "copy" | "noSpace" | "unreadable" | "full"; count: number; total: number };

const sinks: Sink[] = [];
let busy = false;
let again = false;
let listening = false;
/** Shares already in a composer whose `share.ack` hasn't gone through: only acknowledged again. */
const placed = new Set<string>();

let stuck: Stuck | null = null;
let retrying = false;
const stuckListeners = new Set<() => void>();
const notifyStuck = () => stuckListeners.forEach((listener) => listener());
const setStuck = (next: Stuck | null) => {
  if (stuck === next || (stuck && next && stuck.id === next.id && stuck.reason === next.reason && stuck.count === next.count && stuck.total === next.total)) return;
  stuck = next;
  notifyStuck();
};
const setRetrying = (next: boolean) => {
  if (retrying === next) return;
  retrying = next;
  notifyStuck();
};
const stuckStore = {
  subscribe(listener: () => void) {
    stuckListeners.add(listener);
    return () => void stuckListeners.delete(listener);
  },
  read: () => stuck,
  retrying: () => retrying,
};

async function drain() {
  if (busy) {
    again = true;
    return;
  }
  busy = true;
  try {
    do {
      again = false;
      if (sinks.length === 0) return;
      const share = await phoneRequest<Taken | null>("share.take").catch(() => null);
      if (!share) {
        setStuck(null);
        continue;
      }
      // The newest composer on screen. Until it has the share, the share stays in the App Group.
      const sink = sinks[sinks.length - 1];
      if (!sink) return;
      const failed = share.failed ?? 0;
      const total = share.total ?? failed + (share.paths?.length ?? 0);
      // Nothing of a stuck share goes in, and it isn't acknowledged: the share and its files stay
      // where the extension put them until Retry takes it whole or Discard drops it.
      const hold = (next: Stuck) => {
        if (stuck?.id !== share.id) phoneNav.selectTab("chat");
        setStuck(next);
      };
      if (share.unreadable) {
        console.warn(`[share] ${share.id} has no readable manifest`);
        hold({ id: share.id, reason: "unreadable", count: 0, total: 0 });
        return;
      }
      if (failed > 0) {
        console.warn(`[share] ${failed} of ${total} shared file(s) couldn't be copied${share.noSpace ? " (out of space)" : ""}`);
        hold({ id: share.id, reason: share.noSpace ? "noSpace" : "copy", count: failed, total });
        return;
      }
      if (!placed.has(share.id)) {
        const result = await sink.take(share).catch((error: unknown) => {
          console.warn("[share] couldn't put the share in the composer", error);
          return false as const;
        });
        if (result === false) return;
        if (result !== true) {
          console.warn(`[share] no room in the draft for ${result.full} shared file(s)`);
          hold({ id: share.id, reason: "full", count: result.full, total });
          return;
        }
        placed.add(share.id);
      }
      setStuck(null);
      const acknowledged = await phoneRequest<boolean>("share.ack", { shareId: share.id }).catch(() => false);
      // Not acknowledged: the next nudge takes it again and only acknowledges it (`placed`).
      if (!acknowledged) return;
      placed.delete(share.id);
      // Another may be waiting behind it.
      again = true;
    } while (again);
  } finally {
    busy = false;
  }
}

async function retry() {
  if (retrying) return;
  setRetrying(true);
  try {
    await drain();
  } finally {
    setRetrying(false);
  }
}

async function discard(id: string) {
  if (retrying) return;
  setRetrying(true);
  try {
    const done = await phoneRequest<boolean>("share.discard", { shareId: id }).catch(() => false);
    if (!done) return;
    if (stuck?.id === id) setStuck(null);
    await drain();
  } finally {
    setRetrying(false);
  }
}

function listen() {
  if (listening) return;
  listening = true;
  onPhoneEvent("share", () => void drain());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") void drain();
  });
}

/** The draft without any of `paths`, so a share put in again never shows a file twice. */
const withoutPaths = (context: ChatContext | null, paths: ReadonlySet<string>): ChatContext | null => {
  if (!context) return context;
  const shots = context.regionScreenshots?.filter((shot) => !shot.filePath || !paths.has(shot.filePath));
  const files = context.files?.filter((file) => !file.path || !paths.has(file.path));
  if (shots?.length === context.regionScreenshots?.length && files?.length === context.files?.length) return context;
  return { ...context, ...(shots && { regionScreenshots: shots }), ...(files && { files }) };
};

/** Mounted with the chat's composer (above it, in ComputerLinkNotice): puts shares in it. */
export function ShareInboxSink({ conversationId }: { conversationId: string | null }) {
  const composer = useChatComposer();
  const latest = useRef({ composer, conversationId });
  latest.current = { composer, conversationId };

  useEffect(() => {
    if (!isPhoneApp()) return;
    const sink: Sink = {
      take: async (share) => {
        if (!sinks.includes(sink)) return false;
        const { composer: c, conversationId: chat } = latest.current;
        const text = share.text?.trim() ?? "";
        const paths = share.paths ?? [];
        if (!text && paths.length === 0) return true;
        let withText = true;
        if (paths.length > 0 && platformCapabilities.browserUploads && !isRemoteConversation(chat)) {
          // A cloud chat's draft is the upload tray, kept across restarts: the share's files go in
          // all at once or not at all, each once (by its staged path).
          const added = browserAttachmentUploads.addBatch(paths.map((path) => fileFromPath(path)), currentBrowserAttachmentOwner());
          if (!added.ok) return { full: added.needed };
          // Every file already there: an earlier take put this share in and its ack didn't land.
          withText = added.already < paths.length;
        } else if (paths.length > 0) {
          // A computer's chat takes them by path into the draft's context.
          const incoming = new Set(paths);
          c.setChatContext((previous) => withoutPaths(previous, incoming));
          await attachPathsToContext(paths, c.setChatContext, { conversationId: chat, owner: currentBrowserAttachmentOwner() });
        }
        phoneNav.selectTab("chat");
        // After the files, so a share whose files didn't go in never leaves its text behind twice.
        if (text && withText) c.setMessage((previous) => (previous.trim() ? `${previous.trimEnd()} ${text}` : text));
        c.requestFocus?.();
        return true;
      },
    };
    sinks.push(sink);
    listen();
    void drain();
    return () => {
      const at = sinks.indexOf(sink);
      if (at >= 0) sinks.splice(at, 1);
    };
  }, []);

  return isPhoneApp() ? <ShareStuckNotice /> : null;
}

/** A share that couldn't be taken whole: the line above the composer, with Retry and Discard. */
function ShareStuckNotice() {
  const t = useT();
  const tokens = useTokens();
  const current = useSyncExternalStore(stuckStore.subscribe, stuckStore.read, stuckStore.read);
  const pending = useSyncExternalStore(stuckStore.subscribe, stuckStore.retrying, stuckStore.retrying);
  if (!current) return null;
  const text =
    current.reason === "unreadable"
      ? t("mobile.share.unreadable")
      : current.reason === "noSpace"
        ? t("mobile.share.noSpace")
        : current.reason === "full"
          ? current.count <= 1
            ? t("mobile.share.fullOne")
            : t("mobile.share.fullMany", { count: current.count })
          : current.total <= 1
            ? t("mobile.share.failedOne")
            : t("mobile.share.failedSome", { count: current.count, total: current.total });
  const pill = {
    role: "button",
    focusable: true,
    px: 12,
    h: 30,
    center: true,
    radius: radius.full,
    pressFill: tokens.c.surfaceInset,
    opacity: pending ? 0.5 : 1,
  } as const;
  return (
    <row id="phone-share-failed-notice" w="full" justify="center" px={8} mb={8}>
      <row role="status" w="full" align="center" gap={10} py={10} pl={14} pr={6} radius={radius["2xl"]} border={tokens.c.border} fill={tokens.c.surfaceInset}>
        <Icon icon={Icons.stella.AlertCircle} size={15} color={tokens.c.textWeak} />
        <text grow={1} shrink minW={0} size={13} lineHeight={18} tracking={APP_TRACKING} color={tokens.c.textStrong} maxLines={2} truncate>
          {text}
        </text>
        <box id="phone-share-discard" {...pill} label={t("mobile.share.discard")} onPress={() => void discard(current.id)}>
          <text size={13} weight={500} tracking={APP_TRACKING} color={tokens.c.textBase} nowrap>
            {t("mobile.share.discard")}
          </text>
        </box>
        <box id="phone-share-retry" {...pill} label={t("mobile.share.retry")} onPress={() => void retry()}>
          <text size={13} weight={600} tracking={APP_TRACKING} color={tokens.c.textStrong} nowrap>
            {t("mobile.share.retry")}
          </text>
        </box>
      </row>
    </row>
  );
}