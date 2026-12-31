import { useEffect, useState } from "react";
import { APP_ICON_VIEW, readAppIcon } from "@stella/contracts/app-icon";
import { viewSourceHash } from "@stella/views/paths";
import { Icons, type IconData } from "../kit";

type Tile = { id: string; title: string; icon?: string; native: boolean };

export function pinIcon(pin: Tile): IconData {
  const icon = pin.icon && readAppIcon(pin.icon);
  if (!icon || !("svg" in icon)) return pin.native ? Icons.stella.AppWindowMac : Icons.stella.Globe;
  const body = icon.svg.slice(icon.svg.indexOf(">") + 1, -"</svg>".length);
  return { name: `dock/${viewSourceHash(icon.svg)}`, view: APP_ICON_VIEW, body };
}

export function useDockPins() {
  const [pins, setPins] = useState<Tile[]>([]);
  useEffect(() => {
    const api = window.desktop?.system;
    if (!api?.listDockPins) return;
    let revision = 0;
    const reload = () => {
      const current = ++revision;
      void api
        .listDockPins()
        .then((next) => {
          if (current === revision) setPins(next);
        })
        .catch(() => {});
    };
    const stop = api.onDockChanged(reload);
    reload();
    return () => {
      revision++;
      stop();
    };
  }, []);
  return pins;
}
