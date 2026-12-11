import { useMemo } from "react";
import { useTokens } from "../../theme";
import { useLookText } from "../seams";
import { sprig } from "./paper";
import { inks } from "./surfaces";
import { FACE, TEXT, voice } from "./text";

/** The empty chat: one quiet line with a flower pressed at each end. */
export function EmptyChat() {
  const t = useTokens();
  const words = useLookText(TEXT);
  const ink = inks(t);
  const [left, right] = useMemo(() => [sprig(1, ink.sprig[1]!), sprig(2, ink.sprig[2]!)], [ink]);
  return (
    <row w="full" justify="center" align="center" gap={12} py={40}>
      <vector viewBox={[30, 30]} paths={left} w={30} h={30} rotate={-0.25} inert />
      <text size={19} weight={500} family={voice.display ? FACE : undefined} color={t.c.textBase}>
        {words.quiet}
      </text>
      <vector viewBox={[30, 30]} paths={right} w={30} h={30} rotate={0.2} inert />
    </row>
  );
}
