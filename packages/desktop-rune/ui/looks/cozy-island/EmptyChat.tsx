import { useEffect, useState } from "react";
import { useReducedMotion } from "../../shared/lib/interface-preferences";
import { useTokens } from "../../theme";
import { useLookText, useSceneEvery } from "../seams";
import { kit } from "./paper";
import { ContinueArrow, NameTag } from "./surfaces";
import { WORDS } from "./words";

const LETTER_MS = 26;

/** The empty chat: Stella says hello in a dialogue bubble, with a greeting that suits both the hour and the scene's sky, the second line typed on as it would be spoken. */
export function EmptyChat() {
  const t = useTokens();
  const { p, lip } = kit(t);
  const words = useLookText(WORDS);
  const hour = useSceneEvery(60_000, () => new Date().getHours());
  const still = useReducedMotion();
  const hello = t.dark ? (hour >= 17 || hour < 5 ? words.evening : words.day) : hour >= 5 && hour < 12 ? words.morning : words.day;
  const letters = Array.from(words.ask);
  const [typed, setTyped] = useState(0);
  const done = still || typed >= letters.length;

  useEffect(() => {
    if (done) return;
    const timer = setTimeout(() => setTyped((n) => n + 1), typed === 0 ? 420 : LETTER_MS);
    return () => clearTimeout(timer);
  }, [typed, done]);

  return (
    <col w="full" align="center" py={44} px={20}>
      <col noLook maxW={440} px={24} pt={22} pb={20} gap={3} radius={26} fill={p.cream} shadows={lip} origin={[0.5, 1]} enter={still ? "none" : { scale: 0.7, y: 14, dur: 0.5, bounce: 0.5 }}>
        <NameTag p={p} fresh={!still} />
        <text size={20} lineHeight={27} weight={800} color={p.ink}>
          {hello}
        </text>
        <text size={15.5} lineHeight={23} weight={600} spans={done ? undefined : [{ t: letters.slice(0, typed).join(""), c: p.inkSoft }, { t: letters.slice(typed).join(""), c: "#00000000" }]} color={p.inkSoft}>
          {done ? words.ask : undefined}
        </text>
        <ContinueArrow p={p} fresh={done && !still} />
      </col>
    </col>
  );
}
