import { memo, useEffect, useState } from "react";
import type { DriveNotices as Notices } from "@stella/contracts/drive-keep";
import { useT } from "@/shared/i18n";
import { useBackendAccountEpoch } from "@/platform/backend/use-backend-view";
import { Button, Icon, Icons } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";

const WAITING_POLL_MS = 3_000;
const POLL_MS = 30_000;

/** After another account signed in on this computer: why the Drive isn't open yet, and files that were set aside. */
export const DriveNotices = memo(function DriveNotices() {
  const t = useT();
  const tk = useTokens();
  const epoch = useBackendAccountEpoch();
  const [notices, setNotices] = useState<Notices | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const next = (await window.desktop?.driveKeep?.notices().catch(() => null)) ?? null;
      if (!live) return;
      setNotices(next);
      timer = setTimeout(() => void ask(), next?.waiting ? WAITING_POLL_MS : POLL_MS);
    };
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
      setNotices(null);
    };
  }, [epoch]);
  if (!notices || (!notices.waiting && notices.setAside.length === 0)) return null;
  const text = { ...look(fontSize.sm, 400), color: tk.c.textBase, grow: 1, minW: 0 } as const;
  return (
    <col id="drive-notices" role="status" shrink={false} mx={16} mt={8} gap={6}>
      {notices.waiting ? <text {...text}>{t("shell.files.driveWaiting")}</text> : null}
      {notices.setAside.map(({ at, folder }) => (
        <row key={at} align="center" gap={8}>
          <text {...text}>{t(folder ? "shell.files.driveSetAside" : "shell.files.driveSetAsideEarlier")}</text>
          {folder ? (
            <Button variant="secondary" size="sm" onPress={() => void window.desktop?.driveKeep?.showSetAside(at)}>
              {t("shell.files.showInFolder")}
            </Button>
          ) : null}
          <box
            role="button"
            label={t("common.close")}
            focusable
            shrink={false}
            w={24}
            h={24}
            center
            radius={radius.sm}
            hoverColor={tk.c.textStrong}
            focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.sm }}
            onPress={() => void window.desktop?.driveKeep?.notices(at).then(setNotices, () => undefined)}
          >
            <Icon icon={Icons.stella.X} size={14} strokeWidth={2} color={tk.c.textMuted} />
          </box>
        </row>
      ))}
    </col>
  );
});
