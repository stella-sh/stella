import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useT, useTPlural } from "@/shared/i18n";
import { platformCapabilities } from "@/platform/capabilities";
import { requestDictationKey } from "@/chat/DictationKeyDialog";
import {
  acceptLiveControlDisclosure,
  liveControlBridge,
  RUNNING_PHASES,
  useLiveControlDisclosed,
  type LiveState,
  type LiveWindow,
} from "@/features/live-control/live-control-bridge";
import { LiveVoice, type HeardDirection } from "@/features/live-control/live-voice";
import { Button, ConfirmDialog, Icon, IconButton, Icons, SwitchTrack, TextField, withStroke, type IconData } from "../kit";
import { useLlmCredentials } from "@/global/settings/hooks/use-llm-credentials";
import { ProviderOnlyPicker } from "../settings/ProviderOnlyPicker";
import { APP_TRACKING, fontSize, look, mixOklch, radius, useTokens } from "../theme";
import { NOTICE_RADIUS, noticeSurface } from "./composer-notice-frame";
import { rune } from "./engine";

const TITLE = look(fontSize.base, 600, { lh: 1.45 });
const BODY = look(fontSize.base, 400, { lh: 1.45 });
const META = look(fontSize.sm, 400, { lh: 1.4 });
const LIST_MAX_H = 232;
const MOTION = { dur: 0.16, bounce: 0 } as const;

const STOP_WORDS = new Set(["stop", "stop it", "stop now", "cancel", "stop stop"]);
const PAUSE_WORDS = new Set(["pause", "wait", "hold on", "hang on"]);

const spokenCommand = (text: string): "stop" | "pause" | null => {
  const plain = text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();
  if (STOP_WORDS.has(plain)) return "stop";
  if (PAUSE_WORDS.has(plain)) return "pause";
  return null;
};

const FIREWORKS = "fireworks";
const FIREWORKS_OPTION = [{ key: FIREWORKS, label: "Fireworks" }] as const;

const hasFireworksKey = async (): Promise<boolean> => {
  const list = await window.desktop?.system?.listLlmCredentials?.().catch(() => []);
  return (list ?? []).some((entry) => entry.provider === FIREWORKS && entry.status === "active");
};

const PHASE_ICON: Record<LiveState["phase"], IconData> = {
  idle: Icons.stella.AppWindowMac,
  watching: Icons.stella.Eye,
  acting: Icons.stella.LoaderCircle,
  confirm: Icons.stella.CircleQuestionMark,
  paused: Icons.stella.Pause,
  done: Icons.stella.CheckCircle2,
  error: Icons.stella.AlertCircle,
};

const windowName = (window: LiveWindow) => (window.title && window.title !== window.app ? `${window.app} — ${window.title}` : window.app);

