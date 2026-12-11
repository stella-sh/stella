import { memo, useState } from "react";
import { useT } from "@/shared/i18n";
import { DropdownMenu, Icon, Icons, MenuItem, showToast } from "../../../kit";
import { useTokens } from "../../../theme";
import { GroupAvatar, TeamAvatar, teamAvatarRadius } from "../PersonAvatar";
import { socialCall } from "../social-source";
import { choosePicturePath, preparePicture, uploadPicture, type PreparedPicture } from "../profile/profile-picture";
import { errorText } from "./team-admin";

export type PictureOwner = { kind: "team"; communityId: string; name: string } | { kind: "group"; conversationId: string; name: string };

/** Sets or clears a team's or group's picture; null clears it. */
export async function savePicture(owner: PictureOwner, picture: PreparedPicture | null): Promise<void> {
  const attachmentId = picture ? await uploadPicture(picture) : null;
  if (owner.kind === "team") await socialCall("social.updateCommunity", { communityId: owner.communityId, iconAttachmentId: attachmentId });
  else await socialCall("social.updateGroup", { conversationId: owner.conversationId, avatarAttachmentId: attachmentId });
}

/** Uploads a picture chosen while creating; a failure only warns, since the team or group itself was made. */
export async function saveDraftPicture(owner: PictureOwner, picture: PreparedPicture | null, failedTitle: string): Promise<void> {
  if (!picture) return;
  await savePicture(owner, picture).catch((cause: unknown) => showToast({ title: failedTitle, description: errorText(cause), variant: "error" }));
}

/** Asks for an image and shrinks it to picture size; null when the person cancels. */
export async function pickPicture(filterName: string): Promise<PreparedPicture | null> {
  const path = await choosePicturePath(filterName);
  return path ? await preparePicture(path) : null;
}

type FaceProps = { id: string; shape: "team" | "group"; seed: string; name: string; src: string | null; size: number; busy: boolean; label: string; onPress?: () => void; expanded?: boolean };

/** The picture itself with a camera badge, pressable to change it. */
const PictureFace = memo(function PictureFace({ id, shape, seed, name, src, size, busy, label, onPress, expanded }: FaceProps) {
  const tk = useTokens();
  const corner = shape === "team" ? teamAvatarRadius(size) : size / 2;
  const badge = size < 48 ? 16 : Math.round(size * 0.34);
  const empty = shape === "team" && !src && !name.trim();
  return (
    <box id={id} role="button" label={label} title={label} focusable w={size} h={size} radius={corner} shrink={false} hoverGroup expanded={expanded} onPress={busy ? undefined : onPress} focusRing={{ width: 2, offset: 2, color: tk.c.ring, radius: corner }}>
      {empty ? (
        <box w={size} h={size} center radius={corner} fill={tk.c.surfaceInset}>
          <Icon icon={Icons.stella.Image} size={Math.round(size * 0.4)} color={tk.c.textWeak} />
        </box>
      ) : shape === "team" ? (
        <TeamAvatar id={seed} name={name} src={src} size={size} />
      ) : (
        <GroupAvatar size={size} src={src} />
      )}
      <box absolute={{ left: 0, top: 0 }} w={size} h={size} radius={corner} hover={tk.c.scrim} />
      <box absolute={{ right: -2, bottom: -2 }} w={badge} h={badge} center radius={badge / 2} fill={tk.c.background} border={tk.c.borderWeak}>
        <Icon icon={busy ? Icons.stella.LoaderCircle : Icons.stella.Camera} size={Math.round(badge * 0.5)} color={tk.c.textBase} spin={busy ? 0.9 : undefined} />
      </box>
    </box>
  );
});

/** A team's or group's live picture: pressing it picks a new one, and once set it also offers to remove it. */
export function PictureEditor({ id, owner, seed, src, size }: { id: string; owner: PictureOwner; seed: string; src: string | null; size: number }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const shape = owner.kind;
  const apply = async (choose: () => Promise<PreparedPicture | null | "clear">) => {
    setBusy(true);
    try {
      const next = await choose();
      if (next === null) return;
      await savePicture(owner, next === "clear" ? null : next);
    } catch (cause) {
      showToast({ title: t("messages.team.picture.failed"), description: errorText(cause), variant: "error" });
    } finally {
      setBusy(false);
    }
  };
  const change = () => void apply(() => pickPicture(t("messages.team.picture.filter")));
  const remove = () => void apply(async () => "clear");
  const label = src ? t("messages.team.picture.change") : t("messages.team.picture.add");
  if (!src) return <PictureFace id={id} shape={shape} seed={seed} name={owner.name} src={null} size={size} busy={busy} label={label} onPress={change} />;
  return (
    <DropdownMenu
      id={`${id}-menu`}
      open={open}
      onOpenChange={setOpen}
      minW={180}
      trigger={({ id: triggerId, open: shown, toggle }) => <PictureFace id={triggerId} shape={shape} seed={seed} name={owner.name} src={src} size={size} busy={busy} label={label} expanded={shown} onPress={toggle} />}
    >
      <MenuItem id={`${id}-change`} icon={Icons.stella.Image} onSelect={change}>
        {t("messages.team.picture.change")}
      </MenuItem>
      <MenuItem id={`${id}-remove`} icon={Icons.stella.Trash2} destructive onSelect={remove}>
        {t("messages.team.picture.remove")}
      </MenuItem>
    </DropdownMenu>
  );
}

/** A picture chosen before the team or group exists; it is uploaded once it does. */
export function DraftPicture({ id, shape, seed, name, picture, onChange, size }: { id: string; shape: "team" | "group"; seed: string; name: string; picture: PreparedPicture | null; onChange: (next: PreparedPicture | null) => void; size: number }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const change = async () => {
    setBusy(true);
    try {
      const next = await pickPicture(t("messages.team.picture.filter"));
      if (next) onChange(next);
    } catch (cause) {
      showToast({ title: t("messages.team.picture.failed"), description: errorText(cause), variant: "error" });
    } finally {
      setBusy(false);
    }
  };
  const label = picture ? t("messages.team.picture.change") : t("messages.team.picture.add");
  if (!picture) return <PictureFace id={id} shape={shape} seed={seed} name={name} src={null} size={size} busy={busy} label={label} onPress={() => void change()} />;
  return (
    <DropdownMenu
      id={`${id}-menu`}
      open={open}
      onOpenChange={setOpen}
      minW={180}
      trigger={({ id: triggerId, open: shown, toggle }) => <PictureFace id={triggerId} shape={shape} seed={seed} name={name} src={picture.preview} size={size} busy={busy} label={label} expanded={shown} onPress={toggle} />}
    >
      <MenuItem id={`${id}-change`} icon={Icons.stella.Image} onSelect={() => void change()}>
        {t("messages.team.picture.change")}
      </MenuItem>
      <MenuItem id={`${id}-remove`} icon={Icons.stella.Trash2} destructive onSelect={() => onChange(null)}>
        {t("messages.team.picture.remove")}
      </MenuItem>
    </DropdownMenu>
  );
}