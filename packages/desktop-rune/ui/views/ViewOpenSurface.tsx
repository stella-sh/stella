import { useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { MotifIllustration } from "../kit";
import { fontSize, look, useTokens } from "../theme";

export type ViewOpenVariant = "game" | "app" | "view";

export type ViewOpenSurfaceProps = {
  id: string;
  variant: ViewOpenVariant;
  title?: string;
  /** The page is on screen: the surface fades off it and leaves the tree. */
  ready: boolean;
  /** Draw the art on the first frame, for what is known to take a while. Otherwise a quick open only ever sees the page's own background. */
  immediate?: boolean;
};

const MOTIF = { game: "game", app: "apps", view: "views" } as const;
const QUICK_OPEN_MS = 120;
const COVER = { left: 0, top: 0, right: 0, bottom: 0 } as const;
const LEAVE = { opacity: 0, dur: 0.16, bounce: 0 } as const;
const ARRIVE = { opacity: 0, dur: 0.2, bounce: 0 } as const;
const TITLE = look(fontSize.xl, 600, { lh: 1.28, em: -0.014 });

export function ViewOpenSurface({ ready, ...props }: ViewOpenSurfaceProps) {
  return ready ? null : <Opening {...props} />;
}

function Opening({ id, variant, title, immediate = false }: Omit<ViewOpenSurfaceProps, "ready">) {
  const t = useT();
  const c = useTokens().c;
  const [waited, setWaited] = useState(immediate);
  useEffect(() => {
    if (waited) return;
    const timer = setTimeout(() => setWaited(true), QUICK_OPEN_MS);
    return () => clearTimeout(timer);
  }, [waited]);
  const drawn = waited || immediate;
  return (
    <col id={id} absolute={COVER} fill={c.background} center clip={0} px={24} pb={24} role="status" label={title || t("common.loading")} enter="none" exit={drawn ? LEAVE : "none"}>
      {drawn ? (
        <col align="center" gap={16} maxW="100%" inert enter={immediate ? "none" : ARRIVE}>
          <MotifIllustration id={`${id}-art`} motif={MOTIF[variant]} />
          <text {...TITLE} minH={fontSize.xl * 1.28} color={c.textStrong} textAlign="center" nowrap truncate>
            {title}
          </text>
        </col>
      ) : null}
    </col>
  );
}