export const LiveControlCard = memo(function LiveControlCard({ onClose }: { onClose: () => void }) {
  const t = useT();
  const tPlural = useTPlural();
  const tokens = useTokens();
  const surface = noticeSurface(tokens);
  const disclosed = useLiveControlDisclosed();
  const bridge = liveControlBridge();
  const fieldId = "live-control:direction";

  const [live, setLive] = useState<LiveState | null>(null);
  const [target, setTarget] = useState<LiveWindow | null>(null);
  const [picking, setPicking] = useState(true);
  const [windows, setWindows] = useState<LiveWindow[] | null>(null);
  const [loadingWindows, setLoadingWindows] = useState(false);
  const [draft, setDraft] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [voiceOn, setVoiceOn] = useState(false);
  const [partial, setPartial] = useState("");
  const [fireworks, setFireworks] = useState(false);
  const [fireworksKey, setFireworksKey] = useState(false);
  const [connectingFireworks, setConnectingFireworks] = useState(false);
  const [forgetOpen, setForgetOpen] = useState(false);
  const forgetOpenRef = useRef(false);
  forgetOpenRef.current = forgetOpen;
  const { removeApiKey } = useLlmCredentials();
  const fireworksRef = useRef(false);
  fireworksRef.current = fireworks;
  const awaitingFireworks = connectingFireworks && !fireworks;
  const awaitingFireworksRef = useRef(false);
  awaitingFireworksRef.current = awaitingFireworks;

  const liveRef = useRef<LiveState | null>(null);
  const voiceRef = useRef<LiveVoice | null>(null);
  const targetRef = useRef<LiveWindow | null>(null);
  targetRef.current = target;

  const apply = useCallback((next: LiveState) => {
    const current = liveRef.current;
    if (current && next.revision < current.revision) return;
    liveRef.current = next;
    setLive(next);
    if (next.window && RUNNING_PHASES.has(next.phase)) {
      setTarget((prev) => (prev?.id === next.window!.id ? prev : next.window!));
      setPicking(false);
    }
  }, []);

  const fail = useCallback((error: unknown) => {
    setFailure((error as Error)?.message || t("app.chat.liveControl.failed"));
  }, [t]);

  const call = useCallback(
    (run: (api: NonNullable<typeof bridge>) => Promise<LiveState>) => {
      const api = liveControlBridge();
      if (!api) return;
      setFailure(null);
      void run(api).then(apply, fail);
    },
    [apply, fail],
  );

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const leaseRef = useRef<string | null>(null);
  const voiceTokenRef = useRef(0);
  const dropLease = useCallback(() => {
    const lease = leaseRef.current;
    leaseRef.current = null;
    if (lease) void liveControlBridge()?.unlisten({ lease }).catch(() => undefined);
  }, []);
  const releaseVoice = useCallback(() => {
    voiceTokenRef.current += 1;
    voiceRef.current?.stop();
    dropLease();
    setVoiceOn(false);
  }, [dropLease]);

  const closeNow = useCallback(() => {
    releaseVoice();
    liveRef.current = null;
    setTarget(null);
    onCloseRef.current();
  }, [releaseVoice]);

  useEffect(() => {
    if (!bridge) return;
    const off = bridge.onChanged((next: LiveState) => {
      const current = liveRef.current;
      if (current && next.revision < current.revision) return;
      if (next.phase === "idle") return closeNow();
      if (next.takenOver) releaseVoice();
      apply(next);
    });
    void bridge.status().then(apply, () => undefined);
    return off;
  }, [apply, bridge, closeNow, releaseVoice]);

  const loadWindows = useCallback(() => {
    const api = liveControlBridge();
    if (!api) return;
    setLoadingWindows(true);
    void api.windows().then(
      (list) => {
        setWindows(list);
        setLoadingWindows(false);
      },
      (error) => {
        setWindows([]);
        setLoadingWindows(false);
        fail(error);
      },
    );
  }, [fail]);

  useEffect(() => {
    if (disclosed && picking) loadWindows();
  }, [disclosed, loadWindows, picking]);

  const direct = useCallback(
    (text: string, voiceLease?: string) => {
      const window = targetRef.current;
      const direction = text.trim();
      if (!window || !direction || awaitingFireworksRef.current) return;
      if (!voiceLease) setDraft("");
      const request = {
        windowId: window.id,
        direction,
        ...(fireworksRef.current ? { fireworks: true } : {}),
        ...(voiceLease ? { voiceLease } : {}),
      };
      call((api) =>
        api.direct(request).catch((error: unknown) => {
          if (voiceLease && leaseRef.current === voiceLease) releaseVoice();
          throw error;
        }),
      );
    },
    [call, releaseVoice],
  );

  const pause = useCallback(() => call((api) => api.pause()), [call]);
  const stop = useCallback(() => {
    closeNow();
    void liveControlBridge()?.stop().catch(() => undefined);
  }, [closeNow]);

  const pauseByHand = useCallback(() => {
    releaseVoice();
    pause();
  }, [pause, releaseVoice]);

  useEffect(() => {
    let live = true;
    void hasFireworksKey().then((present) => {
      if (live) setFireworksKey(present);
    });
    return () => {
      live = false;
    };
  }, []);

  const chooseFireworks = useCallback(
    (on: boolean) => {
      const phase = liveRef.current?.phase;
      if (phase && RUNNING_PHASES.has(phase)) return;
      releaseVoice();
      if (!on) {
        setFireworks(false);
        setConnectingFireworks(false);
        return;
      }
      if (fireworksKey) setFireworks(true);
      else setConnectingFireworks(true);
    },
    [fireworksKey, releaseVoice],
  );

  const onFireworksConnected = useCallback(() => {
    void hasFireworksKey().then((present) => {
      setFireworksKey(present);
      if (!present) return;
      setConnectingFireworks(false);
      setFireworks(true);
    });
  }, []);

  const forgetFireworksKey = useCallback(async () => {
    await removeApiKey(FIREWORKS);
    setFireworks(false);
    setConnectingFireworks(false);
    setFireworksKey(await hasFireworksKey());
  }, [removeApiKey]);

  const submitTyped = useCallback(
    (text: string) => {
      if (!text.trim()) return;
      releaseVoice();
      direct(text);
    },
    [direct, releaseVoice],
  );

  const onHeard = useCallback(
    (heard: HeardDirection) => {
      const command = spokenCommand(heard.text);
      if (command === "stop") return stop();
      if (command === "pause") {
        if (liveRef.current && RUNNING_PHASES.has(liveRef.current.phase)) pause();
        return;
      }
      const lease = leaseRef.current;
      if (!lease) return;
      if (heard.clear) return direct(heard.text, lease);
      setDraft((prev) => (prev.trim() ? `${prev.trimEnd()} ${heard.text}` : heard.text));
      void rune().focus(fieldId);
    },
    [direct, pause, stop],
  );

  const voiceEvents = useRef({ onHeard, pause });
  voiceEvents.current = { onHeard, pause };
  const voice = (voiceRef.current ??= new LiveVoice({
    onListening: (on) => {
      setListening(on);
      if (on) return;
      setVoiceOn(false);
      dropLease();
    },
    onPartial: setPartial,
    onSpeech: () => {
      const phase = liveRef.current?.phase;
      if (phase === "watching" || phase === "acting") voiceEvents.current.pause();
    },
    onHeard: (heard) => voiceEvents.current.onHeard(heard),
    onNeedsKey: () => {
      setVoiceOn(false);
      requestDictationKey();
    },
    onFailed: (message) => {
      setVoiceOn(false);
      setFailure(message || t("app.chat.liveControl.voiceFailed"));
    },
  }));

  const toggleVoice = useCallback(() => {
    const dictationApi = window.desktop?.dictation;
    if (voice.active || voiceOn) {
      const wasListening = voice.active;
      releaseVoice();
      if (wasListening) dictationApi?.playSound({ sound: "stopRecording" });
      return;
    }
    if (awaitingFireworksRef.current) return;
    const target = targetRef.current;
    const api = liveControlBridge();
    if (!target || !api?.listen) {
      setFailure(t("app.chat.liveControl.voiceFailed"));
      return;
    }
    const token = ++voiceTokenRef.current;
    setFailure(null);
    setVoiceOn(true);
    void api.listen({ windowId: target.id }).then(
      (lease) => {
        if (token !== voiceTokenRef.current || targetRef.current?.id !== target.id || awaitingFireworksRef.current) {
          void api.unlisten({ lease }).catch(() => undefined);
          return;
        }
        leaseRef.current = lease;
        dictationApi?.playSound({ sound: "startRecording" });
        voice.start();
      },
      (error: unknown) => {
        if (token !== voiceTokenRef.current) return;
        setVoiceOn(false);
        fail(error);
      },
    );
  }, [fail, releaseVoice, t, voice, voiceOn]);

  useEffect(
    () => () => {
      releaseVoice();
      void liveControlBridge()?.stop().catch(() => undefined);
    },
    [releaseVoice],
  );

  const phase = live?.phase ?? "idle";
  const running = RUNNING_PHASES.has(phase);
  const active = running || phase === "paused";

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || forgetOpenRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      stop();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [stop]);

  const choose = useCallback((window: LiveWindow) => {
    releaseVoice();
    setTarget(window);
    setPicking(false);
    setFailure(null);
    setTimeout(() => void rune().focus(fieldId), 0);
  }, [releaseVoice]);

  if (!bridge) return null;

  const c = tokens.c;
  const status = live && target && (live.window ? live.window.id === target.id : phase === "error") && (phase !== "idle" || live.message) ? live : null;
  const hostError = phase === "error" && live?.message && !status ? live.message : null;
  const placeholder = voiceOn
    ? partial || t("app.chat.liveControl.listening")
    : running
      ? t("app.chat.liveControl.steerPlaceholder")
      : phase === "paused"
        ? t("app.chat.liveControl.pausedPlaceholder")
        : t("app.chat.liveControl.directPlaceholder", { app: target?.app ?? "" });

  const header = (
    <row w="full" align="center" gap={8} minH={28}>
      <Icon icon={withStroke(Icons.stella.AppWindowMac, 1.75)} size={14} color={c.textMuted} />
      <text {...TITLE} tracking={APP_TRACKING} color={c.textStrong} nowrap shrink={false}>
        {t("app.chat.liveControl.title")}
      </text>
      {target && !picking ? (
        <text {...BODY} tracking={APP_TRACKING} color={c.textWeak} nowrap truncate grow={1} shrink minW={0}>
          {windowName(target)}
        </text>
      ) : (
        <box grow={1} />
      )}
      {target && !picking && !running ? (
        <Button variant="ghost" size="sm" onPress={() => {
          releaseVoice();
          setPicking(true);
        }}>
          {t("app.chat.liveControl.change")}
        </Button>
      ) : null}
      <IconButton icon={Icons.stella.X} size="sm" label={active ? t("app.chat.liveControl.stopAndClose") : t("common.close")} onPress={stop} />
    </row>
  );

  let body;
  if (!disclosed) {
    body = (
      <col w="full" gap={12}>
        <col w="full" gap={6}>
          {[t("app.chat.liveControl.disclosure.window"), t("app.chat.liveControl.disclosure.ai"), t("app.chat.liveControl.disclosure.takeOver")].map((line) => (
            <text key={line} {...BODY} tracking={APP_TRACKING} color={c.textBase}>
              {line}
            </text>
          ))}
        </col>
        <row w="full" justify="end" gap={8}>
          <Button variant="ghost" size="sm" onPress={stop}>
            {t("app.chat.liveControl.notNow")}
          </Button>
          <Button variant="primary" size="sm" autoFocus onPress={acceptLiveControlDisclosure}>
            {t("app.chat.liveControl.turnOn")}
          </Button>
        </row>
      </col>
    );
  } else if (picking || !target) {
    body = (
      <col w="full" gap={6}>
        <row w="full" align="center" gap={8} minH={28}>
          <text {...META} tracking={APP_TRACKING} color={c.textWeak} grow={1}>
            {t("app.chat.liveControl.pickWindow")}
          </text>
          <IconButton icon={Icons.stella.RefreshCw} size="sm" label={t("app.chat.liveControl.refresh")} busy={loadingWindows} onPress={loadWindows} />
        </row>
        <col w="full" maxH={LIST_MAX_H} scrollY radius={radius.lg} border={c.border} clip={radius.lg} role="radiogroup" label={t("app.chat.liveControl.pickWindow")}>
          {windows === null ? (
            <row w="full" h={44} center>
              <Icon icon={Icons.stella.LoaderCircle} size={14} color={c.textMuted} spin={0.9} />
            </row>
          ) : windows.length === 0 ? (
            <row w="full" h={44} center px={12}>
              <text {...BODY} tracking={APP_TRACKING} color={c.textWeak}>
                {t("app.chat.liveControl.noWindows")}
              </text>
            </row>
          ) : (
            windows.map((window, index) => {
              const selected = target?.id === window.id;
              return (
                <row
                  key={window.id}
                  w="full"
                  align="center"
                  gap={10}
                  minH={40}
                  px={12}
                  py={6}
                  role="radio"
                  checked={selected}
                  label={windowName(window)}
                  focusable
                  cursor="pointer"
                  fill={selected ? mixOklch(c.foreground, tokens.dark ? 8 : 5, "transparent") : undefined}
                  hover={c.ghostHover}
                  press={c.ghostPress}
                  borderSides={index === 0 ? undefined : [1, 0, 0, 0]}
                  border={index === 0 ? undefined : c.border}
                  keys={["Enter", " "]}
                  onKey={() => choose(window)}
                  onPress={() => choose(window)}
                >
                  <col grow={1} shrink minW={0}>
                    <text {...TITLE} tracking={APP_TRACKING} color={c.textStrong} nowrap truncate>
                      {window.app}
                    </text>
                    {window.title && window.title !== window.app ? (
                      <text {...META} tracking={APP_TRACKING} color={c.textWeak} nowrap truncate>
                        {window.title}
                      </text>
                    ) : null}
                  </col>
                  {selected ? <Icon icon={Icons.stella.Check} size={14} color={c.textStrong} /> : null}
                </row>
              );
            })
          )}
        </col>
      </col>
    );
  } else {
    const meta = status && status.actions > 0
      ? [tPlural("app.chat.liveControl.actions", status.actions), status.latencyMs !== undefined ? t("app.chat.liveControl.latency", { ms: Math.round(status.latencyMs) }) : null].filter(Boolean).join(" · ")
      : "";
    const approval = phase === "confirm" ? live?.approval : undefined;
    body = (
      <col w="full" gap={10}>
        {status ? (
          <row w="full" align="start" gap={8} motion={MOTION}>
            <box h={TITLE.lineHeight} center shrink={false}>
              <Icon icon={PHASE_ICON[phase]} size={14} color={phase === "error" ? c.destructive : c.textMuted} spin={phase === "acting" ? 0.9 : undefined} />
            </box>
            <text {...BODY} tracking={APP_TRACKING} color={c.textStrong} grow={1} shrink minW={0} maxLines={3} truncate selectable>
              {status.message || t(`app.chat.liveControl.phase.${phase}`)}
            </text>
            {meta ? (
              <text {...META} tracking={APP_TRACKING} color={c.textWeak} features="'tnum' 1" nowrap shrink={false} mt={1}>
                {meta}
              </text>
            ) : null}
          </row>
        ) : null}
        {approval ? (
          <col w="full" gap={10} pad={12} radius={radius.xl} fill={mixOklch(c.foreground, tokens.dark ? 6 : 3.5, "transparent")} role="group" label={t("app.chat.liveControl.confirmTitle")}>
            <col w="full" gap={2}>
              <text {...META} tracking={APP_TRACKING} color={c.textWeak}>
                {t("app.chat.liveControl.confirmTitle")}
              </text>
              <text {...BODY} tracking={APP_TRACKING} color={c.textStrong} selectable>
                {approval.description}
              </text>
            </col>
            <row w="full" justify="end" gap={8}>
              <Button variant="secondary" size="sm" onPress={pauseByHand}>
                {t("app.chat.liveControl.deny")}
              </Button>
              <Button variant="primary" size="sm" onPress={() => call((api) => api.confirm({ ticket: approval.ticket }))}>
                {t("app.chat.liveControl.allow")}
              </Button>
            </row>
          </col>
        ) : null}
        <TextField
          id={fieldId}
          value={draft}
          placeholder={placeholder}
          label={t("app.chat.liveControl.directionLabel")}
          hideLabel
          onValueChange={setDraft}
          onSubmit={submitTyped}
          onEscape={stop}
          disabled={awaitingFireworks}
          trailing={
            <row align="center" gap={2} mr={-8} shrink={false}>
              {platformCapabilities.dictation ? (
                <IconButton
                  icon={Icons.stella.Mic}
                  size="sm"
                  active={voiceOn}
                  disabled={awaitingFireworks}
                  color={listening ? c.interactive : undefined}
                  label={voiceOn ? t("app.chat.liveControl.voiceOff") : t("app.chat.liveControl.voiceOn")}
                  onPress={toggleVoice}
                />
              ) : null}
              <IconButton
                icon={Icons.stella.ArrowUp}
                size="sm"
                variant={draft.trim() ? "primary" : "ghost"}
                disabled={!draft.trim() || awaitingFireworks}
                label={running ? t("app.chat.liveControl.steer") : t("app.chat.liveControl.send")}
                onPress={() => submitTyped(draft)}
              />
            </row>
          }
        />
        <col w="full" gap={8}>
          <row w="full" align="center" gap={10} opacity={running ? 0.45 : undefined}>
            <text {...BODY} tracking={APP_TRACKING} color={c.textBase} grow={1} shrink minW={0} minH={24} onPress={running ? undefined : () => chooseFireworks(!(fireworks || connectingFireworks))}>
              {t("app.chat.liveControl.fireworks.label")}
            </text>
            <SwitchTrack id="live-control:fireworks" label={t("app.chat.liveControl.fireworks.label")} checked={fireworks || connectingFireworks} disabled={running} onToggle={() => chooseFireworks(!(fireworks || connectingFireworks))} />
          </row>
          {fireworks || connectingFireworks ? (
            <row w="full" align="start" gap={8}>
              <text {...META} tracking={APP_TRACKING} color={c.textWeak} grow={1} shrink minW={0}>
                {t("app.chat.liveControl.fireworks.disclosure")}
              </text>
              {fireworks && fireworksKey && !running ? (
                <Button variant="ghost" size="sm" onPress={() => setForgetOpen(true)}>
                  {t("app.chat.liveControl.fireworks.forget")}
                </Button>
              ) : null}
            </row>
          ) : null}
          <ConfirmDialog
            id="live-control:forget-fireworks"
            open={forgetOpen}
            onOpenChange={setForgetOpen}
            title={t("app.chat.liveControl.fireworks.forgetTitle")}
            body={t("app.chat.liveControl.fireworks.forgetBody")}
            confirmLabel={t("app.chat.liveControl.fireworks.forgetConfirm")}
            onConfirm={forgetFireworksKey}
          />
          {connectingFireworks && !fireworks ? (
            <ProviderOnlyPicker providers={FIREWORKS_OPTION} value="" onSelect={onFireworksConnected} ariaLabel={t("app.chat.liveControl.fireworks.label")} />
          ) : null}
        </col>
        {active ? (
          <row w="full" align="center" justify="end" gap={8}>
            <text {...META} tracking={APP_TRACKING} color={c.textWeaker} grow={1} shrink minW={0} nowrap truncate>
              {t("app.chat.liveControl.takeOverHint")}
            </text>
            {running ? (
              <Button variant="ghost" size="sm" icon={Icons.stella.Pause} onPress={pauseByHand}>
                {t("app.chat.liveControl.pause")}
              </Button>
            ) : null}
            <Button variant="secondary" size="sm" icon={Icons.stella.Square} onPress={stop}>
              {t("app.chat.liveControl.stop")}
            </Button>
          </row>
        ) : null}
      </col>
    );
  }

  return (
    <col
      w="full"
      gap={8}
      pt={8}
      pb={14}
      pl={14}
      pr={10}
      radius={NOTICE_RADIUS}
      fill={surface.fill}
      border={surface.border}
      shadows={surface.shadows}
      role="region"
      keys={forgetOpen ? undefined : ["Escape"]}
      onKey={forgetOpen ? undefined : stop}
      label={t("app.chat.liveControl.title")}
      enter={{ opacity: 0, y: 6, dur: 0.2, bounce: 0 }}
      layout={MOTION.dur}
    >
      {header}
      <col w="full" pr={4}>
        {body}
      </col>
      {failure || hostError ? (
        <text {...META} tracking={APP_TRACKING} color={c.destructive} pr={4} selectable>
          {failure ?? hostError}
        </text>
      ) : null}
    </col>
  );
});
