import { useEffect, useState } from "react";
import { StellaCharacter } from "../../ui/kit/StellaCharacter";

type State = Parameters<typeof StellaCharacter>[0]["state"];

const STATES: NonNullable<State>[] = ["idle", "thinking", "working", "writing", "searching", "reading", "listening", "speaking", "happy", "celebrate", "sleeping", "waking", "uploading"];
const SIZES = [22, 24, 40, 64];
const MODE = process.env.RUNE_MARK_BENCH ?? "grid";
const BG = "#1e1e20";
const EYE = "#1e1e20";

function Single() {
  const [, state, size, ...flags] = MODE.split(":");
  const [cycle, setCycle] = useState(0);
  const states = state === "cycle" ? (["idle", "thinking", "working", "searching", "idle"] as const) : null;
  useEffect(() => {
    if (!states) return;
    const timer = setInterval(() => setCycle((n) => n + 1), 2500);
    return () => clearInterval(timer);
  }, []);
  const shown = (states ? states[cycle % states.length] : state) as State;
  return (
    <row gap={10} align="center" pad={20}>
      <StellaCharacter size={Number(size) || 22} state={shown} eyeColor={EYE} glow={flags.includes("glow")} paused={flags.includes("paused")} />
      <text size={12} color="#9a9ba3">{shown}</text>
    </row>
  );
}

function Grid() {
  return (
    <col gap={6} pad={14}>
      <row gap={8} align="center">
        <box w={90} />
        {SIZES.map((s) => <text key={s} size={11} color="#9a9ba3" w={76}>{s}</text>)}
        <text size={11} color="#9a9ba3" w={76}>40 glow</text>
        <text size={11} color="#9a9ba3" w={76}>24 paused</text>
      </row>
      {STATES.map((state) => (
        <row key={state} gap={8} align="center" h={70}>
          <text size={12} color="#ececf1" w={90}>{state}</text>
          {SIZES.map((s) => (
            <box key={s} w={76} center>
              <StellaCharacter size={s} state={state} eyeColor={EYE} />
            </box>
          ))}
          <box w={76} center>
            <StellaCharacter size={40} state={state} eyeColor={EYE} glow ink="aurora" />
          </box>
          <box w={76} center>
            <StellaCharacter size={24} state={state} eyeColor={EYE} paused />
          </box>
        </row>
      ))}
    </col>
  );
}

export function Root() {
  const grid = MODE === "grid";
  return (
    <window id="main" title="Stella" bg={BG} w={grid ? 640 : 240} h={grid ? 1060 : 90}>
      {grid ? <Grid /> : <Single />}
    </window>
  );
}
