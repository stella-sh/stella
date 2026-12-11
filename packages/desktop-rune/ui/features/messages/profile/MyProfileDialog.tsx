import { memo, useEffect, useState, type ReactNode } from "react";
import type { SocialInvite, SocialProfile, SocialRequestPolicy } from "@stella/contracts/backend/social";
import { normalizeSocialHandle, SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { useT } from "@/shared/i18n";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { Button, Dialog, DialogBody, DialogCloseButton, DialogHeader, DialogTitle, IconButton, Icons, Select, Switch, TextField, showToast } from "../../../kit";
import { fontSize, look, mixOklch, radius, useTokens } from "../../../theme";
import { PersonAvatar } from "../PersonAvatar";
import { socialCall, useSocialContacts, useSocialInbox } from "../social-source";
import { HandleField, rememberHandleTaken, useHandleCheck } from "./HandleField";
import { closeMyProfile, openMyProfile, openPersonCard, useProfileOverlays } from "./profile-store";
import { choosePicturePath, PictureButton, preparePicture, uploadPicture } from "./profile-picture";
import { socialErrorText } from "./social-errors";
import { handleText } from "../person-name";

const SECTION = look(fontSize.xs, 600, { lh: 1.3, em: 0.01 });
const LABEL = look(fontSize.base, 600, { lh: 1.35 });
const DESC = look(fontSize.sm, 400, { lh: 1.4 });
const NAME = look(fontSize.base, 600, { lh: 1.3 });
const ERROR = look(fontSize.sm, 600, { lh: 1.4 });

/** Your own picture beside the Messages title; opens your profile. */
export const MyProfileButton = memo(function MyProfileButton({ variant }: { variant: "page" | "sidebar" | "full" }) {
  const t = useT();
  const tk = useTokens();
  const me = useSocialInbox()?.me;
  if (!me) return null;
  const size = variant === "full" ? 28 : 22;
  const box = variant === "full" ? 36 : 28;
  return (
    <box id={`messages-my-profile-${variant}`} role="button" label={t("messages.profile.title")} title={t("messages.profile.title")} focusable w={box} h={box} center radius={radius.full} hover={mixOklch(tk.c.foreground, tk.dark ? 8 : 6, "transparent")} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: box / 2 }} onPress={() => openMyProfile()}>
      <PersonAvatar id={me.id} name={me.name} src={me.avatarUrl} size={size} presence={me.showActive ? me.presence : undefined} ring={tk.c.background} />
    </box>
  );
});

/** Mounted once: your profile and privacy settings. */
export const MyProfileHost = memo(function MyProfileHost() {
  const { myProfile } = useProfileOverlays();
  const t = useT();
  const me = useSocialInbox()?.me ?? null;
  return (
    <Dialog id="messages-my-profile" open={myProfile && me !== null} onOpenChange={(open) => !open && closeMyProfile()} size="md" label={t("messages.profile.title")}>
      <DialogHeader>
        <DialogTitle>{t("messages.profile.title")}</DialogTitle>
        <DialogCloseButton id="messages-my-profile-close" />
      </DialogHeader>
      <DialogBody id="messages-my-profile-body">{me ? <MyProfileBody me={me} /> : null}</DialogBody>
    </Dialog>
  );
});

function Section({ title, children, first }: { title: string; children: ReactNode; first?: boolean }) {
  const tk = useTokens();
  return (
    <col w="full" gap={12} pt={first ? 0 : 20} mt={first ? 0 : 20} borderSides={first ? undefined : [1, 0, 0, 0]} border={first ? undefined : tk.c.borderWeak}>
      <text {...SECTION} color={tk.c.textWeaker} nowrap>
        {title}
      </text>
      {children}
    </col>
  );
}

function Row({ label, desc, children }: { label: string; desc?: string; children: ReactNode }) {
  const tk = useTokens();
  return (
    <row w="full" gap={16} align="center" minH={32}>
      <col grow={1} minW={0} gap={2}>
        <text {...LABEL} color={tk.c.textStrong}>
          {label}
        </text>
        {desc ? (
          <text {...DESC} color={tk.c.textWeak}>
            {desc}
          </text>
        ) : null}
      </col>
      <box shrink={false}>{children}</box>
    </row>
  );
}

