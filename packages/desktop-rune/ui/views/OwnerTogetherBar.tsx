import { useCallback, useEffect, useState } from "react";
import { TogetherRoom } from "@stella/views/together";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useT } from "@/shared/i18n";
import { Button, Icons, showToast } from "../kit";
import { TogetherPeople, useTogetherSnapshot } from "./Together";

export const useTogetherStatus = (viewId: string | null) => useBackendView("together.status", viewId ? { viewId } : "skip");

/** Over an App its owner shares to use together: who is in it now, and the link again. */
export function OwnerTogetherBar({ id, viewId }: { id: string; viewId: string | null }) {
  const link = useTogetherStatus(viewId).value?.link ?? null;
  return link ? <LiveTogetherBar key={link.slug} id={id} slug={link.slug} url={link.url} /> : null;
}

function LiveTogetherBar({ id, slug, url }: { id: string; slug: string; url: string }) {
  const t = useT();
  const [room, setRoom] = useState<TogetherRoom | null>(null);
  useEffect(() => {
    const joined = new TogetherRoom(async () => (await backendClient.call("together.host", { slug })).socket, null);
    setRoom(joined);
    return () => joined.close();
  }, [slug]);
  const snapshot = useTogetherSnapshot(room);
  const copy = useCallback(() => {
    void copyTextToClipboard(url).then((ok) => showToast(t(ok ? "shell.display.canvasShare.toasts.linkCopied" : "shell.display.canvasShare.toasts.copyFailed")));
  }, [url, t]);
  const [stopping, setStopping] = useState(false);
  const stop = useCallback(() => {
    setStopping(true);
    void backendClient
      .call("together.stop", { slug })
      .then(() => showToast(t("shell.display.canvasShare.toasts.stoppedSharing")))
      .catch(() => {
        setStopping(false);
        showToast(t("shell.display.canvasShare.toasts.stopFailed"));
      });
  }, [slug, t]);
  return (
    <row id={id} shrink={false} w="full" h={44} align="center" gap={12} px={16}>
      <row grow={1} w={0} minW={0} align="center" clip={0}>
        <TogetherPeople id={`${id}-people`} snapshot={snapshot} />
      </row>
      <Button id={`${id}-copy`} variant="ghost" size="sm" icon={Icons.stella.Link} onPress={copy}>
        {t("shell.display.canvasShare.copyLink")}
      </Button>
      <Button id={`${id}-stop`} variant="ghost" size="sm" icon={Icons.stella.Lock} disabled={stopping} onPress={stop}>
        {t("shell.display.canvasShare.stopSharing")}
      </Button>
    </row>
  );
}
