import { execFile } from "node:child_process";
import {
  app,
  nativeImage,
  Notification,
  type BrowserWindow,
} from "../../host/platform/index.ts";
import {
  DEFAULT_MESSAGE_SOUND,
  normalizeMessageSound,
  type MessageSoundPreferences,
  type UnreadBadge,
} from "@stella/contracts/message-sound";
import {
  getMessageSoundPreferences,
  updateLocalPreferences,
} from "@stella/node-shared/preferences/local-preferences";
import { notify, subscribe } from "./define.js";
import { messagesNotificationClicked } from "./events.js";
import { tPlural } from "../services/i18n-service.js";

export type ChatAlertApiOptions = {
  getStellaDataDir: () => string | null;
  getFullWindow: () => BrowserWindow | null;
  showWindow: () => void;
};

/** A person's message shown as an OS notification; the window chose the words. */
export type MessagesNotification = {
  conversationId: string;
  title: string;
  body: string;
  silent: boolean;
};

const NOTIFICATION_TITLE_CHARS = 120;
const NOTIFICATION_BODY_CHARS = 240;

const clipLine = (text: unknown, max: number): string => {
  const line = String(text ?? "").replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

const MAX_BADGE_COUNT = 999;
const QUIET_PROBE_TIMEOUT_MS = 1_000;
const MISSING_CMD_TTL_MS = 30_000;

// performance.now(): monotonic, and present in the host's process (which has no process.hrtime.bigint).
const missingCommands = new Map<string, { expiresAtMs: number; pathEnv: string }>();
let quietInFlight: Promise<boolean> | null = null;

const probe = (command: string, args: string[]): Promise<string | null> => {
  const pathEnv = process.env.PATH ?? "";
  const cachedMissing = missingCommands.get(command);
  if (cachedMissing) {
    if (cachedMissing.pathEnv === pathEnv && performance.now() < cachedMissing.expiresAtMs) {
      return Promise.resolve(null);
    }
    missingCommands.delete(command);
  }
  return new Promise((resolve) => {
    execFile(command, args, { timeout: QUIET_PROBE_TIMEOUT_MS }, (error, stdout) => {
      if (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          missingCommands.set(command, {
            expiresAtMs: performance.now() + MISSING_CMD_TTL_MS,
            pathEnv,
          });
        }
        resolve(null);
        return;
      }
      missingCommands.delete(command);
      resolve(String(stdout));
    });
  });
};

const linuxIsQuiet = async (): Promise<boolean> => {
  if (quietInFlight) return await quietInFlight;
  quietInFlight = (async () => {
    const [makoMode, gnomeBanners] = await Promise.all([
      probe("makoctl", ["mode"]),
      probe("gsettings", ["get", "org.gnome.desktop.notifications", "show-banners"]),
    ]);
    return (
      Boolean(makoMode && /do-not-disturb|dnd/i.test(makoMode)) ||
      gnomeBanners?.trim() === "false"
    );
  })().finally(() => {
    quietInFlight = null;
  });
  return await quietInFlight;
};

const isSystemQuiet = async (): Promise<boolean> =>
  process.platform === "linux" ? await linuxIsQuiet() : false;

const badgeLabel = (count: number) =>
  count > 99 ? "99+" : String(count);

const applyUnreadBadge = (badge: UnreadBadge, window: BrowserWindow | null) => {
  const count = Math.max(0, Math.min(MAX_BADGE_COUNT, Math.floor(Number(badge.count) || 0)));
  if (process.platform === "darwin") {
    app.dock?.setBadge(count > 0 ? badgeLabel(count) : "");
    return;
  }
  if (process.platform === "win32") {
    if (!window || window.isDestroyed()) return;
    const overlay =
      count > 0 && badge.overlayIconDataUrl?.startsWith("data:image/png;base64,")
        ? nativeImage.createFromDataURL(badge.overlayIconDataUrl)
        : null;
    window.setOverlayIcon(
      overlay && !overlay.isEmpty() ? overlay : null,
      count > 0 ? tPlural("desktop.chatAlert.unread", count) : "",
    );
    return;
  }
  app.setBadgeCount(count);
};

export const createChatAlertApi = (options: ChatAlertApiOptions) => {
  const readPreferences = (): MessageSoundPreferences => {
    const dataDir = options.getStellaDataDir();
    return dataDir
      ? getMessageSoundPreferences(dataDir)
      : { enabled: true, sound: DEFAULT_MESSAGE_SOUND };
  };

  return {
    system: {
      getMessageSound: () => readPreferences(),
      setMessageSound: (patch: Partial<MessageSoundPreferences>) => {
        const current = readPreferences();
        const next: MessageSoundPreferences = {
          enabled: typeof patch?.enabled === "boolean" ? patch.enabled : current.enabled,
          sound: patch?.sound === undefined ? current.sound : normalizeMessageSound(patch.sound),
        };
        const dataDir = options.getStellaDataDir();
        if (dataDir) {
          updateLocalPreferences(dataDir, {
            messageSoundEnabled: next.enabled,
            ...(patch?.sound === undefined ? {} : { messageSoundChoice: next.sound }),
          });
        }
        return next;
      },
      isQuiet: () => isSystemQuiet(),
      setUnreadBadge: notify((badge: UnreadBadge) => {
        applyUnreadBadge(badge, options.getFullWindow());
      }),
      showMessagesNotification: notify((note: MessagesNotification) => {
        const conversationId = typeof note?.conversationId === "string" ? note.conversationId : "";
        const title = clipLine(note?.title, NOTIFICATION_TITLE_CHARS);
        if (!conversationId || !title || !Notification.isSupported()) return;
        const notification = new Notification({ title, body: clipLine(note.body, NOTIFICATION_BODY_CHARS), silent: note.silent === true });
        notification.on("click", () => {
          options.showWindow();
          const window = options.getFullWindow();
          if (window && !window.isDestroyed()) messagesNotificationClicked.send(window.webContents, { conversationId });
        });
        notification.show();
      }),
      onMessagesNotificationClick: subscribe(messagesNotificationClicked),
    },
  };
};
