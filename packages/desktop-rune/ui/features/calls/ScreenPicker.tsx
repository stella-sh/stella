// Stella's own screen and window picker for Windows' native screen share (Isocast capture): the
// screens and the open windows with thumbnails, the share's sound, Share and Cancel. Shown by
// CallRuntime while the controller's `pickingNative` is true.

import { useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { Button, Dialog, DialogCloseButton, DialogHeader, DialogTitle, Switch, Tabs, WorkingDots } from "../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../theme";
import type { ScreenSource, ScreenSources } from "../../../host/calls/screen-publisher";
import { calls, useCall } from "./call-controller";

const LABEL = look(fontSize.sm, 500, { lh: 1.3 });
const SMALL = look(fontSize.xs, 400, { lh: 1.3 });
const TILE_W = 236;
const THUMB_H = 133;

type Tab = "screens" | "windows";

function SourceTile({ source, selected, onSelect, onShare }: { source: ScreenSource; selected: boolean; onSelect: () => void; onShare: () => void }) {
  const tk = useTokens();
  return (
    <col id={`screen-source-${source.id}`} w={TILE_W} gap={6} pad={6} radius={radius.xl} border={selected ? tk.c.primary : "transparent"} fill={selected ? mixOklch(tk.c.primary, 10, "transparent") : undefined} hover={mixOklch(tk.c.foreground, tk.dark ? 8 : 5, "transparent")} onPress={onSelect} onDoublePress={onShare}>
      <box w="full" h={THUMB_H} radius={radius.lg} clip={radius.lg} fill={mixOklch(tk.c.foreground, 8, "transparent")} align="center" justify="center">
        {source.thumb ? <image src={source.thumb} fit="contain" w="full" h="full" /> : <text {...SMALL} color={tk.c.textWeak}>{source.app ?? ""}</text>}
      </box>
      <text {...LABEL} color={tk.c.textStrong} nowrap truncate>
        {source.name}
      </text>
      {source.app && source.kind === "window" ? (
        <text {...SMALL} color={tk.c.textWeak} nowrap truncate>
          {source.app}
        </text>
      ) : null}
    </col>
  );
}

export function ScreenPicker() {
  const t = useT();
  const { pickingNative } = useCall();
  const [sources, setSources] = useState<ScreenSources | null>(null);
  const [tab, setTab] = useState<Tab>("screens");
  const [selected, setSelected] = useState<string | null>(null);
  const [audio, setAudio] = useState(true);

  useEffect(() => {
    if (!pickingNative) {
      setSources(null);
      setSelected(null);
      return;
    }
    let live = true;
    void calls.nativeSources().then((found) => {
      if (!live || !found) return;
      setSources(found);
      setSelected((current) => current ?? found.screens[0]?.id ?? null);
    });
    return () => {
      live = false;
    };
  }, [pickingNative]);

  if (!pickingNative) return null;
  const list = sources ? (tab === "screens" ? sources.screens : sources.windows) : [];
  const share = (id: string | null) => id && calls.shareNative(id, audio);
  return (
    <Dialog id="call-screen-picker" open onOpenChange={(open) => !open && calls.setScreen(false)} size="xl" label={t("calls.picker.title")}>
      <DialogHeader>
        <DialogTitle>{t("calls.picker.title")}</DialogTitle>
        <DialogCloseButton />
      </DialogHeader>
      <col w="full" grow={1} minH={0} px={24} pb={20} gap={14}>
        <Tabs
          id="call-screen-picker-tabs"
          value={tab}
          onValueChange={setTab}
          items={[
            { value: "screens", label: t("calls.picker.screens") },
            { value: "windows", label: t("calls.picker.windows") },
          ]}
          label={t("calls.picker.title")}
        />
        <box w="full" grow={1} minH={0} scrollY>
          {sources ? (
            <row w="full" wrap gap={10}>
              {list.map((source) => (
                <SourceTile key={source.id} source={source} selected={selected === source.id} onSelect={() => setSelected(source.id)} onShare={() => share(source.id)} />
              ))}
            </row>
          ) : (
            <box w="full" h={THUMB_H * 2} align="center" justify="center">
              <WorkingDots />
            </box>
          )}
        </box>
        <row w="full" align="center" gap={10}>
          <Switch id="call-screen-picker-audio" checked={audio} onCheckedChange={setAudio} label={t("calls.picker.shareAudio")} />
          <box grow={1} />
          <Button id="call-screen-picker-cancel" variant="secondary" onPress={() => calls.setScreen(false)}>
            {t("calls.picker.cancel")}
          </Button>
          <Button id="call-screen-picker-share" variant="primary" disabled={!selected || !list.some((s) => s.id === selected)} onPress={() => share(selected)}>
            {t("calls.picker.share")}
          </Button>
        </row>
      </col>
    </Dialog>
  );
}