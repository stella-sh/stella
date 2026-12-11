import { useT } from "@/shared/i18n";
import { Icon, Icons, type IconData } from "../../kit";
import { look, useTokens } from "../../theme";
import { useLookText } from "../seams";
import { useRailStrip } from "./Dock";
import { ICONS, KeyHint, studioLook } from "./parts";
import { chord, railMenu, toggleRail } from "./state";
import { WORDS } from "./words";

const LEAD_TEXT = look(14, 450, { lh: 1.4 });
const ROW_TEXT = look(13, 450, { lh: 1.3 });

function Shortcut({ id, icon, label, keys, onPress }: { id: string; icon: IconData; label: string; keys: string; onPress: () => void }) {
  const t = useTokens();
  const l = studioLook(t);
  return (
    <row id={id} role="button" label={label} focusable w="full" h={30} px={10} gap={10} align="center" radius={8} hoverFill={l.hover} pressFill={l.press} hoverGroup focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: 8 }} motion={{ dur: 0.12 }} onPress={onPress}>
      <Icon icon={icon} size={14} strokeWidth={1.7} color={l.quiet} hoverColor={t.c.textBase} />
      <text {...ROW_TEXT} color={t.c.textWeak} hoverColor={t.c.textStrong} grow={1} shrink minW={0} nowrap truncate>
        {label}
      </text>
      <KeyHint>{keys}</KeyHint>
    </row>
  );
}

/** Studio's empty chat: the app's own line, and under it the two keys that work the workspace. */
export function StudioEmptyChat() {
  const t = useTokens();
  const tr = useT();
  const words = useLookText(WORDS);
  const l = studioLook(t);
  const { narrow } = useRailStrip();
  return (
    <col id="studio-empty" w="full" py={40} px={20} gap={14} align="center">
      <text {...LEAD_TEXT} color={t.c.textWeak} textAlign="center">
        {tr("app.chat.timeline.empty")}
      </text>
      <box w={24} h={1} fill={l.rule} />
      <col w={236} maxW="100%" gap={1}>
        <Shortcut id="studio-empty-search" icon={Icons.stella.Search} label={tr("mobile.activityHub.tabs.search")} keys={chord("K")} onPress={() => railMenu.toggle("search")} />
        {narrow ? null : <Shortcut id="studio-empty-rail" icon={ICONS.rail} label={words.toggleRail} keys={chord("B")} onPress={toggleRail} />}
      </col>
    </col>
  );
}
