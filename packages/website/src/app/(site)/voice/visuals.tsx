"use client";

import type { ReactNode } from "react";
import { AudioLines, Check, Laptop, Monitor, X } from "lucide-react";
import { Her, Me, MockChat, MockStage } from "@/components/landing/chat-mock";
import { StellaCharacter } from "@/components/landing/stella-character";
import { useMessages } from "@/i18n/client";
import { fmt } from "@/i18n/format";
import v from "./visuals.module.css";

const SEED = [22, 38, 60, 46, 74, 92, 70, 54, 84, 100, 76, 58, 40, 66, 88, 96, 72, 50, 34, 62, 90, 78, 56, 44, 68, 86, 98, 74, 52, 36];
const BARS = Array.from({ length: 64 }, (_, i) => SEED[(i * 7 + (i % 5)) % SEED.length]);

function Wave() {
  return (
    <span className={v.wave}>
      {BARS.map((h, i) => (
        <i key={i} style={{ height: `${h}%`, ["--i" as string]: i % 24 }} />
      ))}
    </span>
  );
}

function DictationBar({ time }: { time: string }) {
  return (
    <div className={v.dictation}>
      <Wave />
      <span className={v.timer}>{time}</span>
      <span className={v.ctl}>
        <X size={14} />
      </span>
      <span className={v.ctl} data-strong="1">
        <Check size={15} />
      </span>
    </div>
  );
}

export function DictationVisual() {
  const m = useMessages("voice").mock;
  return (
    <MockStage>
      <MockChat composer={<DictationBar time="0:07" />}>
        <Me d={0}>{m.dictationAsk}</Me>
        <Her d={500}>{fmt(m.dictationReply, { subject: m.subject })}</Her>
      </MockChat>
    </MockStage>
  );
}

export function AnywhereVisual() {
  const m = useMessages("voice").mock;
  return (
    <MockStage dark>
      <div className={v.mail}>
        <div className={v.mailBar}>
          <span className={v.lights}>
            <i />
            <i />
            <i />
          </span>
          {m.newMessage}
        </div>
        <dl className={v.fields}>
          <div>
            <dt>{m.to}</dt>
            <dd>priya@northwind.co</dd>
          </div>
          <div>
            <dt>{m.cc}</dt>
            <dd>design@northwind.co</dd>
          </div>
          <div>
            <dt>{m.subjectLabel}</dt>
            <dd>{m.subject}</dd>
          </div>
        </dl>
        <p className={v.mailText}>
          {m.mailBody}
          <span className={v.caret} />
        </p>
      </div>
      <div className={v.pill} aria-label={m.companionListening}>
        <StellaCharacter size={22} state="working" eyeColor="#14141c" />
        <Wave />
        <span className={v.timer}>0:12</span>
      </div>
    </MockStage>
  );
}

function SettingsCard({
  device,
  icon,
  rows,
  d,
}: {
  device: string;
  icon: ReactNode;
  rows: { title: string; sub: string; on: boolean; flip?: boolean }[];
  d: number;
}) {
  const m = useMessages("voice").mock;
  return (
    <div className={v.settings} style={{ ["--d" as string]: `${d}ms` }}>
      <div className={v.settingsHead}>
        {icon}
        <span>{m.settingsAudio}</span>
        <b>{device}</b>
      </div>
      <ul>
        {rows.map((row) => (
          <li key={row.title}>
            <span>
              <b>{row.title}</b>
              <small>{row.sub}</small>
            </span>
            <i className={v.toggle} data-on={row.on ? "1" : "0"} data-flip={row.flip ? "1" : "0"} />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function EveryComputerVisual() {
  const m = useMessages("voice").mock;
  return (
    <MockStage className={v.column}>
      <SettingsCard
        device="Mac"
        icon={<Laptop size={15} />}
        d={0}
        rows={[
          { title: m.superFast, sub: m.superFastSub, on: true },
          { title: m.sounds, sub: m.soundsSub, on: true },
        ]}
      />
      <SettingsCard
        device="Windows"
        icon={<Monitor size={15} />}
        d={220}
        rows={[
          { title: m.enableMic, sub: m.enableMicSub, on: true },
          { title: m.superFast, sub: m.superFastSub, on: true },
        ]}
      />
    </MockStage>
  );
}

export function WakeWordVisual() {
  const m = useMessages("voice").mock;
  return (
    <MockStage dark className={v.column}>
      <SettingsCard
        device={m.microphone}
        icon={<AudioLines size={15} />}
        d={0}
        rows={[
          { title: m.enableMic, sub: m.enableMicSub, on: true },
          {
            title: m.wakeWord,
            sub: m.wakeWordSub,
            on: false,
            flip: true,
          },
        ]}
      />
      <div className={v.wake}>
        <span className={v.sprite}>
          <span className={v.ring} />
          <span className={v.ring} />
          <StellaCharacter size={30} state="working" eyeColor="#14141c" />
        </span>
        <span className={v.wakeText}>
          <b>{m.wakeQuote}</b>
          <span>{m.wakeReply}</span>
        </span>
      </div>
    </MockStage>
  );
}

export function LiveVisual() {
  const m = useMessages("voice").mock;
  return (
    <MockStage>
      <MockChat
        composer={
          <div className={v.liveComposer}>
            <span>{m.messageStella}</span>
            <i>
              <AudioLines size={15} />
            </i>
          </div>
        }
      >
        <Me d={0}>{m.heyStella}</Me>
        <div className={v.session} style={{ ["--d" as string]: "450ms" }}>
          <AudioLines size={14} strokeWidth={1.75} />
          <span>{m.talkedWithStella}</span>
          <em>{m.callLength}</em>
        </div>
        <Her d={1000}>{m.liveReply}</Her>
      </MockChat>
    </MockStage>
  );
}
