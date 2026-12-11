import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { readAloudPrefStore, setReadAloudEnabled } from "@/features/voice/services/read-aloud/read-aloud-pref";
import { setRealtimeVoiceVisible, useRealtimeVoiceVisible } from "@/shared/lib/realtime-voice-visibility";
import { platformCapabilities } from "@/platform/capabilities";
import { getDesktopApi } from "@/platform/desktop/api";
import { toggleShowStella, useShowStellaStatus } from "@/features/show-stella/use-show-stella";
import { useT } from "@/shared/i18n";
import { Icon, Icons, Switch, withStroke, type IconData } from "../../kit";
import { derive, fontSize, look, mixOklch, useTokens, type Tokens, radius } from "../../theme";

export const STELLA_OPTIONS_MENU_W = 240;

const ROW_LABEL = look(fontSize.sm, 450, { lh: 1.3 });

const PET_ICON: IconData = {
  name: "stella-bubble/pet",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"/></g>`,
};

export const STELLA_MARK_ICON: IconData = {
  name: "dock/stella-character",
  view: 24,
  body: `<g fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"><path d="M18.24 12.01C18.23 12.15 18.28 12.28 18.36 12.42C18.44 12.57 18.58 12.72 18.72 12.89C18.85 13.06 19.02 13.24 19.18 13.44C19.33 13.63 19.5 13.84 19.65 14.06C19.81 14.28 19.96 14.51 20.09 14.75C20.22 15 20.36 15.25 20.44 15.5C20.53 15.75 20.6 16.02 20.6 16.25C20.6 16.48 20.56 16.7 20.45 16.89C20.35 17.07 20.17 17.22 19.97 17.34C19.77 17.45 19.51 17.52 19.25 17.57C18.99 17.62 18.7 17.64 18.43 17.64C18.15 17.65 17.87 17.63 17.6 17.61C17.34 17.59 17.07 17.55 16.82 17.51C16.58 17.47 16.34 17.41 16.12 17.38C15.91 17.34 15.7 17.3 15.54 17.3C15.37 17.3 15.23 17.32 15.11 17.39C14.99 17.46 14.9 17.57 14.81 17.71C14.73 17.86 14.67 18.05 14.59 18.26C14.51 18.46 14.44 18.7 14.35 18.93C14.26 19.16 14.16 19.41 14.05 19.65C13.93 19.89 13.81 20.15 13.67 20.38C13.52 20.61 13.36 20.86 13.19 21.05C13.02 21.25 12.82 21.45 12.63 21.56C12.43 21.68 12.21 21.75 12 21.75C11.79 21.75 11.57 21.68 11.37 21.56C11.18 21.45 10.98 21.25 10.81 21.05C10.64 20.86 10.48 20.61 10.33 20.38C10.19 20.15 10.07 19.89 9.95 19.65C9.84 19.41 9.74 19.16 9.65 18.93C9.56 18.7 9.49 18.46 9.41 18.26C9.33 18.06 9.27 17.86 9.18 17.72C9.09 17.58 9.01 17.47 8.88 17.41C8.76 17.34 8.62 17.32 8.45 17.33C8.27 17.33 8.07 17.38 7.85 17.42C7.63 17.46 7.38 17.52 7.13 17.56C6.88 17.6 6.61 17.64 6.34 17.67C6.07 17.69 5.78 17.71 5.5 17.71C5.22 17.7 4.92 17.69 4.66 17.64C4.4 17.59 4.12 17.52 3.92 17.41C3.72 17.29 3.54 17.14 3.43 16.95C3.33 16.77 3.28 16.54 3.28 16.31C3.29 16.07 3.36 15.8 3.45 15.55C3.54 15.29 3.68 15.03 3.81 14.79C3.95 14.54 4.11 14.3 4.27 14.08C4.43 13.86 4.6 13.64 4.76 13.45C4.92 13.25 5.09 13.07 5.24 12.9C5.38 12.73 5.53 12.57 5.62 12.42C5.7 12.28 5.76 12.15 5.77 12.01C5.77 11.87 5.72 11.74 5.64 11.59C5.56 11.44 5.42 11.29 5.29 11.12C5.15 10.96 4.99 10.78 4.83 10.58C4.67 10.39 4.51 10.18 4.36 9.96C4.2 9.74 4.05 9.5 3.92 9.26C3.79 9.02 3.66 8.76 3.57 8.52C3.49 8.27 3.41 8 3.41 7.77C3.41 7.54 3.46 7.32 3.56 7.14C3.67 6.95 3.84 6.8 4.04 6.69C4.24 6.57 4.5 6.5 4.76 6.45C5.02 6.4 5.31 6.39 5.58 6.38C5.86 6.37 6.14 6.39 6.4 6.41C6.67 6.43 6.93 6.47 7.18 6.51C7.43 6.55 7.67 6.61 7.88 6.64C8.1 6.67 8.3 6.72 8.47 6.72C8.63 6.72 8.77 6.7 8.89 6.63C9.01 6.56 9.1 6.45 9.19 6.3C9.27 6.15 9.33 5.96 9.41 5.75C9.49 5.55 9.56 5.31 9.65 5.08C9.74 4.84 9.84 4.6 9.95 4.35C10.06 4.11 10.19 3.86 10.33 3.62C10.48 3.39 10.63 3.15 10.81 2.95C10.98 2.75 11.17 2.55 11.37 2.44C11.57 2.32 11.79 2.25 12 2.25C12.21 2.25 12.43 2.32 12.63 2.44C12.83 2.55 13.02 2.75 13.19 2.95C13.37 3.15 13.52 3.39 13.67 3.62C13.81 3.86 13.94 4.11 14.05 4.35C14.16 4.6 14.26 4.84 14.35 5.08C14.44 5.31 14.51 5.55 14.59 5.75C14.67 5.95 14.73 6.15 14.82 6.29C14.91 6.43 15 6.54 15.12 6.61C15.24 6.67 15.38 6.69 15.55 6.69C15.73 6.68 15.93 6.63 16.15 6.6C16.37 6.56 16.62 6.5 16.87 6.46C17.12 6.41 17.39 6.37 17.66 6.35C17.93 6.32 18.22 6.3 18.5 6.31C18.78 6.31 19.08 6.32 19.34 6.38C19.6 6.43 19.88 6.49 20.08 6.61C20.28 6.72 20.46 6.88 20.57 7.06C20.67 7.25 20.72 7.48 20.72 7.71C20.71 7.94 20.64 8.21 20.55 8.47C20.46 8.72 20.32 8.98 20.19 9.23C20.05 9.47 19.89 9.71 19.73 9.93C19.58 10.16 19.4 10.37 19.24 10.57C19.08 10.76 18.91 10.95 18.76 11.12C18.62 11.29 18.47 11.44 18.38 11.59C18.3 11.74 18.24 11.87 18.24 12.01Z"/><path d="M10.95 11.78L10.95 12.03L10.95 12.28L10.94 12.56L10.91 12.84L10.85 13.13L10.72 13.37L10.54 13.54L10.32 13.62L10.11 13.66L9.9 13.67L9.71 13.67L9.52 13.67L9.33 13.67L9.13 13.67L8.93 13.66L8.71 13.62L8.5 13.54L8.31 13.37L8.19 13.13L8.12 12.84L8.09 12.56L8.09 12.28L8.09 12.03L8.08 11.78L8.09 11.53L8.09 11.27L8.09 11L8.12 10.71L8.19 10.42L8.31 10.18L8.5 10.01L8.71 9.93L8.93 9.89L9.13 9.88L9.33 9.88L9.52 9.88L9.71 9.88L9.9 9.88L10.11 9.89L10.32 9.93L10.54 10.01L10.72 10.18L10.85 10.42L10.91 10.71L10.94 11L10.95 11.27L10.95 11.53Z M15.9 11.78L15.9 12.03L15.9 12.28L15.89 12.56L15.87 12.84L15.8 13.13L15.68 13.37L15.49 13.54L15.28 13.62L15.06 13.66L14.85 13.67L14.66 13.67L14.47 13.67L14.28 13.67L14.09 13.67L13.88 13.66L13.67 13.62L13.45 13.54L13.27 13.37L13.14 13.13L13.08 12.84L13.05 12.56L13.04 12.28L13.04 12.03L13.04 11.78L13.04 11.53L13.04 11.27L13.05 11L13.08 10.71L13.14 10.42L13.27 10.18L13.45 10.01L13.67 9.93L13.88 9.89L14.09 9.88L14.28 9.88L14.47 9.88L14.66 9.88L14.85 9.88L15.06 9.89L15.28 9.93L15.49 10.01L15.68 10.18L15.8 10.42L15.87 10.71L15.89 11L15.9 11.27L15.9 11.53Z" fill="currentColor" stroke="none"/></g>`,
};

