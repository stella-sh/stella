// The call in the open conversation: nothing when there is none; a slim strip with who is in it
// and Join when I'm not; the stage when I am (the call page's video tiles in a slot over a
// resizable split with the conversation, the people in the call, and the call's controls).

import { memo, useEffect, useRef, useState } from "react";
import type { SocialPerson } from "@stella/contracts/backend/social";
import type { SocialCall } from "@stella/contracts/backend/social-calls";
import { useT, useTPlural } from "@/shared/i18n";
import { useBackendView, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { Icon, Popover, PopoverHeader } from "../../kit";
import { fontSize, look, radius, useTokens } from "../../theme";
import { PersonAvatar } from "../messages/PersonAvatar";
import { handleBesideName, nameInText } from "../messages/person-name";
import { calls, callDeviceId, canHostCalls, useCall, useIsSpeaking } from "./call-controller";
import { CallIcons } from "./call-icons";
import { callSplit, callUi, formatDuration, useCallSplit, useCallUi, useNow } from "./call-ui";
import { callLook, CameraButton, DeafenButton, LeaveButton, MuteButton, ScreenButton, SettingsButton, VolumeSlider } from "./CallControls";
import { RecordButton, RecordingMark } from "./ScreenRecord";
import { useCallsAvailable } from "./calls-available";

const NAME = look(fontSize.sm, 550, { lh: 1.3 });
const TITLE = look(fontSize.base, 600, { lh: 1.3, em: -0.005 });
const SMALL = look(fontSize.xs, 450, { lh: 1.35 });
const WIDE = 760;

/** The live `social.call` of a conversation (null when there is none, undefined while loading). */
export function useConversationCall(conversationId: string | null): SocialCall | null | undefined {
  const local = useLocalOwnerMode();
  const view = useBackendView("social.call", conversationId && !local ? { conversationId } : "skip");
  if (!conversationId) return null;
  const value = view.value;
  if (value === undefined) return undefined;
  return value && value.conversationId === conversationId ? value : null;
}

const hasVideo = (call: SocialCall | null, me: string | null, local: { camera: boolean; screen: boolean }) =>
  local.camera || local.screen || Boolean(call?.participants.some((p) => p.personId !== me && p.sessionId && (p.tracks.camera || p.tracks.screen)));

/** A face with the green ring that shows while that person speaks. */
export function SpeakingFace({ person, id, size, speaking }: { person: SocialPerson | undefined; id: string; size: number; speaking: boolean }) {
  const tk = useTokens();
  const l = callLook(tk);
  const ring = size + 6;
  return (
    <box w={ring} h={ring} center shrink={false}>
      <box absolute={{ left: 0, top: 0 }} w={ring} h={ring} radius={ring / 2} border={l.green} borderWidth={2} opacity={speaking ? 1 : 0} motion={{ dur: 0.12 }} inert />
      <PersonAvatar id={person?.id ?? id} name={person?.name ?? "?"} src={person?.avatarUrl} size={size} />
    </box>
  );
}

/** Up to `max` faces, overlapping, then "+n". */
export function FaceStack({ call, max = 4, size = 22, speaking = [] }: { call: SocialCall; max?: number; size?: number; speaking?: string[] }) {
  const tk = useTokens();
  const people = call.participants.slice(0, max);
  const more = call.participants.length - people.length;
  return (
    <row align="center" shrink={false}>
      {people.map((p, i) => (
        <box key={p.personId} ml={i === 0 ? 0 : -Math.round(size * 0.3)} radius={radius.full} border={tk.c.background} borderWidth={2}>
          <SpeakingFace person={call.people[p.personId]} id={p.personId} size={size} speaking={speaking.includes(p.personId)} />
        </box>
      ))}
      {more > 0 ? (
        <text {...SMALL} weight={600} color={tk.c.textWeak} ml={6} nowrap>
          {`+${more}`}
        </text>
      ) : null}
    </row>
  );
}

function JoinButton({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  const tk = useTokens();
  const l = callLook(tk);
  return (
    <row id={id} role="button" label={label} focusable h={32} pl={12} pr={14} gap={6} align="center" shrink={false} radius={radius.full} fill={l.green} hover={l.greenHover} pressScale={0.96} focusRing={{ width: 2, offset: 2, color: tk.c.ring }} noWindowDrag onPress={onPress}>
      <Icon icon={CallIcons.Phone} size={14} color={l.onGreen} />
      <text {...NAME} color={l.onGreen} nowrap>
        {label}
      </text>
    </row>
  );
}

/** Someone else's call in this conversation: who is in it, and Join. */
function CallStrip({ call }: { call: SocialCall }) {
  const t = useT();
  const tPlural = useTPlural();
  const tk = useTokens();
  const l = callLook(tk);
  const now = useNow();
  const local = useLocalOwnerMode();
  const mine = useBackendView("social.calls", local ? "skip" : {}).value?.mine;
  const elsewhere = mine?.conversationId === call.conversationId && mine.deviceId !== callDeviceId;
  const names = call.participants.map((p) => nameInText(call.people[p.personId], t("messages.someone")));
  const who = names.length === 1 ? names[0] : names.length === 2 ? t("calls.twoNames", { a: names[0], b: names[1] }) : tPlural("calls.namesAndMore", names.length - 2, { a: names[0], b: names[1] });
  return (
    <row id="call-strip" w="full" shrink={false} px={16} pt={10} pb={2}>
      <row w="full" h={52} pl={8} pr={10} gap={10} align="center" radius={radius["2xl"]} fill={l.greenSoft} enter={{ opacity: 0, y: -6, dur: 0.22 }}>
        <box w={34} h={34} center radius={radius.full} fill={l.green} shrink={false}>
          <Icon icon={CallIcons.Speaker} size={17} color={l.onGreen} />
        </box>
        <col grow={1} shrink minW={0}>
          <text {...TITLE} color={tk.c.textStrong} nowrap truncate>
            {elsewhere ? t("calls.elsewhere") : call.kind === "channel" ? t("calls.voiceGoingOn") : t("calls.goingOn")}
          </text>
          <text {...SMALL} color={tk.c.textWeak} nowrap truncate>
            {`${who} · ${formatDuration(now - call.startedAt)}`}
          </text>
        </col>
        <FaceStack call={call} max={5} size={24} />
        {canHostCalls() ? (
          <JoinButton id="call-strip-join" label={elsewhere ? t("calls.joinHere") : t("calls.join")} onPress={() => void calls.join(call.conversationId, { expectedCallId: call.callId })} />
        ) : (
          <text {...SMALL} color={tk.c.textWeak} nowrap shrink={false}>
            {t("calls.joinFromComputer")}
          </text>
        )}
      </row>
    </row>
  );
}

function EndedStrip({ durationMs }: { durationMs: number }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  return (
    <row id="call-ended" w="full" shrink={false} px={16} pt={10} pb={2}>
      <row w="full" h={40} px={14} gap={10} align="center" justify="center" radius={radius["2xl"]} fill={l.panel} border={l.hairline} enter={{ opacity: 0, dur: 0.2 }}>
        <Icon icon={CallIcons.PhoneOff} size={15} color={tk.c.textWeak} />
        <text {...NAME} color={tk.c.textBase} nowrap>
          {t("calls.ended")}
        </text>
        <text {...SMALL} features="'tnum' 1" color={tk.c.textWeaker} nowrap>
          {formatDuration(durationMs)}
        </text>
      </row>
    </row>
  );
}

function PersonChip({ call, personId, me, onMenu }: { call: SocialCall; personId: string; me: boolean; onMenu: () => void }) {
  const t = useT();
  const speaking = useIsSpeaking(personId);
  const tk = useTokens();
  const l = callLook(tk);
  const state = useCall();
  const p = call.participants.find((x) => x.personId === personId);
  const person = call.people[personId];
  const volume = state.prefs.volumes[personId] ?? 1;
  const screen = me ? state.screen : Boolean(p?.tracks.screen);
  const camera = me ? state.camera : Boolean(p?.tracks.camera);
  const muted = me ? state.prefs.muted || state.micProblem !== null : Boolean(p?.muted);
  const deafened = me ? state.prefs.deafened : Boolean(p?.deafened);
  const connecting = !me && p !== undefined && p.sessionId === null;
  const name = me ? t("calls.you") : (person?.name ?? t("messages.someone"));
  const guard = me ? null : handleBesideName(person);
  return (
    <row
      id={`call-person-${personId}`}
      role={me ? undefined : "button"}
      label={name}
      title={me ? undefined : t("calls.person.menu", { name: nameInText(person, t("messages.someone"), true) })}
      focusable={!me}
      h={36}
      pl={2}
      pr={12}
      gap={7}
      align="center"
      shrink={false}
      radius={radius.full}
      fill={l.control}
      hover={me ? undefined : l.controlHover}
      opacity={connecting ? 0.6 : 1}
      motion={{ dur: 0.16 }}
      onPress={me ? undefined : onMenu}
      onContextMenu={me ? undefined : () => onMenu()}
    >
      <SpeakingFace person={person} id={personId} size={26} speaking={speaking && !muted} />
      <text {...NAME} color={tk.c.textStrong} nowrap maxW={150} truncate>
        {name}
      </text>
      {guard ? (
        <text {...SMALL} color={tk.c.textWeak} nowrap shrink={false}>
          {guard}
        </text>
      ) : null}
      {screen ? <Icon icon={CallIcons.Screen} size={14} color={l.greenText} /> : null}
      <RecordingMark me={me} recording={Boolean(p?.recording)} name={name} />
      {camera ? <Icon icon={CallIcons.Video} size={14} color={tk.c.textWeak} /> : null}
      {deafened ? <Icon icon={CallIcons.HeadphonesOff} size={14} color={l.red} /> : muted ? <Icon icon={CallIcons.MicOff} size={14} color={l.red} /> : null}
      {!me && volume === 0 ? <Icon icon={CallIcons.SpeakerOff} size={14} color={tk.c.textWeak} /> : null}
    </row>
  );
}

function PersonVolume({ call, personId, open, onOpenChange }: { call: SocialCall; personId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useT();
  const tk = useTokens();
  const state = useCall();
  const person = call.people[personId];
  const name = person?.name ?? t("messages.someone");
  const inText = nameInText(person, t("messages.someone"), true);
  const guard = handleBesideName(person);
  const volume = state.prefs.volumes[personId] ?? 1;
  return (
    <Popover id={`call-person-volume-${personId}`} anchorTo={`call-person-${personId}`} open={open} onOpenChange={onOpenChange} side="bottom" align="start" width={260} label={t("calls.person.volume", { name: inText })}>
      <col w="full" gap={10}>
        <PopoverHeader
          title={guard ? `${name} ${guard}` : name}
          trailing={
            <text {...SMALL} features="'tnum' 1" color={tk.c.textWeak} nowrap>
              {`${Math.round(volume * 100)}%`}
            </text>
          }
        />
        <VolumeSlider id={`call-person-volume-slider-${personId}`} value={volume} label={t("calls.person.volume", { name: inText })} onChange={(v) => calls.setVolume(personId, v)} />
        <row w="full" justify="end">
          <box id={`call-person-mute-${personId}`} role="button" focusable h={28} px={10} center radius={radius.full} hover={callLook(tk).controlHover} onPress={() => calls.setVolume(personId, volume === 0 ? 1 : 0)}>
            <text {...NAME} color={tk.c.textBase} nowrap>
              {volume === 0 ? t("calls.person.unmuteForMe") : t("calls.person.muteForMe")}
            </text>
          </box>
        </row>
      </col>
    </Popover>
  );
}

function StatusLine({ call }: { call: SocialCall | null }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const state = useCall();
  const now = useNow();
  const alone = (call?.participants.length ?? 0) <= 1;
  const ringing = alone && (call?.ringing.length ?? 0) > 0;
  const label =
    state.phase === "joining" ? t("calls.connecting") : state.phase === "reconnecting" ? t("calls.reconnecting") : ringing ? t("calls.ringing") : alone ? t("calls.waiting") : formatDuration(now - (call?.startedAt ?? now));
  const live = state.phase === "connected";
  return (
    <row gap={6} align="center" shrink={false}>
      <box w={7} h={7} radius={radius.full} fill={live ? l.green : tk.c.textWeaker} loop={live ? undefined : { kind: "opacity", period: 1.2, low: 0.3, high: 1, essential: true }} />
      <text {...SMALL} weight={550} features="'tnum' 1" color={live ? l.greenText : tk.c.textWeak} nowrap>
        {label}
      </text>
    </row>
  );
}

function Controls() {
  return (
    <row gap={8} align="center" shrink={false}>
      <MuteButton />
      <DeafenButton />
      <CameraButton />
      <ScreenButton />
      <RecordButton />
      <SettingsButton />
      <box w={4} />
      <LeaveButton />
    </row>
  );
}

/** Drag to move the line between the stage and the conversation. */
function SplitHandle({ stageH }: { stageH: number }) {
  const t = useT();
  const tk = useTokens();
  const l = callLook(tk);
  const from = useRef<{ split: number; h: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <box
      id="call-split-handle"
      role="separator"
      label={t("calls.resize")}
      w="full"
      h={12}
      center
      cursor="rowResize"
      hoverGroup
      onDoublePress={() => callSplit.set(0.45, true)}
      onDrag={(d) => {
        if (d.phase === "start") {
          from.current = { split: callSplit.get(), h: Math.max(1, stageH) };
          setDragging(true);
        }
        const start = from.current;
        if (!start) return;
        callSplit.set((start.split * (start.h + d.dy)) / start.h, d.phase === "end");
        if (d.phase === "end") {
          from.current = null;
          setDragging(false);
        }
      }}
    >
      <box w={44} h={4} radius={radius.full} fill={dragging ? tk.c.textWeak : l.track} hoverColor={tk.c.textWeaker} motion={{ dur: 0.12 }} inert />
    </box>
  );
}

/** I'm in this conversation's call. */
function InCallStage({ conversationId }: { conversationId: string }) {
  const tk = useTokens();
  const l = callLook(tk);
  const state = useCall();
  const split = useCallSplit();
  const call = state.call;
  const video = hasVideo(call, state.me, { camera: state.camera, screen: state.screen });
  const [width, setWidth] = useState(0);
  const [stageH, setStageH] = useState(0);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  useEffect(() => {
    if (!video) callUi.clearSlot(conversationId);
  }, [video, conversationId]);
  useEffect(() => () => callUi.clearSlot(conversationId), [conversationId]);
  const people = call ? [...call.participants].sort((a, b) => Number(b.personId === state.me) - Number(a.personId === state.me) || a.joinedAt - b.joinedAt) : [];
  const wide = width >= WIDE;
  const peopleRow = (
    <box grow={1} minW={0} scrollX clipFade={[0, 0, 16, 0]}>
      <row w="fit" gap={6} align="center">
        {call
          ? people.map((p) => <PersonChip key={p.personId} call={call} personId={p.personId} me={p.personId === state.me} onMenu={() => setMenuFor(p.personId)} />)
          : null}
      </row>
    </box>
  );
  return (
    <col id="call-stage" w="full" shrink={false} h={video ? `${Math.round(split * 1000) / 10}%` : undefined} px={16} pt={10} onSize={(s) => setStageH(s.h)}>
      <col w="full" grow={video ? 1 : undefined} minH={0} radius={radius["2xl"]} fill={l.panel} border={l.hairline} pad={8} gap={8} onSize={(s) => setWidth(s.w)} enter={{ opacity: 0, y: -6, dur: 0.22 }}>
        {video ? (
          <box
            id="call-stage-slot"
            w="full"
            grow={1}
            minH={80}
            radius={radius.xl}
            fill={l.stage}
            onLayout={(r) => callUi.setSlot(conversationId, r)}
          />
        ) : null}
        {wide ? (
          <row w="full" h={44} pl={4} gap={14} align="center">
            {peopleRow}
            <StatusLine call={call} />
            <Controls />
          </row>
        ) : (
          <col w="full" gap={8} pl={4}>
            <row w="full" gap={10} align="center">
              {peopleRow}
              <StatusLine call={call} />
            </row>
            <row w="full" justify="center">
              <Controls />
            </row>
          </col>
        )}
      </col>
      {video ? <SplitHandle stageH={stageH} /> : <box h={4} />}
      {call && menuFor && call.participants.some((p) => p.personId === menuFor) ? <PersonVolume call={call} personId={menuFor} open onOpenChange={(open) => !open && setMenuFor(null)} /> : null}
    </col>
  );
}

const CallStageHere = memo(function CallStageHere({ conversationId }: { conversationId: string }) {
  const state = useCall();
  const ui = useCallUi();
  const mine = state.phase !== "idle" && state.conversationId === conversationId;
  const live = useConversationCall(mine ? null : conversationId);
  if (mine) return <InCallStage conversationId={conversationId} />;
  if (live && live.participants.length > 0) return <CallStrip call={live} />;
  if (ui.ended?.conversationId === conversationId) return <EndedStrip durationMs={ui.ended.durationMs} />;
  return null;
});
/** Nothing where the server has no calls. */
export const CallStage = memo(function CallStage(props: React.ComponentProps<typeof CallStageHere>) {
  return useCallsAvailable() ? <CallStageHere {...props} /> : null;
});
