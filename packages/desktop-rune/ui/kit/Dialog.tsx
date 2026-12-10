import { Surface } from "../looks/seams";
import { useContext, useCallback, useRef, type ReactNode } from "react";
import { font, fontSize, look, radius, useTokens } from "../theme";
import { useT } from "../i18n";
import { IconButton } from "./Button";
import { Icon, Icons } from "./icons";
import { DismissLayer } from "./dismiss-layer";
import { dialogGlass } from "./legible-glass";
import { onPhone } from "../shell/phone";
import { PhonePhotoViewer, PhotoGallery } from "./PhonePhotoViewer";

const SIZES = { sm: { w: 400, h: 440 }, md: { w: 480, h: 512 }, lg: { w: 720, h: 512 }, xl: { w: 860, h: 640 }, page: { w: 1120, h: 820 } } as const;
const SCRIM_ENTER = { opacity: 0, dur: 0.25 } as const;
const SCRIM_EXIT = { opacity: 0, dur: 0.15 } as const;
const DIALOG_ENTER = { opacity: 0, scale: 0.96, dur: 0.3 } as const;
const DIALOG_EXIT = { opacity: 0, scale: 0.96, dur: 0.15 } as const;
const DIALOG_TITLE_TEXT = look(fontSize["2xl"], 600, { lh: 1.2, em: -0.03, family: font.display });
const DIALOG_DESC_TEXT = look(fontSize.md, font.sansWeight, { lh: 1.43 });
const MODAL_CLICK_OUTSIDE = { clickOutside: true } as const;
const MODAL_NO_OUTSIDE = { clickOutside: false } as const;
const LIGHTBOX_CLOSE_ABS = { top: -14, right: -14 } as const;
const NOOP = () => {};

export type DialogSize = keyof typeof SIZES;

export type DialogProps = {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  size?: DialogSize;
  fit?: boolean;
  label?: string;
  closeOnBackdrop?: boolean;
  children: ReactNode;
};

/** A window-covering scrim that fades in (desktop-ui's dialog and lightbox overlays). */
export function Scrim({ id, color, onPress }: { id: string; color: string; onPress?: () => void }) {
  return <box id={id} fixed inset={0} raise={50} fill={color} enter={SCRIM_ENTER} exit={SCRIM_EXIT} onPress={onPress} />;
}

/**
 * desktop-ui's `Dialog` (Radix): scrim plus a centred legible-glass panel, 480×512 (md), 720 (lg),
 * 860×640 (xl) or 1120×820 (page), shrinking with the window. The panel hangs from the top of its
 * box and grows to its content (`fit` centres it instead); Escape and the scrim close it.
 */
export function Dialog({ id, open, onOpenChange, size = "md", fit = false, label, closeOnBackdrop = true, children }: DialogProps) {
  const t = useTokens();
  const g = dialogGlass(t);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const close = useCallback(() => onOpenChangeRef.current(false), []);
  if (!open) return null;
  const s = SIZES[size];
  return (
    <>
      <Scrim id={`${id}-scrim`} color={t.c.scrim} />
      <col id={`${id}-layer`} fixed inset={0} raise={51} center pad={8} onPress={closeOnBackdrop ? close : undefined}>
        <col id={`${id}-container`} w={s.w} maxW="100%" h={fit ? undefined : s.h} maxH="100%" align="center" justify="start">
          <Surface slot="dialog" as="col" variant={size}
            id={id}
            role="dialog"
            label={label}
            modal={closeOnBackdrop ? MODAL_CLICK_OUTSIDE : MODAL_NO_OUTSIDE}
            onDismiss={close}
            w="full"
            h={size === "page" ? "full" : undefined}
            maxH="100%"
            minH={fit ? undefined : 280}
            align="start"
            radius={radius["2xl"]}
            border={g.border}
            fx={g.fx}
            fill={g.fill}
            shadows={g.shadows}
            clip={radius["2xl"]}
            pad={1}
            enter={g.enter}
            exit={g.exit}
            onPress={NOOP}
          >
            <DismissLayer.Provider value={close}>{children}</DismissLayer.Provider>
          </Surface>
        </col>
      </col>
    </>
  );
}