function menuLook(t: Tokens) {
  return derive(t, "stella-options-menu", (t) => ({
    hover: mixOklch(t.c.foreground, t.dark ? 7 : 5.5, "transparent"),
  }));
}

/** An Electron accelerator as the platform writes it (⌃⌥⇧⌘ symbols on macOS). */
export const formatShortcut = (accelerator: string): string => {
  const mac = getDesktopApi()?.platform === "darwin";
  if (!mac) return accelerator.replace(/Control/g, "Ctrl");
  const symbols: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Command: "⌘", CommandOrControl: "⌘" };
  const parts = accelerator.split("+");
  const order = ["Control", "Alt", "Shift", "Command", "CommandOrControl"];
  const mods = parts.filter((part) => part in symbols).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const keys = parts.filter((part) => !(part in symbols));
  return `${mods.map((part) => symbols[part]).join("")}${keys.join("")}`;
};

/** Show Stella: start (or stop) a screen recording with your voice and drawings; its global shortcut on the right. */
function RecordScreenRow({ shortcut, onStart }: { shortcut?: string; onStart: () => void }) {
  const tk = useTokens();
  const t = useT();
  const l = menuLook(tk);
  const label = t("app.chat.addMenu.showStella");
  return (
    <row
      id="stella-menu-record-screen"
      role="menuitem"
      label={label}
      focusable
      w="full"
      h={36}
      px={10}
      gap={10}
      align="center"
      justify="between"
      radius={radius.lg}
      hover={l.hover}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.lg }}
      onPress={onStart}
    >
      <row align="center" gap={10} minW={0} shrink>
        <box w={16} h={16} center shrink={false}>
          <Icon icon={withStroke(Icons.stella.Record, 1.75)} size={15} color={tk.c.textWeak} hoverColor={tk.c.textStrong} />
        </box>
        <text {...ROW_LABEL} color={tk.c.textStrong} nowrap truncate>
          {label}
        </text>
      </row>
      {shortcut ? (
        <text {...ROW_LABEL} color={tk.c.textWeak} nowrap shrink={false}>
          {formatShortcut(shortcut)}
        </text>
      ) : null}
    </row>
  );
}

