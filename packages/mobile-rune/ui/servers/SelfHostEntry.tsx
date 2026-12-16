import { useState } from "react";
import { useT } from "@/shared/i18n";
import { Icon } from "../../../desktop-rune/ui/kit";
import { useTokens } from "../../../desktop-rune/ui/theme";
import { usePhoneInsets } from "../phone/insets";
import { glyph } from "../phone/icons";
import { CloseButton, rt, useRn } from "../phone/kit";
import { connectComputer } from "../computer/ConnectComputer";
import { connectServer } from "./ConnectServer";

// Sign-in's one way off Stella's cloud: a quiet "Self-host" link at its foot opens a short sheet
// with the two technical paths, pairing with Stella on a computer (no account) or
// connecting a self-hosted server. Each opens its own existing screen; Back from it returns here.

const RAISE = 150;
const SIDE = 24;
const RADIUS = 22;

const F = {
  link: rt(13, 500),
  title: rt(20, 600, -0.45, 26),
  option: rt(17, 600, -0.3, 22),
  detail: rt(14, 400, -0.05, 20),
  cancel: rt(15, 500),
} as const;

export function SelfHostEntry() {
  const t = useT();
  const c = useRn();
  const [open, setOpen] = useState(false);
  return (
    <>
      <box id="phone-self-host-entry" role="button" label={t("mobile.selfHost.entry")} selfAlign="center" minH={36} px={10} justify="center" pressScale={0.97} onPress={() => setOpen(true)}>
        <text {...F.link} color={c.textMuted}>
          {t("mobile.selfHost.entry")}
        </text>
      </box>
      {open ? <SelfHostSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function SelfHostSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const c = useRn();
  const tokens = useTokens();
  const insets = usePhoneInsets();
  const go = (open: () => void) => {
    onClose();
    open();
  };
  return (
    <>
      <box fixed absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} raise={RAISE} fill={c.dark ? "rgba(0,0,0,0.55)" : "rgba(0,0,0,0.32)"} inert enter={{ opacity: 0, dur: 0.28, bounce: 0 }} />
      <col
        id="phone-self-host-sheet"
        role="dialog"
        label={t("mobile.selfHost.entry")}
        fixed
        absolute={{ left: -1, right: -1, bottom: -1 }}
        raise={RAISE + 1}
        fill={c.dark ? tokens.c.card : c.background}
        corners={[RADIUS, RADIUS, 0, 0]}
        clip={RADIUS}
        border={c.dark ? c.borderStrong : c.border}
        borderWidth={0.5}
        px={SIDE + 1}
        pt={28}
        pb={Math.max(insets.bottom, 16) + 9}
        modal={{ clickOutside: true }}
        onDismiss={onClose}
        enter={{ y: 420, dur: 0.38, bounce: 0 }}
      >
        <row w="full" align="center" justify="between" mt={-12}>
          <text role="heading" {...F.title} color={c.text}>
            {t("mobile.selfHost.entry")}
          </text>
          <CloseButton id="phone-self-host-cancel" label={t("mobile.common.cancel")} onPress={onClose} />
        </row>
        <col w="full" mt={12}>
          <Option id="phone-self-host-pair" title={t("mobile.selfHost.pairTitle")} detail={t("mobile.selfHost.pairBody")} onPress={() => go(() => connectComputer.open())} />
          <box w="full" h={0.5} fill={c.border} />
          <Option id="phone-self-host-server" title={t("mobile.selfHost.serverTitle")} detail={t("mobile.selfHost.serverBody")} onPress={() => go(() => connectServer.open())} />
        </col>
      </col>
    </>
  );
}

function Option({ id, title, detail, onPress }: { id: string; title: string; detail: string; onPress: () => void }) {
  const c = useRn();
  return (
    <row id={id} role="button" label={title} w="full" align="center" gap={12} py={16} pressScale={0.98} onPress={onPress}>
      <col grow={1} shrink minW={0} gap={4}>
        <text {...F.option} color={c.text}>
          {title}
        </text>
        <text {...F.detail} color={c.textMuted}>
          {detail}
        </text>
      </col>
      <Icon icon={glyph("chevron-right")} size={16} color={c.textMuted} />
    </row>
  );
}
