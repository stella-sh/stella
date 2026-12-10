import { memo } from "react";
import { useT } from "@/shared/i18n";
import { Icon, Icons } from "../../../kit";
import { useTokens } from "../../../theme";
import { rune } from "../../../chat/engine";
import { PersonAvatar } from "../PersonAvatar";
import { socialCall } from "../social-source";

const PICTURE_EDGE_PX = 512;
const PICTURE_TYPES = ["png", "jpg", "jpeg", "gif", "webp", "heic", "avif"];

export type PreparedPicture = { name: string; contentType: string; body: Blob; width?: number; height?: number; preview: string };

/** Asks for one image file; null when the person cancels. */
export async function choosePicturePath(filterName: string): Promise<string | null> {
  const paths = await rune().dialog.openFile({ filters: [{ name: filterName, extensions: PICTURE_TYPES }] });
  return paths?.[0] ?? null;
}

const dataUrlBlob = (dataUrl: string): Blob | null => {
  const match = /^data:([^;,]+);base64,(.*)$/su.exec(dataUrl);
  if (!match) return null;
  const binary = atob(match[2]!);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: match[1] });
};

/** Shrinks the picked image to a picture-sized copy so uploads stay small; falls back to the file itself. */
export async function preparePicture(path: string): Promise<PreparedPicture> {
  const base = path.split(/[\\/]/u).pop() ?? "picture";
  const shrunk = await globalThis.stella.host?.imagePreview?.(path, PICTURE_EDGE_PX).catch(() => null);
  const blob = shrunk ? dataUrlBlob(shrunk.dataUrl) : null;
  if (shrunk && blob) {
    const ext = blob.type === "image/png" ? "png" : blob.type === "image/webp" ? "webp" : "jpg";
    return { name: `${base.replace(/\.[^.]+$/u, "")}.${ext}`, contentType: blob.type, body: blob, width: shrunk.width, height: shrunk.height, preview: shrunk.dataUrl };
  }
  const file = Bun.file(path);
  return { name: base, contentType: file.type || "image/jpeg", body: file, preview: path };
}

/** Uploads a picture with no conversation, which the backend can only use as a profile, group or team picture. */
export async function uploadPicture(picture: PreparedPicture): Promise<string> {
  const upload = await socialCall("social.attach", {
    name: picture.name,
    contentType: picture.contentType,
    bytes: picture.body.size,
    ...(picture.width && picture.height ? { width: picture.width, height: picture.height } : {}),
  });
  const response = await fetch(upload.uploadUrl, { method: "PUT", headers: { "content-type": picture.contentType, ...upload.headers }, body: picture.body });
  if (!response.ok) throw new Error(`upload ${response.status}`);
  return upload.attachmentId;
}

/** A large picture with a small camera badge; pressing it picks a new one. */
export const PictureButton = memo(function PictureButton({ id, personId, name, src, size, busy, onPress }: { id: string; personId: string; name: string; src: string | null; size: number; busy?: boolean; onPress: () => void }) {
  const t = useT();
  const tk = useTokens();
  const badge = Math.round(size * 0.34);
  return (
    <box id={id} role="button" label={src ? t("messages.profile.picture.change") : t("messages.profile.picture.add")} title={src ? t("messages.profile.picture.change") : t("messages.profile.picture.add")} titleSide="right" focusable w={size} h={size} radius={size / 2} hoverGroup onPress={busy ? undefined : onPress} focusRing={{ width: 2, offset: 2, color: tk.c.ring, radius: size / 2 }}>
      {src || name.trim() ? (
        <PersonAvatar id={personId} name={name} src={src} size={size} />
      ) : (
        <box w={size} h={size} center radius={size / 2} fill={tk.c.surfaceInset}>
          <Icon icon={Icons.stella.User} size={Math.round(size * 0.42)} color={tk.c.textWeak} />
        </box>
      )}
      <box absolute={{ left: 0, top: 0 }} w={size} h={size} radius={size / 2} hover={tk.c.scrim} />
      <box absolute={{ right: -2, bottom: -2 }} w={badge} h={badge} center radius={badge / 2} fill={tk.c.background} border={tk.c.borderWeak}>
        <Icon icon={busy ? Icons.stella.LoaderCircle : Icons.stella.Camera} size={Math.round(badge * 0.5)} color={tk.c.textBase} spin={busy ? 0.9 : undefined} />
      </box>
    </box>
  );
});