function ToggleRow({
  id,
  icon,
  label,
  checked,
  disabled = false,
  onToggle,
}: {
  id: string;
  icon: IconData;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const tk = useTokens();
  const l = menuLook(tk);
  return (
    <row
      id={id}
      role="menuitemcheckbox"
      checked={checked}
      disabled={disabled}
      focusable={!disabled}
      w="full"
      h={36}
      px={10}
      gap={10}
      align="center"
      justify="between"
      radius={radius.lg}
      hover={disabled ? undefined : l.hover}
      opacity={disabled ? 0.5 : 1}
      hoverGroup
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.lg }}
      onPress={disabled ? undefined : onToggle}
    >
      <row align="center" gap={10} minW={0} shrink>
        <box w={16} h={16} center shrink={false}>
          <Icon icon={withStroke(icon, 1.75)} size={15} color={checked ? tk.c.textStrong : tk.c.textWeak} hoverColor={tk.c.textStrong} />
        </box>
        <text {...ROW_LABEL} color={tk.c.textStrong} nowrap truncate>
          {label}
        </text>
      </row>
      <Switch id={`${id}-switch`} label={label} hideLabel checked={checked} disabled={disabled} onCheckedChange={onToggle} />
    </row>
  );
}

/** The dock's Stella menu: Record screen (Show Stella), then Stella's own switches. `onClose` closes the menu when a recording starts. */
export function StellaOptionsMenuBody({ onClose }: { onClose?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const recordScreen = useShowStellaStatus();
  const startRecording = useCallback(() => {
    onClose?.();
    void toggleShowStella();
  }, [onClose]);
  const [petVisible, setPetVisible] = useState(false);
  const [petPending, setPetPending] = useState(false);
  const readAloudEnabled = useSyncExternalStore(
    readAloudPrefStore.subscribe,
    readAloudPrefStore.getSnapshot,
    readAloudPrefStore.getServerSnapshot,
  );
  const voiceButtonShown = useRealtimeVoiceVisible();
  const [voicePending, setVoicePending] = useState(false);

  useEffect(() => {
    const companion = window.desktop?.companion;
    if (!companion) return;
    let live = true;
    void companion
      .getVisible()
      .then((res) => {
        if (live) setPetVisible(Boolean(res?.visible));
      })
      .catch(() => undefined);
    const unsub = companion.onVisibleChanged((res) => {
      if (live) setPetVisible(Boolean(res?.visible));
    });
    return () => {
      live = false;
      unsub();
    };
  }, []);

  const togglePet = useCallback(() => {
    const companion = window.desktop?.companion;
    if (!companion || petPending) return;
    const next = !petVisible;
    setPetVisible(next);
    setPetPending(true);
    void companion
      .setVisible(next)
      .then((res) => {
        if (res && typeof res.visible === "boolean") setPetVisible(res.visible);
      })
      .catch(() => {
        setPetVisible(!next);
      })
      .finally(() => setPetPending(false));
  }, [petPending, petVisible]);

  const toggleVoice = useCallback(() => {
    if (voicePending) return;
    setVoicePending(true);
    void setRealtimeVoiceVisible(!voiceButtonShown)
      .catch(() => undefined)
      .finally(() => setVoicePending(false));
  }, [voiceButtonShown, voicePending]);

  const toggleReadAloud = useCallback(() => {
    void setReadAloudEnabled(!readAloudEnabled);
  }, [readAloudEnabled]);

  return (
    <col w="full" pad={8} gap={2}>
      {recordScreen?.available ? (
        <>
          <RecordScreenRow shortcut={recordScreen.shortcut} onStart={startRecording} />
          <box h={1} mx={2} my={4} shrink={false} fill={tk.c.border} />
        </>
      ) : null}
      <ToggleRow id="stella-menu-pet" icon={PET_ICON} label={t("shell.stellaMenu.showPet")} checked={petVisible} disabled={!window.desktop?.companion} onToggle={togglePet} />
      <ToggleRow
        id="stella-menu-voice"
        icon={Icons.stella.AudioLines}
        label={t("shell.stellaMenu.liveVoice")}
        checked={voiceButtonShown}
        disabled={!platformCapabilities.realtimeVoice}
        onToggle={toggleVoice}
      />
      <ToggleRow id="stella-menu-read-aloud" icon={Icons.stella.Volume2} label={t("shell.stellaMenu.readAloud")} checked={readAloudEnabled} onToggle={toggleReadAloud} />
    </col>
  );
}
