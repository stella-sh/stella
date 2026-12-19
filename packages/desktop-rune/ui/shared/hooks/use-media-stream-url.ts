import { useContext, useEffect, useState } from "react";
import { DisplayFileSourceContext } from "./display-file-source";
import { translateNow } from "@/shared/i18n";
import { localMediaUrl } from "./local-media-url";
import { useLocalMediaFailure, type LocalMediaNoun } from "./use-local-media-failure";

const filenameOf = (filePath: string): string =>
  filePath.split(/[\\/]/).pop() ?? filePath;

/**
 * The server's own sentence when a Drive file opens only from the computer holding it (a linked file, or one over the
 * plan's per-file limit) and that computer is offline or can't stream it: it names the file, the computer and why.
 */
const SAYS_WHY = new Set(["linked_file_offline", "drive_file_too_large"]);
const serverReason = (error: unknown): string | null => {
  if (!error || typeof error !== "object") return null;
  const { reason, message } = error as { reason?: unknown; message?: unknown };
  return typeof reason === "string" && SAYS_WHY.has(reason) && typeof message === "string" && message.trim() ? message.trim() : null;
};

export const useMediaStream = (filePath: string, noun: LocalMediaNoun) => {
  const source = useContext(DisplayFileSourceContext);
  const remote = source?.mediaUrl ?? null;
  const peek = source?.peekMediaUrl ?? null;
  const local = useLocalMediaFailure(filePath, noun);
  const key = `${source?.key ?? ""}\0${filePath}`;
  const seeded = (): { key: string; url: string | null; failure: string | null } | null => {
    const url = peek?.() ?? null;
    return url ? { key, url, failure: null } : null;
  };
  const [resolved, setResolved] = useState<{
    key: string;
    url: string | null;
    failure: string | null;
  } | null>(seeded);
  useEffect(() => {
    if (!remote) return;
    const immediate = peek?.() ?? null;
    if (immediate) {
      setResolved({ key, url: immediate, failure: null });
      return;
    }
    let live = true;
    void remote().then(
      (url) => {
        if (live) setResolved({ key, url, failure: null });
      },
      (error: unknown) => {
        if (live) {
          setResolved({ key, url: null, failure: serverReason(error) ?? translateNow("shell.display.media.couldntLoad", { name: filenameOf(filePath) }) });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [filePath, key, peek, remote]);
  if (!remote) {
    return { url: localMediaUrl(filePath), failure: local.failure, onError: local.onError };
  }
  const current = resolved?.key === key ? resolved : seeded();
  return {
    url: current?.url ?? null,
    failure: current?.failure ?? null,
    onError: () =>
      setResolved({ key, url: null, failure: translateNow("shell.display.media.couldntPlay", { name: filenameOf(filePath) }) }),
  };
};
