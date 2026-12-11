import { useEffect } from "react";
import { useT } from "../../shared/i18n/I18nProvider";
import { useTokens } from "../../theme/ThemeProvider";
import { useLookText } from "../seams";
import { Ink, Marker } from "./ink";
import { Sketch } from "./Margins";
import { GUTTER, HEAD_H, setPageBlank } from "./measures";
import { page } from "./page";
import { WORDS } from "./words";

const ARROW = "M88 14C70 4 34 12 20 78M20 78L10 54M20 78L42 64";

/** The empty chat: the greeting lettered by hand over a swipe of marker, underlined as you watch. */
export function Greeting() {
  const t = useT();
  const tokens = useTokens();
  const p = page(tokens);
  const words = useLookText(WORDS);
  useEffect(() => {
    setPageBlank(true);
    return () => setPageBlank(false);
  }, []);
  return (
    <col w="full" h="full" align="start" px={GUTTER - 10} pt={HEAD_H + 56} gap={16}>
      <box px={10} pb={4}>
        <Marker color={p.marker} opacity={p.markerOpacity} inset={2} always />
        <text family="Caveat" size={46} weight={700} color={p.ink}>
          {t("app.chat.timeline.empty")}
        </text>
        <Ink shape="under" ink={p.ink} weight={2} sketchIn />
      </box>
      <row align="center" gap={6} pl={10}>
        <Sketch d={ARROW} size={26} page={p} wait={500} />
        <text size={13.5} color={tokens.c.textWeak}>
          {words.hint}
        </text>
      </row>
    </col>
  );
}