function MyProfileBody({ me }: { me: SocialProfile }) {
  const t = useT();
  const tk = useTokens();
  return (
    <col w="full" px={24} pb={24}>
      <IdentitySection me={me} />
      <Section title={t("messages.profile.sections.privacy")}>
        <Row label={t("messages.profile.showActive.label")} desc={t("messages.profile.showActive.desc")}>
          <Switch id="messages-profile-show-active" checked={me.showActive} label={t("messages.profile.showActive.label")} hideLabel onCheckedChange={(next) => void socialCall("social.setProfile", { showActive: next }).catch((cause: unknown) => showToast({ title: socialErrorText(t, cause, "profile"), variant: "error" }))} />
        </Row>
        <Row label={t("messages.profile.requests.label")}>
          <Select<SocialRequestPolicy>
            id="messages-profile-request-policy"
            value={me.requestPolicy}
            label={t("messages.profile.requests.label")}
            hideLabel
            size="sm"
            w="fit"
            options={[
              { value: "everyone", label: t("messages.profile.requests.everyone") },
              { value: "shared", label: t("messages.profile.requests.shared") },
              { value: "nobody", label: t("messages.profile.requests.nobody") },
            ]}
            onValueChange={(requestPolicy) => void socialCall("social.setProfile", { requestPolicy }).catch((cause: unknown) => showToast({ title: socialErrorText(t, cause, "profile"), variant: "error" }))}
          />
        </Row>
        <text {...DESC} color={tk.c.textWeaker}>
          {t("messages.profile.privacyNote")}
        </text>
      </Section>
      <InviteSection />
      <BlockedSection />
    </col>
  );
}

function IdentitySection({ me }: { me: SocialProfile }) {
  const t = useT();
  const tk = useTokens();
  const [name, setName] = useState(me.name);
  const [handle, setHandle] = useState(me.handle);
  const [status, setStatus] = useState(me.status ?? "");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setName(me.name), [me.name]);
  useEffect(() => setHandle(me.handle), [me.handle]);
  useEffect(() => setStatus(me.status ?? ""), [me.status]);
  const check = useHandleCheck(handle, me.handle);
  const trimmedName = name.replace(/\s+/gu, " ").trim();
  const trimmedStatus = status.replace(/\s+/gu, " ").trim();
  const wantedHandle = normalizeSocialHandle(handle);
  const changed = trimmedName !== me.name || wantedHandle !== me.handle || trimmedStatus !== (me.status ?? "");
  const valid = trimmedName.length > 0 && (check.state === "same" || check.state === "available");

  const save = async () => {
    if (!changed || !valid) return;
    setBusy(true);
    setError(null);
    try {
      await socialCall("social.setProfile", {
        ...(trimmedName !== me.name ? { name: trimmedName } : {}),
        ...(wantedHandle !== me.handle ? { handle: wantedHandle } : {}),
        ...(trimmedStatus !== (me.status ?? "") ? { status: trimmedStatus } : {}),
      });
    } catch (cause) {
      if (cause instanceof Error && "reason" in cause && cause.reason === "handle_taken") rememberHandleTaken(wantedHandle);
      setError(socialErrorText(t, cause, "profile"));
    } finally {
      setBusy(false);
    }
  };

  const pick = async () => {
    setPicking(true);
    try {
      const path = await choosePicturePath(t("messages.profile.picture.filter"));
      if (!path) return;
      const attachmentId = await uploadPicture(await preparePicture(path));
      await socialCall("social.setProfile", { avatarAttachmentId: attachmentId });
    } catch (cause) {
      showToast({ title: t("messages.profile.picture.failed"), description: socialErrorText(t, cause, "picture"), variant: "error" });
    } finally {
      setPicking(false);
    }
  };

  const removePicture = () => void socialCall("social.setProfile", { avatarAttachmentId: null }).catch((cause: unknown) => showToast({ title: socialErrorText(t, cause, "picture"), variant: "error" }));

  return (
    <col w="full" gap={16}>
      <row w="full" gap={16} align="center">
        <PictureButton id="messages-profile-picture" personId={me.id} name={trimmedName || me.name} src={me.avatarUrl} size={72} busy={picking} onPress={() => void pick()} />
        <col grow={1} minW={0} gap={8}>
          <col gap={2}>
            <text {...look(fontSize.xl, 650, { lh: 1.25, em: -0.02 })} color={tk.c.textStrong} nowrap truncate>
              {me.name}
            </text>
            <text {...DESC} color={tk.c.textWeak} nowrap truncate selectable>
              {handleText(me.handle)}
            </text>
          </col>
          <row gap={6}>
            <Button id="messages-profile-picture-change" size="sm" busy={picking} onPress={() => void pick()}>
              {me.avatarUrl ? t("messages.profile.picture.change") : t("messages.profile.picture.add")}
            </Button>
            {me.avatarUrl ? (
              <Button id="messages-profile-picture-remove" variant="ghost" size="sm" onPress={removePicture}>
                {t("messages.profile.picture.remove")}
              </Button>
            ) : null}
          </row>
        </col>
      </row>
      <TextField id="messages-profile-name" value={name} label={t("messages.profile.name.label")} maxLength={SOCIAL_LIMITS.nameMaxChars} onValueChange={setName} onSubmit={() => void save()} />
      <HandleField id="messages-profile-handle" value={handle} check={check} onValueChange={setHandle} onSubmit={() => void save()} />
      <TextField
        id="messages-profile-status"
        value={status}
        label={t("messages.profile.status.label")}
        placeholder={t("messages.profile.status.placeholder")}
        maxLength={SOCIAL_LIMITS.statusMaxChars}
        onValueChange={setStatus}
        onSubmit={() => void save()}
        trailing={status ? <IconButton id="messages-profile-status-clear" icon={Icons.stella.X} label={t("messages.profile.status.clear")} title={t("messages.profile.status.clear")} size="sm" onPress={() => setStatus("")} /> : undefined}
      />
      {error ? (
        <text {...ERROR} color={tk.c.destructive} role="alert">
          {error}
        </text>
      ) : null}
      {changed ? (
        <row w="full" gap={8} justify="end">
          <Button id="messages-profile-revert" size="md" disabled={busy} onPress={() => { setName(me.name); setHandle(me.handle); setStatus(me.status ?? ""); setError(null); }}>
            {t("common.cancel")}
          </Button>
          <Button id="messages-profile-save" variant="primary" size="md" disabled={!valid} busy={busy} onPress={() => void save()}>
            {t("messages.profile.save")}
          </Button>
        </row>
      ) : null}
    </col>
  );
}

