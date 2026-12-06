import Link from "next/link";
import { appOpensLine, appPath, type CatalogAppEntry } from "@/lib/catalog-apps";
import c from "./catalog.module.css";

/** Beside a guide's download: the free App that opens when Stella is downloaded from here. */
export function AppOpensNote({ app }: { app: CatalogAppEntry }) {
  const line = appOpensLine(app);
  const [before, after] = line.split(app.name) as [string, string];
  return (
    <p className={c.opens}>
      {before}
      <Link href={appPath(app.id)}>{app.name}</Link>
      {after}
    </p>
  );
}

/** The App's screenshot, or an empty window with its name until there is one. */
export function AppShot({ app, className, eager = false }: { app: CatalogAppEntry; className?: string; eager?: boolean }) {
  if (!app.shot) {
    return (
      <div className={[c.shot, c.shotEmpty, className].filter(Boolean).join(" ")} aria-hidden="true">
        <div className={c.shotBar}>
          <i />
          <i />
          <i />
          <span>{app.name}</span>
        </div>
      </div>
    );
  }
  return (
    <div className={[c.shot, className].filter(Boolean).join(" ")} style={{ aspectRatio: `${app.shot.width} / ${app.shot.height}` }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- screenshots are served as they are */}
      <img
        src={app.shot.src}
        alt={app.shot.alt}
        width={app.shot.width}
        height={app.shot.height}
        loading={eager ? "eager" : "lazy"}
        decoding="async"
      />
    </div>
  );
}