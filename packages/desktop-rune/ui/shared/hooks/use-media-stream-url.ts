import { useContext, useEffect, useState } from "react";
import { DisplayFileSourceContext, DriveConnectionError } from "./display-file-source";
import { translateNow } from "@/shared/i18n";
import { BackendRequestError } from "@stella/contracts/backend/client";

// The Drive's own sentence says why better than a generic failure: a file kept on a computer that is offline, or too
// large for the plan and only on another computer.
export const SAYS_WHY = new Set(["linked_file_offline", "drive_file_too_large"]);
import { localMediaUrl } from "./local-media-url";
import { useLocalMediaFailure, type LocalMediaNoun } from "./use-local-media-failure";

const filenameOf = (filePath: string): string =>
  filePath.split(/[\\/]/).pop() ?? filePath;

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
      (caught: unknown) => {
        if (live) {
          const failure = caught instanceof DriveConnectionError || (caught instanceof BackendRequestError && SAYS_WHY.has(caught.reason ?? ""))
            ? caught.message
            : translateNow("shell.display.media.couldntLoad", { name: filenameOf(filePath) });
          setResolved({ key, url: null, failure });
        }
      },
    );
    return () => {
      live = false;
    };
  }, [filePath, key, peek, remote]);
  if (!remote) {
    return { url: localMediaUrl(filePath), failure: local.failure, onError: () => local.onError() };
  }
  const current = resolved?.key === key ? resolved : seeded();
  return {
    url: current?.url ?? null,
    failure: current?.failure ?? null,
    onError: () =>
      setResolved({ key, url: null, failure: translateNow("shell.display.media.couldntPlay", { name: filenameOf(filePath) }) }),
  };
};
