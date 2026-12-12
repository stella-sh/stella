// The call's own buttons (mute, deafen, camera, share, settings, leave), shared by the stage and
// the call bar, with the settings panel, the camera picker and the volume slider.

import { useState } from "react";
import { useT } from "@/shared/i18n";
import { DropdownMenu, Icon, MenuItem, MenuLabel, MenuRadioItem, MenuSeparator, Popover, PopoverHeader, Select, Switch, type IconData } from "../../kit";
import { derive, fixed, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { calls, useCall, useCallLevels, useScreenShareSupport, useShareRemembered } from "./call-controller";
import { CallIcons } from "./call-icons";

export const CALL_GREEN = "#30a46c";
const GREEN_PRESSED = "#2b9862";
const GREEN_LIGHT = "#4cc38a";
const GREEN_DARK = "#218358";
const RED = "#e5484d";
const RED_LIGHT = "#ff6b61";
const RED_PRESSED = "#d93d42";

export const callLook = (t: Tokens) =>
  derive(t, "calls-look", (t) => {
    const red = t.dark ? RED_LIGHT : RED;
    return {
      green: CALL_GREEN,
      greenHover: GREEN_PRESSED,
      greenSoft: mixOklch(CALL_GREEN, t.dark ? 22 : 14, "transparent"),
      greenText: t.dark ? GREEN_LIGHT : GREEN_DARK,
      onGreen: fixed.white,
      onGreenWeak: fixed.light(0.8),
      red,
      redFill: RED,
      redHover: RED_PRESSED,
      control: mixOklch(t.c.foreground, t.dark ? 10 : 6.5, "transparent"),
      controlHover: mixOklch(t.c.foreground, t.dark ? 15 : 10, "transparent"),
      controlPress: mixOklch(t.c.foreground, t.dark ? 20 : 14, "transparent"),
      off: mixOklch(RED, t.dark ? 24 : 13, "transparent"),
      offHover: mixOklch(RED, t.dark ? 32 : 19, "transparent"),
      scrim: fixed.shade(0.6),
      on: t.c.textStrong,
      onHover: mixOklch(t.c.textStrong, 88, t.c.background),
      onIcon: t.c.background,
      panel: t.dark ? mixOklch(t.c.foreground, 4, t.c.background) : mixOklch(t.c.foreground, 2.5, t.c.background),
      stage: t.dark ? "#0e0e10" : "#ececef",
      hairline: t.c.borderWeak,
      track: mixOklch(t.c.foreground, t.dark ? 16 : 11, "transparent"),
    };
  });

const LABEL = look(fontSize.sm, 500, { lh: 1.35 });
const SMALL = look(fontSize.xs, 400, { lh: 1.35 });

export type ControlState = "plain" | "off" | "on";

export const shortcutText = (letter: string) => (process.platform === "darwin" ? `⌘⇧${letter}` : `Ctrl+Shift+${letter}`);

export function ControlButton({ id, icon, label, title, state = "plain", size = 40, onPress, expanded }: { id: string; icon: IconData; label: string; title?: string; state?: ControlState; size?: number; onPress?: () => void; expanded?: boolean }) {
  const tk = useTokens();
  const l = callLook(tk);
  const fill = state === "off" ? l.off : state === "on" ? l.on : l.control;
  const hover = state === "off" ? l.offHover : state === "on" ? l.onHover : l.controlHover;
  const color = state === "off" ? l.red : state === "on" ? l.onIcon : tk.c.textStrong;
  return (
    <box id={id} role="button" label={label} title={title ?? label} titleSide="top" focusable expanded={expanded} selected={state !== "plain" || undefined} w={size} h={size} center shrink={false} radius={radius.full} fill={fill} hover={hover} press={state === "plain" ? l.controlPress : undefined} pressScale={0.94} motion={{ dur: 0.16 }} focusRing={{ width: 2, offset: 2, color: tk.c.ring }} noWindowDrag onPress={onPress}>
      <Icon icon={icon} size={Math.round(size * 0.45)} color={color} />
    </box>
  );
}

export function MuteButton({ size }: { size?: number }) {
  const t = useT();
  const call = useCall();
  const muted = call.prefs.muted;
  if (call.micProblem) {
    // No microphone to send (none found, or not allowed): say so rather than look live.
    const label = call.micProblem === "denied" ? t("calls.micBlocked") : t("calls.noMic");
    return <ControlButton id="call-mute" icon={CallIcons.MicOff} label={label} title={label} state="off" size={size} onPress={() => calls.toggleMute()} />;
  }
  const label = muted ? t("calls.unmute") : t("calls.mute");
  return <ControlButton id="call-mute" icon={muted ? CallIcons.MicOff : CallIcons.Mic} label={label} title={t("calls.withShortcut", { label, keys: shortcutText("M") })} state={muted ? "off" : "plain"} size={size} onPress={() => calls.toggleMute()} />;
}

export function DeafenButton({ size }: { size?: number }) {
  const t = useT();
  const call = useCall();
  const deafened = call.prefs.deafened;
  const label = deafened ? t("calls.undeafen") : t("calls.deafen");
  return <ControlButton id="call-deafen" icon={deafened ? CallIcons.HeadphonesOff : CallIcons.Headphones} label={label} title={t("calls.withShortcut", { label, keys: shortcutText("D") })} state={deafened ? "off" : "plain"} size={size} onPress={() => calls.toggleDeafen()} />;
}

/** Share, only where this computer can share a screen (the host says how); stopping is always offered while sharing. */
export function ScreenButton({ size }: { size?: number }) {
  const t = useT();
  const call = useCall();
  const support = useScreenShareSupport();
  // The portal reshares a remembered choice without its picker, so another choice needs its own way in.
  const remembered = useShareRemembered();
  const tk = useTokens();
  const l = callLook(tk);
  const [open, setOpen] = useState(false);
  if (!call.screen && (!support || support.mode === "none")) return null;
  // Linux shares the picture only: the portal names no app for a window, so there is no sound to pick.
  const label = call.screen ? t("calls.stopSharing") : support?.mode === "native" && support.picker === "system" && !support.audio ? t("calls.shareScreenNoAudio") : t("calls.shareScreen");
  const button = <ControlButton id="call-screen" icon={call.screen ? CallIcons.ScreenOff : CallIcons.Screen} label={label} state={call.screen ? "on" : "plain"} size={size} onPress={() => calls.setScreen(!call.screen)} />;
  if (call.screen || !remembered) return button;
  return (
    <row gap={2} align="center" shrink={false}>
      {button}
      <DropdownMenu
        id="call-screen-menu"
        open={open}
        onOpenChange={setOpen}
        side="top"
        align="center"
        minW={220}
        trigger={(trigger) => (
          <box id={trigger.id} role="button" label={t("calls.shareSomethingElse")} title={t("calls.shareSomethingElse")} titleSide="top" focusable expanded={trigger.open} w={18} h={size ?? 40} center radius={radius.full} hover={l.controlHover} noWindowDrag onPress={trigger.toggle}>
            <Icon icon={CallIcons.ChevronUp} size={13} color={tk.c.textWeak} />
          </box>
        )}
      >
        <MenuItem id="call-screen-other" icon={CallIcons.Screen} onSelect={() => calls.setScreen(true, true)}>
          {t("calls.shareSomethingElse")}
        </MenuItem>
      </DropdownMenu>
    </row>
  );
}

export function LeaveButton({ size = 40 }: { size?: number }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  return (
    <box id="call-leave" role="button" label={t("calls.leave")} title={t("calls.leave")} titleSide="top" focusable w={Math.round(size * 1.45)} h={size} center shrink={false} radius={radius.full} fill={l.redFill} hover={l.redHover} pressScale={0.94} focusRing={{ width: 2, offset: 2, color: tk.c.ring }} noWindowDrag onPress={() => void calls.leave()}>
      <Icon icon={CallIcons.PhoneOff} size={Math.round(size * 0.48)} color={fixed.white} />
    </box>
  );
}

/** Camera on/off, with a small menu beside it to pick which camera. */
export function CameraButton({ size = 40 }: { size?: number }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const call = useCall();
  const [open, setOpen] = useState(false);
  const cameras = call.devices.cameras;
  return (
    <row gap={2} align="center" shrink={false}>
      <ControlButton id="call-camera" icon={call.camera ? CallIcons.Video : CallIcons.VideoOff} label={call.camera ? t("calls.cameraOff") : t("calls.cameraOn")} state={call.camera ? "on" : "plain"} size={size} onPress={() => calls.setCamera(!call.camera)} />
      {cameras.length > 1 ? (
        <DropdownMenu
          id="call-camera-menu"
          open={open}
          onOpenChange={setOpen}
          side="top"
          align="center"
          minW={240}
          trigger={(trigger) => (
            <box id={trigger.id} role="button" label={t("calls.chooseCamera")} title={t("calls.chooseCamera")} titleSide="top" focusable expanded={trigger.open} w={18} h={size} center radius={radius.full} hover={l.controlHover} noWindowDrag onPress={trigger.toggle}>
              <Icon icon={CallIcons.ChevronUp} size={13} color={tk.c.textWeak} />
            </box>
          )}
        >
          <MenuLabel>{t("calls.settings.camera")}</MenuLabel>
          {cameras.map((camera) => (
            <MenuRadioItem key={camera.id} id={`call-camera-${camera.id}`} checked={(call.prefs.camera ?? cameras[0]?.id) === camera.id} onSelect={() => calls.setDevice("camera", camera.id)}>
              {camera.label || t("calls.settings.unnamedDevice")}
            </MenuRadioItem>
          ))}
          {call.camera ? (
            <>
              <MenuSeparator />
              <MenuItem id="call-camera-off" icon={CallIcons.VideoOff} onSelect={() => calls.setCamera(false)}>
                {t("calls.cameraOff")}
              </MenuItem>
            </>
          ) : null}
        </DropdownMenu>
      ) : null}
    </row>
  );
}

/** A horizontal slider for a volume (0..max), dragged or stepped with the arrow keys. */
export function VolumeSlider({ id, value, max = 2, label, onChange }: { id: string; value: number; max?: number; label: string; onChange: (value: number) => void }) {
  const tk = useTokens();
  const l = callLook(tk);
  const [width, setWidth] = useState(0);
  const [start, setStart] = useState<number | null>(null);
  const fraction = Math.min(1, Math.max(0, value / max));
  const snap = (v: number) => {
    const clamped = Math.min(max, Math.max(0, v));
    return Math.abs(clamped - 1) < 0.04 ? 1 : Math.round(clamped * 100) / 100;
  };
  const THUMB = 16;
  return (
    <box
      id={id}
      role="slider"
      label={label}
      focusable
      keys={["ArrowLeft", "ArrowRight"]}
      onKey={(e) => onChange(snap(value + (e.chord === "ArrowRight" ? 0.05 : -0.05)))}
      w="full"
      h={22}
      cursor="pointer"
      onSize={(s) => setWidth(s.w)}
      onDrag={(d) => {
        if (width <= THUMB) return;
        const span = width - THUMB;
        if (d.phase === "start") {
          const at = snap(((d.x - THUMB / 2) / span) * max);
          setStart(at);
          onChange(at);
          return;
        }
        if (d.phase === "move" && start !== null) onChange(snap(start + (d.dx / span) * max));
        if (d.phase === "end") setStart(null);
      }}
      focusRing={{ width: 2, offset: 2, color: tk.c.ring, radius: radius.full }}
    >
      <box absolute={{ left: THUMB / 2, right: THUMB / 2, top: 9 }} h={4} radius={radius.full} fill={l.track} inert />
      <box absolute={{ left: THUMB / 2, top: 9 }} w={Math.max(0, (width - THUMB) * fraction)} h={4} radius={radius.full} fill={tk.c.interactive} inert />
      {max > 1 ? <box absolute={{ left: THUMB / 2 + (width - THUMB) / max - 1, top: 7 }} w={2} h={8} radius={radius.xs} fill={l.track} inert /> : null}
      <box absolute={{ left: (width - THUMB) * fraction, top: 3 }} w={THUMB} h={THUMB} radius={radius.full} fill={fixed.white} shadows={[{ y: 1, blur: 3, color: fixed.shade(0.25) }, { spread: 0.5, color: fixed.shade(0.12) }]} inert />
    </box>
  );
}

function LevelMeter() {
  const tk = useTokens();
  const l = callLook(tk);
  const muted = useCall().prefs.muted;
  const { level: input } = useCallLevels();
  const level = muted ? 0 : Math.min(1, input * 1.6);
  return (
    <box w="full" h={6} radius={radius.full} fill={l.track} clip={radius.full}>
      <box absolute={{ left: 0, top: 0 }} h={6} w={`${Math.round(level * 100)}%`} radius={radius.full} fill={l.green} motion={{ dur: 0.08 }} />
    </box>
  );
}

function SettingRow({ label, children }: { label: string; children: React.ReactNode }) {
  const tk = useTokens();
  return (
    <col w="full" gap={6}>
      <text {...LABEL} color={tk.c.textBase}>
        {label}
      </text>
      {children}
    </col>
  );
}

const DEFAULT_DEVICE = "__default__";

export function SettingsButton({ size = 40 }: { size?: number }) {
  const t = useT();
  const tk = useTokens();
  const call = useCall();
  const [open, setOpen] = useState(false);
  const { inputs, outputs, cameras } = call.devices;
  const options = (list: Array<{ id: string; label: string }>) => [{ value: DEFAULT_DEVICE, label: t("calls.settings.systemDefault") }, ...list.filter((d) => d.id !== "default").map((d) => ({ value: d.id, label: d.label || t("calls.settings.unnamedDevice") }))];
  const pick = (kind: "input" | "output" | "camera") => (value: string) => calls.setDevice(kind, value === DEFAULT_DEVICE ? null : value);
  return (
    <Popover
      id="call-settings"
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="center"
      width={320}
      label={t("calls.settings.title")}
      trigger={(trigger) => <ControlButton id={trigger.id} icon={CallIcons.Settings} label={t("calls.settings.title")} expanded={trigger.open} size={size} onPress={trigger.toggle} />}
    >
      <col w="full" gap={14}>
        <PopoverHeader title={t("calls.settings.title")} />
        <SettingRow label={t("calls.settings.input")}>
          <Select id="call-settings-input" size="sm" value={call.prefs.input ?? DEFAULT_DEVICE} options={options(inputs)} onValueChange={pick("input")} label={t("calls.settings.input")} hideLabel />
          {call.micProblem ? (
            <text {...SMALL} color={callLook(tk).red}>
              {call.micProblem === "denied" ? t("calls.micBlocked") : t("calls.noMic")}
            </text>
          ) : (
            <LevelMeter />
          )}
        </SettingRow>
        {outputs.length > 0 ? (
          <SettingRow label={t("calls.settings.output")}>
            <Select id="call-settings-output" size="sm" value={call.prefs.output ?? DEFAULT_DEVICE} options={options(outputs)} onValueChange={pick("output")} label={t("calls.settings.output")} hideLabel />
          </SettingRow>
        ) : null}
        <SettingRow label={t("calls.settings.volume")}>
          <row w="full" gap={10} align="center">
            <col grow={1} minW={0}>
              <VolumeSlider id="call-settings-volume" value={call.prefs.outputVolume} label={t("calls.settings.volume")} onChange={(v) => calls.setVolume(null, v)} />
            </col>
            <text {...SMALL} features="'tnum' 1" color={tk.c.textWeak} w={38} textAlign="end">
              {`${Math.round(call.prefs.outputVolume * 100)}%`}
            </text>
          </row>
        </SettingRow>
        {cameras.length > 0 ? (
          <SettingRow label={t("calls.settings.camera")}>
            <Select id="call-settings-camera" size="sm" value={call.prefs.camera ?? DEFAULT_DEVICE} options={options(cameras)} onValueChange={pick("camera")} label={t("calls.settings.camera")} hideLabel />
          </SettingRow>
        ) : null}
        <box w="full" h={1} fill={tk.c.borderWeak} />
        <row w="full" gap={12} align="center">
          <text {...LABEL} color={tk.c.textBase} grow={1} shrink minW={0}>
            {t("calls.settings.voiceProcessing")}
          </text>
          <Switch id="call-settings-voice-processing" checked={call.prefs.voiceProcessing} label={t("calls.settings.voiceProcessing")} hideLabel onCheckedChange={(on) => calls.setVoiceProcessing(on)} />
        </row>
      </col>
    </Popover>
  );
}