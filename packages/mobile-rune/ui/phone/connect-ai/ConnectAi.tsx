import type { ReactNode } from "react";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { SIGN_IN_TOAST_ACTION } from "@/shared/lib/auth-cta";
import { useT } from "@/shared/i18n";
import { Icon, Icons, type IconData } from "../../../../desktop-rune/ui/kit";
import { connectComputer } from "../../computer/ConnectComputer";
import { glyph } from "../icons";
import { PRESS, SectionLabel, TEXT, tapLight, useRn } from "../kit";
import { ProviderMark } from "../chat-settings/ProviderMark";
import { useAccountComputers, usePairedComputers } from "../chat-settings/destination";
import { useComputerMode } from "../../computer/computer-mode";
import { usePhoneAi } from "./ai-ready";

// The phone's one connect card: the ways Stella gets an AI from a phone, in the order the desktop
// offers them, honestly labelled. Your computer (it runs on whatever AI it has: Claude, Gemini,
// a local model), a plan you already pay for (ChatGPT; Claude where the cloud can run it), the
// free options (a Google AI Studio key, OpenRouter's free models) and any other API key.

const K = "mobile.connectAi";

export type ConnectAiTargets = {
  /** A provider's own page in the chat settings drawer (`provider:<id>`, or an engine id). */
  openBrain: (brainId: string) => void;
  /** Every provider, for "more API keys". */
  openProviders: () => void;
  /** Where chats run (the drawer's home, with the place switcher). */
  openPlaces: () => void;
};

function LaneRow({ id, mark, icon, label, detail, onPress }: { id: string; mark?: string; icon?: IconData; label: string; detail?: string; onPress: () => void }) {
  const c = useRn();
  return (
    <row
      id={id}
      role="button"
      label={detail ? `${label}, ${detail}` : label}
      focusable
      minH={54}
      py={8}
      gap={12}
      align="center"
      {...PRESS}
      onPress={() => {
        tapLight();
        onPress();
      }}
    >
      <box w={28} h={28} center shrink={false}>
        {mark ? <ProviderMark provider={mark} size={24} /> : icon ? <Icon icon={icon} size={20} color={c.text} /> : null}
      </box>
      <col grow={1} minW={0} gap={2}>
        <text {...TEXT.choiceLabel} color={c.text} maxLines={2}>
          {label}
        </text>
        {detail ? (
          <text {...TEXT.choiceDetail} color={c.textMuted} maxLines={3}>
            {detail}
          </text>
        ) : null}
      </col>
      <Icon icon={glyph("chevron-right")} size={14} color={c.textWeaker} />
    </row>
  );
}

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <col w="full" mt={18}>
      <SectionLabel>{label}</SectionLabel>
      {children}
    </col>
  );
}

const shortName = (label: string | undefined) => label?.trim().replace(/\.local$/i, "") || null;

/** The lanes; `signedIn` users get the account's own lanes, everyone gets their computer. */
export function ConnectAiLanes({ targets }: { targets: ConnectAiTargets }) {
  const t = useT();
  const { hasConnectedAccount: signedIn } = useAuthSessionState();
  const ai = usePhoneAi();
  const paired = useComputerMode();
  const pairedComputers = usePairedComputers();
  const accountComputers = useAccountComputers(signedIn && paired === null);
  const computerName = shortName(pairedComputers.find((computer) => computer.id === paired)?.name ?? accountComputers?.[0]?.label ?? accountComputers?.[0]?.device.label ?? pairedComputers[0]?.name);

  return (
    <col w="full">
      <Section label={t(`${K}.computerSection`)}>
        {ai.hasComputer ? (
          <LaneRow
            id="phone-connect-ai-computer"
            icon={Icons.stella.Monitor}
            label={computerName ? t(`${K}.computerUse`, { name: computerName }) : t(`${K}.computerUseAny`)}
            detail={t(`${K}.computerDetail`)}
            onPress={targets.openPlaces}
          />
        ) : (
          <LaneRow id="phone-connect-ai-computer" icon={Icons.stella.Monitor} label={t(`${K}.computerPair`)} detail={t(`${K}.computerDetail`)} onPress={() => connectComputer.open()} />
        )}
      </Section>

      {signedIn ? (
        <>
          <Section label={t(`${K}.planSection`)}>
            <LaneRow id="phone-connect-ai-chatgpt" mark="chatgpt" label="ChatGPT" detail={t(`${K}.chatgptDetail`)} onPress={() => targets.openBrain("chatgpt")} />
            {ai.cloudContainers ? <LaneRow id="phone-connect-ai-claude" mark="anthropic" label="Claude" detail={t(`${K}.claudeDetail`)} onPress={() => targets.openBrain("anthropic")} /> : null}
          </Section>
          <Section label={t(`${K}.freeSection`)}>
            <LaneRow id="phone-connect-ai-google" mark="gemini" label={t(`${K}.googleKey`)} detail={t(`${K}.googleKeyDetail`)} onPress={() => targets.openBrain("provider:google")} />
            <LaneRow id="phone-connect-ai-openrouter" mark="openrouter" label="OpenRouter" detail={t(`${K}.openrouterDetail`)} onPress={() => targets.openBrain("provider:openrouter")} />
          </Section>
          <Section label={t(`${K}.keySection`)}>
            <LaneRow id="phone-connect-ai-keys" icon={Icons.stella.KeyRound} label={t(`${K}.keys`)} onPress={targets.openProviders} />
          </Section>
        </>
      ) : (
        <Section label={t(`${K}.accountSection`)}>
          <LaneRow id="phone-connect-ai-sign-in" icon={glyph("person-circle")} label={t(`${K}.signIn`)} detail={t(`${K}.signInDetail`)} onPress={() => SIGN_IN_TOAST_ACTION.onClick()} />
        </Section>
      )}
    </col>
  );
}