export function DialogHeader({ children }: { children: ReactNode }) {
  return (
    <row w="full" pt={20} pr={16} pb={16} pl={24} justify="between" align="center" shrink={false}>
      {children}
    </row>
  );
}

export function DialogTitle({ children }: { children: ReactNode }) {
  const t = useTokens();
  return (
    <text {...DIALOG_TITLE_TEXT} color={t.c.textStrong} role="heading" grow={1} shrink>
      {children}
    </text>
  );
}

export function DialogDescription({ children }: { children: ReactNode }) {
  const t = useTokens();
  return (
    <text {...DIALOG_DESC_TEXT} color={t.c.mutedForeground} w="full" pt={0} pr={16} pb={16} pl={24} mt={-8}>
      {children}
    </text>
  );
}

export function DialogBody({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <col id={id} w="full" grow={1} minH={0} scrollY>
      {children}
    </col>
  );
}

export function DialogCloseButton({ id, onPress }: { id?: string; onPress?: () => void }) {
  const t = useT();
  const dismiss = useContext(DismissLayer);
  return <IconButton id={id} icon={Icons.stella.X} label={t("common.close")} size={24} iconSize={16} onPress={onPress ?? dismiss ?? undefined} />;
}

export type ImageLightboxProps = { id: string; open: boolean; onOpenChange: (open: boolean) => void; src: string; alt?: string; referrer?: "none" };

/**
 * desktop-ui's `ImageLightbox`: the image at its size (window minus 80pt at most) over a darker scrim, a round close button on its corner.
 * On the phone it is the photo viewer instead, swiping through the `PhotoGallery` it sits in.
 */
export function ImageLightbox({ id, open, onOpenChange, src, alt, referrer }: ImageLightboxProps) {
  const tk = useTokens();
  const t = useT();
  const gallery = useContext(PhotoGallery);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const close = useCallback(() => onOpenChangeRef.current(false), []);
  if (!open) return null;
  if (onPhone()) {
    const at = gallery ? gallery.indexOf(src) : -1;
    const photos = at >= 0 && gallery ? gallery.map((url) => ({ src: url, ...(url === src && alt ? { alt } : {}), ...(referrer ? { referrer } : {}) })) : [{ src, ...(alt ? { alt } : {}), ...(referrer ? { referrer } : {}) }];
    return <PhonePhotoViewer id={id} photos={photos} start={Math.max(0, at)} onClose={close} />;
  }
  return (
    <>
      <Scrim id={`${id}-scrim`} color="#0000008c" />
      <col id={`${id}-layer`} fixed inset={0} raise={61} center pad={40} onPress={close}>
        <box
          id={id}
          role="dialog"
          label={alt || t("ui.imageLightbox.title")}
          modal={MODAL_CLICK_OUTSIDE}
          onDismiss={close}
          maxW="100%"
          maxH="100%"
          enter={DIALOG_ENTER}
          exit={DIALOG_EXIT}
          onPress={NOOP}
        >
          <image id={`${id}-image`} src={src} {...(referrer ? { referrer } : {})} fit="contain" radius={radius["2xl"]} border={tk.c.borderWeak} shadows={tk.shadow.xl} />
          <box
            id={`${id}-close`}
            role="button"
            label={t("ui.imageLightbox.close")}
            title={t("ui.imageLightbox.close")}
            focusable
            absolute={LIGHTBOX_CLOSE_ABS}
            w={32}
            h={32}
            radius={16}
            center
            fill={tk.c.glassTop}
            gradient={tk.gradient.glass}
            border={tk.c.borderWeak}
            shadows={tk.shadow.md}
            hoverColor={tk.c.foreground}
            cursor="pointer"
            onPress={close}
          >
            <Icon icon={Icons.stella.X} size={18} color={tk.c.mutedForeground} />
          </box>
        </box>
      </col>
    </>
  );
}

