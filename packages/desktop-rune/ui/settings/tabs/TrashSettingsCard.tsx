import { useEffect, useState } from "react";
import { openTrashDisplayTab } from "@/shell/display/default-tabs";
import { settingsDialog } from "@/shell/settings-dialog-store";
import { Button } from "../../kit";
import { SettingsCard, SettingsRow } from "../parts";
import { useSettings } from "../settings.styles";

export function TrashSettingsCard() {
  const s = useSettings();
  const [count, setCount] = useState<number | null>(null);
  const available = Boolean(window.desktop?.display?.listTrash);

  useEffect(() => {
    const api = window.desktop?.display?.listTrash;
    if (!api) return;
    let live = true;
    void api()
      .then((res) => {
        if (live) setCount(res?.items?.length ?? 0);
      })
      .catch(() => {
        if (live) setCount(0);
      });
    return () => {
      live = false;
    };
  }, []);

  if (!available) return null;

  const detail =
    count === null
      ? undefined
      : count === 0
        ? "Empty"
        : `${count} ${count === 1 ? "item" : "items"} · auto-deleted after 30 days`;

  return (
    <SettingsCard>
      <SettingsRow>
        <col {...s.settingsRowInfo}>
          <text w="full" {...s.settingsRowLabel}>
            Trash
          </text>
          {detail ? (
            <text w="full" {...s.settingsRowSublabel}>
              {detail}
            </text>
          ) : null}
        </col>
        <row {...s.settingsRowControl}>
          <Button size="sm" onPress={() => {
              settingsDialog.close();
              openTrashDisplayTab();
            }}>Open Trash
          </Button>
        </row>
      </SettingsRow>
    </SettingsCard>
  );
}
