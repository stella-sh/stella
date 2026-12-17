import { useT } from "@/shared/i18n";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { connectComputer } from "../../computer/ConnectComputer";
import { glyph } from "../icons";
import { openMenu, Switcher, useRn, type MenuChoice } from "../kit";
import { phoneNav } from "../nav";
import { useWorkplaces } from "./use-workplaces";

// "Where Stella works" in Chat settings. Choosing Cloud really sets cloud placement, and the face
// shows where the next send goes.

export function PlaceSwitcher() {
  const c = useRn();
  const t = useT();
  const { places, busy, face } = useWorkplaces();
  const choices: MenuChoice[] = places.map((place, index): MenuChoice => ({
    id: place.id,
    label: place.ok ? place.name : `${place.name} · ${place.status}`,
    icon: place.symbol,
    selected: place.selected,
    // A rule before the account's computers and before the paired ones.
    separatorBefore: index > 0 && place.symbol !== places[index - 1]!.symbol && place.mark !== "cloud",
    run: place.press,
  }));
  choices.push({
    id: "pair",
    label: t("mobile.p2p.title"),
    icon: "plus",
    separatorBefore: choices.length > 0,
    run: () => {
      phoneNav.closeDrawer();
      connectComputer.open();
    },
  });

  return (
    <Switcher
      id="phone-chat-settings-place"
      mark={<Icon icon={glyph(face.mark)} size={24} color={c.text} />}
      title={face.title}
      detail={face.detail}
      detailTone={face.tone}
      busy={busy}
      label={`${t("mobile.settings.computer.sectionLabel")}: ${face.title}`}
      onPress={() => void openMenu("phone-chat-settings-place", choices, t("mobile.common.cancel"))}
    />
  );
}
