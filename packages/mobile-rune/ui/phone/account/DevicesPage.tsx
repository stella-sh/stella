import { useT } from "@/shared/i18n";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { connectComputer } from "../../computer/ConnectComputer";
import { useWorkplaces, type Workplace } from "../chat-settings/use-workplaces";
import { glyph } from "../icons";
import { Hairline, SectionLabel, Spinner, tapLight, useRn } from "../kit";
import { phoneNav } from "../nav";
import { MenuRow, MoreButton } from "./AccountRows";

// The desktop account menu's Devices page: where Stella works, then the computers this phone is
// paired with, whose own chats it opens.

function PlaceRow({ place }: { place: Workplace }) {
  const c = useRn();
  const t = useT();
  const note = place.enable ? t("shell.executionTarget.turnOn") : place.ok ? undefined : place.status;
  return (
    <MenuRow
      id={`phone-devices-${place.id.replace(/[^A-Za-z0-9_-]/gu, "_")}`}
      leading={<Icon icon={glyph(place.mark)} size={21} color={place.selected ? c.text : c.textMuted} />}
      name={place.name}
      meta={place.busy ? undefined : note}
      selected={place.selected}
      onPress={place.enable ?? place.press}
      trailing={
        <>
          {place.busy ? <Spinner color={c.textMuted} size={18} /> : null}
          {place.forget ? <MoreButton id={`phone-devices-more-${place.id.replace(/[^A-Za-z0-9_-]/gu, "_")}`} label={t("devices.more", { name: place.name })} items={[{ id: "forget", label: t("devices.forget"), icon: "trash", destructive: true, run: place.forget }]} /> : null}
        </>
      }
    />
  );
}

export function DevicesPage() {
  const t = useT();
  const { places } = useWorkplaces();
  const account = places.filter((place) => !place.paired);
  const paired = places.filter((place) => place.paired);
  return (
    <col w="full">
      {account.length > 0 ? (
        <>
          <SectionLabel>{t("shell.devicesPage.worksOn")}</SectionLabel>
          <col w="full" gap={2} role="radiogroup">
            {account.map((place) => (
              <PlaceRow key={place.id} place={place} />
            ))}
          </col>
          <Hairline space={16} />
        </>
      ) : null}
      <col w="full" gap={2}>
        {paired.map((place) => (
          <PlaceRow key={place.id} place={place} />
        ))}
        <MenuRow
          id="phone-devices-connect"
          icon={glyph("plus")}
          name={t("mobile.p2p.title")}
          onPress={() => {
            tapLight();
            phoneNav.closeDrawer();
            connectComputer.open();
          }}
        />
      </col>
    </col>
  );
}