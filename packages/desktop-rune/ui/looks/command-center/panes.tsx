import React, { memo, useMemo, useRef } from "react";
import { formatNextRun } from "@stella/contracts/schedule-format";
import { isEventIdle } from "@stella/contracts/schedule-triggers";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { deriveTopLevelActivityTasks } from "@/features/chat/lib/event-transforms";
import { setNotificationPanelOpen, useNotifications } from "@/features/notifications/notification-store";
import { useT } from "@/shared/i18n";
import type { BoxProps, VectorPath } from "../../rune";
import { minimizedTray } from "../../shell/dock/minimized-tray-store";
import { stellaBubbleMenu } from "../../shell/topbar/stella-bubble-menu";
import { useActivity } from "../../shell/workspace/ActivityParts";
import { useMinute, useRecentlyDoneTasks, useUpcomingSchedules } from "../live";
import { Code, Figures, Gloss, PLATE_TRIM, Plate, Solid, Tag, figure, slab, useAccent, useEl, useFrame, type El } from "./kit";
import { FRAME_MS, ops } from "./ops";
import { C, TEXT, pad, stripes } from "./palette";
import { CLOCK_VIEW, clockPath } from "./segments";
import { useSent } from "./signals";
import type { Words } from "./words";

const PAD = 11;
const keyOf = (id: string) => id.replace(/[^\w-]/gu, "_").slice(-40);
const upper = (label: string) => label.toLocaleUpperCase();
const clockOf = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours(), 2)}:${pad(d.getMinutes(), 2)}`;
};

type Unit = { id: string; code: string; title: string; note?: string; state: "working" | "done"; time: string; since?: number };

/** How long since `at`, to the second: T+MM:SS, with hours once there are any. */
const running = (at: number) => {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
  return s >= 3600 ? `T+${pad(Math.floor(s / 3600), 2)}:${pad(Math.floor(s / 60) % 60, 2)}:${pad(s % 60, 2)}` : `T+${pad(Math.floor(s / 60), 2)}:${pad(s % 60, 2)}`;
};

/** What Stella has out: the running tasks, then the ones that finished in the last half hour. */
export function useUnits(): { units: Unit[]; active: number; done: number } {
  const chat = useChatRuntime();
  const conversationId = useUiState().state.conversationId;
  const tasks = chat.conversation.tasks;
  const model = useActivity(conversationId, tasks);
  const finished = useRecentlyDoneTasks();
  return useMemo(() => {
    const byId = new Map(deriveTopLevelActivityTasks(tasks).map((task) => [task.id, task]));
    const units: Unit[] = [];
    const code = () => `U-${pad(units.length + 1, 2)}`;
    for (const entry of model.workingEntries) {
      const task = byId.get(entry.id);
      units.push({ id: entry.id, code: code(), title: entry.title, note: task?.statusText?.trim(), state: "working", time: "", since: task?.startedAtMs });
    }
    for (const task of finished) units.push({ id: task.id, code: code(), title: task.title, state: "done", time: clockOf(task.at) });
    return { units, active: model.workingEntries.length, done: finished.length };
  }, [finished, model, tasks]);
}
/** A sub-plate's head: its name on a solid tag, its second voice, and a figure at the far end, over a rule. */
function SubHead({ name, jp, children }: { name: string; jp: string; children?: React.ReactNode }) {
  const accent = useAccent();
  return (
    <row w="full" h={24} pb={5} gap={7} align="center" shrink={false} border={accent.rule} borderSides={[0, 0, 1, 0]} inert>
      <Solid tone={accent.hot} size={12}>
        {name}
      </Solid>
      <Gloss jp={jp} size={10.5} color={accent.dim} />
      <box grow={1} minW={0} />
      {children}
    </row>
  );
}

const BADGE = { working: [C.orange, C.black, C.orange], done: [C.greenDeep, C.green, C.green] } as const;

function UnitRow({ unit, word }: { unit: Unit; word: string }) {
  const [fill, ink, edge] = BADGE[unit.state];
  const live = unit.state !== "done";
  const clock = useEl();
  const shown = useRef("");
  useFrame(() => {
    if (!unit.since) return;
    const text = running(unit.since);
    if (text === shown.current) return;
    shown.current = text;
    clock.current?.set({ children: text });
  });
  return (
    <row
      id={`ops-unit-${keyOf(unit.id)}`}
      role="button"
      label={unit.title}
      focusable
      w="full"
      h={28}
      px={7}
      gap={8}
      align="center"
      shrink={false}
      fill={live ? C.orangeDeep : "#0D0906"}
      border={live ? C.orange : "#331A05"}
      borderWidth={1}
      hoverFill={C.panelUp}
      cursor="pointer"
      onPress={() => stellaBubbleMenu.set(true)}
    >
      <Code size={10.5} weight={700} color={C.amber} inert>
        {unit.code}
      </Code>
      <row h={16} px={5} align="center" fill={fill} border={edge} borderWidth={1} shrink={false} inert>
        <Tag size={11} color={ink}>
          {word}
        </Tag>
      </row>
      <text family={TEXT} size={12} lineHeight={16} color="#E2DBD0" grow={1} shrink minW={0} nowrap truncate inert>
        {unit.title}
      </text>
      <Code ref={clock} size={10.5} weight={live ? 700 : 400} color={live ? C.amber : C.textWeak} shrink={false} inert>
        {unit.since ? running(unit.since) : unit.time}
      </Code>
    </row>
  );
}

/** The units Stella has out, with their condition. A unit opens the Progress popover. Nothing out is one line saying so. */
export const Units = memo(function Units({ t, limit, ...rest }: { t: Words; limit: number } & BoxProps) {
  const { units, active, done } = useUnits();
  const accent = useAccent();
  const words = { working: t.working, done: t.done };
  const shown = units.slice(0, limit);
  return (
    <Plate id="ops-units" inner={{ px: PAD, pt: 9, pb: 10, gap: 6 }} {...rest}>
      <SubHead name={t.units} jp="稼働任務">
        <Code size={10.5} weight={700} color={accent.gold}>{`${pad(active, 2)} ${t.active}${done ? ` · ${pad(done, 2)} ${t.done}` : ""}`}</Code>
      </SubHead>
      {shown.length === 0 ? (
        <col w="full" grow={1} minH={28} center gap={4} fill="#0D0906" border="#331A05" borderWidth={1} inert>
          <Gloss jp="待機" size={18} color={C.orangeDim} tracking={6} />
          <Tag size={11.5} color={C.orangeDim} tracking={1.4} maxW="92%" truncate>
            {t.noUnits}
          </Tag>
        </col>
      ) : (
        shown.map((unit) => <UnitRow key={unit.id} unit={unit} word={words[unit.state]} />)
      )}
      {units.length > shown.length ? <Code size={10} color={C.textWeak} inert>{`+${pad(units.length - shown.length, 2)} ${t.more}`}</Code> : null}
    </Plate>
  );
});

/** When the next scheduled run falls, or 0. */
export function useNextRun(): number {
  const jobs = useUpcomingSchedules();
  return jobs.find((job) => !isEventIdle(job.nextRunAtMs))?.nextRunAtMs ?? 0;
}

const GHOST: VectorPath[] = [{ d: clockPath("888888", true), fill: "#2A1705" }];
const MODE_H = 20;
const MODES = ["rest", "launch", "analysis", "alert"] as const;
const MODE_TONE = { rest: C.green, launch: C.orange, analysis: C.orange, alert: C.red } as const;
const modeCell = (w: number, tone?: string): VectorPath[] => (tone ? slab(w, MODE_H, tone) : slab(w, MODE_H, C.panelUp, "#4A2506"));
const SEAL_STRIPE = stripes(18, 44, 10);

/**
 * The display's first plate: the time left to the next scheduled run in a seven-segment face, the
 * run after it, and the console's condition on a strip of four cells. It opens the schedule.
 */
export const MissionClock = memo(function MissionClock({ w, t }: { w: number; t: Words }) {
  const tr = useT();
  const jobs = useUpcomingSchedules();
  const minute = useMinute();
  const face = useEl();
  const cells = useRef<El[]>([]);
  const names = useRef<El[]>([]);
  const shown = useRef({ digits: "", mode: "", cw: 0 });
  const accent = useAccent();
  const timed = jobs.filter((job) => !isEventIdle(job.nextRunAtMs));
  const next = timed[0];
  const after = jobs.find((job) => job !== next);
  const at = next?.nextRunAtMs ?? 0;
  const days = at - minute >= 100 * 3_600_000;
  const inner = w - PLATE_TRIM - 28;
  const fw = Math.min(318, after ? inner - 150 : inner);
  const fh = Math.round((fw * CLOCK_VIEW[1]) / CLOCK_VIEW[0]);
  const cw = Math.floor((inner - 15) / 4);
  const words = [t.standby, t.transmit, t.analysis, t.alert];

  useFrame(() => {
    const s = shown.current;
    let digits = "";
    if (at) {
      const left = Math.max(0, Math.floor((at - Date.now()) / 1000));
      digits = days ? pad(Math.floor(left / 86_400), 2) + pad(Math.floor(left / 3600) % 24, 2) + pad(Math.floor(left / 60) % 60, 2) : pad(Math.floor(left / 3600), 2) + pad(Math.floor(left / 60) % 60, 2) + pad(left % 60, 2);
    }
    const mode = ops.phase === "clear" ? "rest" : ops.phase;
    const lit = digits + (mode === "alert" ? "!" : "");
    if (lit !== s.digits) {
      s.digits = lit;
      face.current?.set({ paths: digits ? [{ d: clockPath(digits, true), fill: mode === "alert" ? C.red : C.amber }] : [] });
    }
    if (mode !== s.mode || cw !== s.cw) {
      s.mode = mode;
      s.cw = cw;
      MODES.forEach((name, k) => {
        cells.current[k]?.set({ paths: modeCell(cw, name === mode ? MODE_TONE[name] : undefined) });
        names.current[k]?.set({ color: name === mode ? C.black : "#6B533B" });
      });
    }
  });

  return (
    <Plate id="ops-clock" w={w} role="button" label={upper(tr("global.schedule.dialogTitle"))} focusable cursor="pointer" onPress={() => minimizedTray.openSection("schedule")} inner={{ px: 14, pt: 10, pb: 10 }}>
      <row w="full" gap={10} align="stretch" justify="between" mb={6} inert>
        <col justify="center" gap={2} grow={1} shrink minW={0}>
          <Tag size={12} color={accent.hot} tracking={1.7} truncate>{`${t.clock} // ${next ? t.nextRun : t.noRun}`}</Tag>
          {next ? (
            <text family={TEXT} size={13.5} weight={600} lineHeight={18} color={C.text} nowrap truncate>{`T- ${next.name}`}</text>
          ) : null}
        </col>
        <row shrink={false} border={accent.hot} borderWidth={1.5} h={36}>
          <col px={9} center fill="#140B03">
            <Gloss jp="予定時刻" en={t.clock} size={14} color={accent.gold} />
            <Tag size={10.5} color={accent.hot}>
              {days ? "DAY:HRS:MIN" : "HRS:MIN:SEC"}
            </Tag>
          </col>
          <box w={18} selfAlign="stretch" clip={0} border={accent.hot} borderSides={[0, 0, 0, 1.5]}>
            <vector key={accent.hot} absolute={{ left: 0, top: 0 }} w={18} h={44} viewBox={[18, 44]} paths={[{ d: SEAL_STRIPE, fill: accent.hot }]} cache />
          </box>
        </row>
      </row>
      <row w="full" gap={12} align="center" py={4} inert>
        <box w={fw} h={fh} shrink={false}>
          <vector absolute={{ left: 0, top: 0 }} w={fw} h={fh} viewBox={CLOCK_VIEW} paths={GHOST} cache />
          <vector ref={face} absolute={{ left: 0, top: 0 }} w={fw} h={fh} viewBox={CLOCK_VIEW} paths={[]} />
        </box>
        {after ? (
          <col grow={1} shrink minW={0} pl={12} gap={4} border="#3D1F05" borderSides={[0, 0, 0, 1.5]}>
            <Code size={10} color={C.textWeak} tracking={0.8}>
              {t.nextRun} +1
            </Code>
            <text family={TEXT} size={12.5} weight={600} lineHeight={16} color="#D8CFC2" nowrap truncate>
              {after.name}
            </text>
            <Code size={11} weight={600} color={C.amber}>
              {isEventIdle(after.nextRunAtMs) ? "EVT" : upper(formatNextRun(after.nextRunAtMs, minute))}
            </Code>
          </col>
        ) : null}
      </row>
      <row w="full" gap={5} pt={6} mt={2} border="#3D1F05" borderSides={[1, 0, 0, 0]} inert>
        {words.map((word, k) => (
          <box key={k} w={cw} h={MODE_H} center clip={0}>
            <vector
              ref={(el: El) => {
                cells.current[k] = el;
              }}
              absolute={{ left: 0, top: 0 }}
              w={cw}
              h={MODE_H}
              viewBox={[cw, MODE_H]}
              paths={modeCell(cw)}
            />
            <Tag
              ref={(el: El) => {
                names.current[k] = el;
              }}
              size={12}
              color="#6B533B"
              tracking={1.7}
              maxW={cw - 8}
              truncate
            >
              {word}
            </Tag>
          </box>
        ))}
      </row>
    </Plate>
  );
});

