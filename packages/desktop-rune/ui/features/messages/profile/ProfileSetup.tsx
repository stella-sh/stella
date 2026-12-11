import { memo, useEffect, useRef, useState } from "react";
import { normalizeSocialHandle, SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { useCurrentUser } from "@/global/auth/hooks/use-current-user";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { Button, EmptyState, showToast, TextField } from "../../../kit";
import { font, fontSize, look, radius, useTokens } from "../../../theme";
import { SHELL_TOPBAR_HEIGHT } from "../../../shell/metrics";
import { rune } from "../../../chat/engine";
import { listLook } from "../ConversationList";
import { socialCall, useSocialAvailable, useSocialInboxValue } from "../social-source";
import { HandleField, rememberHandleTaken, useHandleCheck } from "./HandleField";
import { handleFromName } from "./people";
import { choosePicturePath, PictureButton, preparePicture, uploadPicture, type PreparedPicture } from "./profile-picture";
import { socialErrorText } from "./social-errors";

const TITLE = look(fontSize["3xl"], 650, { lh: 1.2, em: -0.03, family: font.display });
const BODY = look(fontSize.md, 400, { lh: 1.45 });
const ERROR = look(fontSize.sm, 600, { lh: 1.45 });

/** True while Messages can't be used yet: no Stella account here, or no profile made. */
export function useNeedsProfile(): boolean {
  const available = useSocialAvailable();
  const noProfile = useSocialInboxValue((inbox) => inbox !== undefined && inbox.me === null);
  return !available || noProfile;
}

/** First open of Messages: pick a name, an @handle and maybe a picture (or sign in first). */
export const ProfileSetup = memo(function ProfileSetup() {
  const available = useSocialAvailable();
  return (
    <col id="messages-profile-setup" w="full" h="full" pt={SHELL_TOPBAR_HEIGHT} center>
      {available ? <SetupCard /> : <SignInFirst />}
    </col>
  );
});

function SignInFirst() {
  const t = useT();
  return (
    <EmptyState
      id="messages-sign-in"
      motif="inbox"
      size="regular"
      title={t("messages.profile.signIn.title")}
      body={t("messages.profile.signIn.body")}
      action={{ label: t("messages.profile.signIn.action"), onClick: () => openSignInDialogFrom("other") }}
    />
  );
}

function SetupCard() {
  const t = useT();
  const tk = useTokens();
  const l = listLook(tk);
  const { user } = useCurrentUser();
  const accountName = user?.name?.trim() ?? "";
  const [name, setName] = useState(accountName);
  const [handle, setHandle] = useState(() => handleFromName(accountName));
  const [picture, setPicture] = useState<PreparedPicture | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const touchedHandle = useRef(false);
  const touchedName = useRef(false);
  useEffect(() => {
    if (!accountName) return;
    if (!touchedName.current) setName(accountName);
    if (!touchedHandle.current) setHandle(handleFromName(accountName));
  }, [accountName]);
  const check = useHandleCheck(handle, null);
  useEffect(() => {
    if (!touchedHandle.current && check.state === "taken" && check.suggestion) setHandle(check.suggestion);
  }, [check]);
  const trimmedName = name.replace(/\s+/gu, " ").trim();
  const ready = trimmedName.length > 0 && check.state === "available" && !busy;

  const pick = async () => {
    setPicking(true);
    try {
      const path = await choosePicturePath(t("messages.profile.picture.filter"));
      if (path) setPicture(await preparePicture(path));
    } catch (cause) {
      showToast({ title: t("messages.profile.picture.failed"), description: socialErrorText(t, cause, "picture"), variant: "error" });
    } finally {
      setPicking(false);
    }
  };

  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    const wanted = normalizeSocialHandle(handle);
    try {
      await socialCall("social.setProfile", { handle: wanted, name: trimmedName });
      await rune().blur().catch(() => {});
    } catch (cause) {
      if (cause instanceof Error && "reason" in cause && cause.reason === "handle_taken") rememberHandleTaken(wanted);
      setError(socialErrorText(t, cause, "profile"));
      setBusy(false);
      return;
    }
    if (picture) {
      try {
        await socialCall("social.setProfile", { avatarAttachmentId: await uploadPicture(picture) });
      } catch (cause) {
        showToast({ title: t("messages.profile.picture.failed"), description: socialErrorText(t, cause, "picture"), variant: "error" });
      }
    }
    setBusy(false);
  };

  return (
    <col id="messages-profile-setup-card" w={420} maxW="full" mx={16} px={32} pt={32} pb={28} gap={22} radius={radius["3xl"]} fill={l.panel} border={tk.c.borderWeak} align="center">
      <PictureButton id="messages-profile-setup-picture" personId="me" name={trimmedName} src={picture?.preview ?? null} size={84} busy={picking} onPress={() => void pick()} />
      <col w="full" gap={8} align="center">
        <text {...TITLE} color={tk.c.textStrong} role="heading" textAlign="center">
          {t("messages.profile.setup.title")}
        </text>
        <text {...BODY} color={tk.c.textWeak} textAlign="center" maxW={330}>
          {t("messages.profile.setup.body")}
        </text>
      </col>
      <col w="full" gap={14}>
        <TextField
          id="messages-profile-setup-name"
          value={name}
          label={t("messages.profile.name.label")}
          placeholder={t("messages.profile.name.placeholder")}
          maxLength={SOCIAL_LIMITS.nameMaxChars}
          autoFocus={!accountName}
          onSubmit={() => void submit()}
          onValueChange={(next) => {
            touchedName.current = true;
            setName(next);
            if (!touchedHandle.current) setHandle(handleFromName(next));
          }}
        />
        <HandleField
          id="messages-profile-setup-handle"
          value={handle}
          check={check}
          autoFocus={Boolean(accountName)}
          onSubmit={() => void submit()}
          onValueChange={(next) => {
            touchedHandle.current = true;
            setHandle(next);
          }}
        />
      </col>
      {error ? (
        <text {...ERROR} color={tk.c.destructive} w="full" role="alert">
          {error}
        </text>
      ) : null}
      <col w="full" gap={10}>
        <Button id="messages-profile-setup-continue" variant="primary" size="lg" w="full" disabled={!ready} busy={busy} onPress={() => void submit()}>
          {t("messages.profile.setup.continue")}
        </Button>
        <text {...look(fontSize.sm, 400, { lh: 1.45 })} color={tk.c.textWeaker} textAlign="center">
          {t("messages.profile.setup.findable")}
        </text>
      </col>
    </col>
  );
}