function InviteSection() {
  const t = useT();
  const tk = useTokens();
  const [invite, setInvite] = useState<SocialInvite | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [rotating, setRotating] = useState(false);
  useEffect(() => {
    let live = true;
    void socialCall("social.friendInvite", {}).then(
      (value) => live && setInvite(value),
      (cause: unknown) => live && setError(socialErrorText(t, cause)),
    );
    return () => {
      live = false;
    };
  }, [t]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const rotate = async () => {
    setRotating(true);
    try {
      setInvite(await socialCall("social.friendInvite", { rotate: true }));
      setCopied(false);
      showToast({ title: t("messages.profile.invite.reset"), variant: "success" });
    } catch (cause) {
      setError(socialErrorText(t, cause));
    } finally {
      setRotating(false);
    }
  };
  const field = mixOklch(tk.c.foreground, tk.dark ? 5 : 3.5, "transparent");
  return (
    <Section title={t("messages.profile.sections.invite")}>
      <row w="full" gap={8} align="center" h={36} pl={12} pr={4} radius={radius.lg} fill={field} border={tk.c.borderWeak}>
        <text {...DESC} size={fontSize.base} color={invite ? tk.c.textBase : tk.c.textWeaker} grow={1} minW={0} nowrap truncate selectable>
          {invite?.url ?? "…"}
        </text>
        <Button id="messages-profile-invite-copy" variant="ghost" size="sm" disabled={!invite} icon={copied ? Icons.stella.Check : Icons.stella.Copy} onPress={() => invite && void copyTextToClipboard(invite.url).then((ok) => ok && setCopied(true))}>
          {copied ? t("messages.addFriend.copied") : t("messages.addFriend.copy")}
        </Button>
      </row>
      <row w="full" gap={12} align="center">
        <text {...DESC} color={tk.c.textWeak} grow={1} minW={0}>
          {t("messages.profile.invite.hint")}
        </text>
        <Button id="messages-profile-invite-rotate" variant="ghost" size="sm" icon={Icons.stella.RefreshCw} busy={rotating} disabled={!invite} onPress={() => void rotate()}>
          {t("messages.profile.invite.rotate")}
        </Button>
      </row>
      {error ? (
        <text {...ERROR} color={tk.c.destructive} role="alert">
          {error}
        </text>
      ) : null}
    </Section>
  );
}

function BlockedSection() {
  const t = useT();
  const tk = useTokens();
  const contacts = useSocialContacts();
  const blocked = contacts?.blocked ?? [];
  const [busy, setBusy] = useState<string | null>(null);
  const unblock = async (personId: string) => {
    setBusy(personId);
    try {
      await socialCall("social.unblock", { personId });
    } catch (cause) {
      showToast({ title: socialErrorText(t, cause), variant: "error" });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section title={t("messages.profile.sections.blocked")}>
      {blocked.length === 0 ? (
        <text {...DESC} color={tk.c.textWeak}>
          {t("messages.profile.blocked.none")}
        </text>
      ) : (
        <col w="full" gap={2}>
          {blocked.map((person) => (
            <row key={person.id} id={`messages-blocked-${person.handle}`} w="full" h={44} gap={10} align="center">
              <box role="button" focusable label={person.name} onPress={() => openPersonCard({ person, anchorId: `messages-blocked-${person.handle}`, side: "left" })}>
                <PersonAvatar id={person.id} name={person.name} src={person.avatarUrl} size={30} />
              </box>
              <col grow={1} minW={0}>
                <text {...NAME} color={tk.c.textStrong} nowrap truncate>
                  {person.name}
                </text>
                <text {...DESC} color={tk.c.textWeak} nowrap truncate>
                  {handleText(person.handle)}
                </text>
              </col>
              <Button id={`messages-unblock-${person.handle}`} size="sm" busy={busy === person.id} onPress={() => void unblock(person.id)}>
                {t("messages.profile.card.unblock")}
              </Button>
            </row>
          ))}
        </col>
      )}
      <text {...DESC} color={tk.c.textWeaker}>
        {t("messages.profile.blocked.hint")}
      </text>
    </Section>
  );
}