const STAGE_W = 3;
const STAGE_H = 38;
/** fill, edge, ink */
const STAGE_DRESS = [
  ["#0D0906", "#3D1F05", "#7D6248"],
  [C.orange, C.orange, C.black],
  [C.orangeDeep, C.orange, C.orange],
  [C.greenDeep, C.green, C.green],
  [C.cyan, C.cyan, C.black],
] as const;

/**
 * The reply in hand. Its three phases fill as the turn really passes them (accepted, working, the
 * answer landing), the counter runs what it has taken and holds the figure after, and the strip
 * under it counts the notifications unread.
 */
export const Reply = memo(function Reply({ t, pw, ...rest }: { t: Words; pw: number } & BoxProps) {
  const sent = useSent();
  const items = useNotifications();
  const unread = items.reduce((count, item) => count + (item.unread ? 1 : 0), 0);
  const plates = useRef<El[]>([]);
  const names = useRef<El[]>([]);
  const numbers = useRef<El[]>([]);
  const counter = useRef<El[]>([]);
  const shown = useRef({ dress: [-1, -1, -1], pw: 0, text: "00:00.00", tone: "" });
  const words = [t.accepted, t.analysis, t.answer];
  const accent = useAccent();

  useFrame((now) => {
    const s = shown.current;
    const running = ops.streaming || ops.phase === "launch";
    if (s.pw !== pw) {
      s.pw = pw;
      s.dress = [-1, -1, -1];
    }
    for (let k = 0; k < STAGE_W; k++) {
      let dress = 0;
      if (running) dress = k < ops.stage ? 3 : k === ops.stage ? (k === 2 ? 4 : Math.floor(now / FRAME_MS / 8) % 2 === 0 ? 1 : 2) : 0;
      else if (ops.took > 0) dress = 3;
      if (s.dress[k] === dress) continue;
      s.dress[k] = dress;
      const [fill, edge, ink] = STAGE_DRESS[dress]!;
      plates.current[k]?.set({ paths: slab(pw, STAGE_H, fill, edge) });
      names.current[k]?.set({ color: ink });
      numbers.current[k]?.set({ color: ink });
    }
    const ms = running && ops.directiveAt ? now - ops.directiveAt : ops.took;
    const cs = Math.floor(ms / 10);
    const text = `${pad(Math.floor(cs / 6000), 2)}:${pad(Math.floor(cs / 100) % 60, 2)}.${pad(cs % 100, 2)}`;
    if (text !== s.text) s.text = figure(counter, s.text, text);
    const tone = running || ops.took > 0 ? C.amber : C.orangeDim;
    if (tone !== s.tone) {
      s.tone = tone;
      for (const cell of counter.current) cell?.set({ color: tone });
    }
  });

  return (
    <Plate id="ops-reply" inner={{ px: PAD, pt: 9, pb: 10, gap: 7 }} {...rest}>
      <SubHead name={t.reply} jp="応答解析">
        <Code size={10.5} weight={700} color={accent.gold}>{`SEQ ${pad(sent, 4)}`}</Code>
      </SubHead>
      <row w="full" gap={4} inert>
        {words.map((word, k) => (
          <box key={k} w={pw} h={STAGE_H} center clip={0}>
            <vector
              ref={(el: El) => {
                plates.current[k] = el;
              }}
              absolute={{ left: 0, top: 0 }}
              w={pw}
              h={STAGE_H}
              viewBox={[pw, STAGE_H]}
              paths={slab(pw, STAGE_H, "#0D0906", "#3D1F05")}
            />
            <col center gap={1}>
              <Code
                ref={(el: El) => {
                  numbers.current[k] = el;
                }}
                size={9}
                weight={700}
                color="#7D6248"
              >{`0${k + 1}`}</Code>
              <Tag
                ref={(el: El) => {
                  names.current[k] = el;
                }}
                size={11.5}
                color="#7D6248"
                tracking={0.6}
                maxW={pw - 6}
                truncate
              >
                {word}
              </Tag>
            </col>
          </box>
        ))}
      </row>
      <row w="full" align="end" justify="between" inert>
        <Figures cells={counter} sample="00:00.00" size={32} color={C.orangeDim} />
        <Code size={11} weight={600} color="#9C7A54" pb={4}>
          {t.elapsed}
        </Code>
      </row>
      <row
        id="ops-alerts"
        role="button"
        label={t.alerts}
        focusable
        w="full"
        h={24}
        px={7}
        gap={6}
        align="center"
        fill={unread ? C.orangeDeep : "#0A170E"}
        border={unread ? C.orange : "#1E5932"}
        borderWidth={1}
        cursor="pointer"
        onPress={() => setNotificationPanelOpen(true)}
      >
        <Code size={10.5} weight={700} color={unread ? C.amber : C.green} inert>
          {t.alerts} //
        </Code>
        <Gloss jp="警報" size={10.5} color={unread ? C.amber : C.green} />
        <box grow={1} minW={0} />
        <Code size={10.5} weight={700} color={unread ? C.amber : C.green} inert>
          {pad(unread, 2)}
        </Code>
      </row>
    </Plate>
  );
});
