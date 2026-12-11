import { memo, useEffect, useId, useState } from "react";
import { useT } from "@/shared/i18n";
import { showOpenPathError } from "@/features/chat/lib/open-local-path";
import { DropdownMenu, Icon, Icons, MenuItem, MenuSeparator, withStroke } from "../kit";
import { fontSize, useTokens, radius } from "../theme";

type Opener = { id: string; label: string; kind: "app" | "default" | "reveal" };

const OPENER_CACHE_TTL_MS = 60_000;
const OPENER_CACHE_MAX = 128;
const openerCache = new Map<string, { at: number; openers: Opener[] }>();

const openerCacheKey = (filePath: string): string => {
  const base = filePath.split(/[\\/]/).pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) return `ext:${base.slice(dot + 1).toLowerCase()}`;
  return `path:${filePath}`;
};

const readCachedOpeners = (filePath: string): Opener[] | null => {
  const key = openerCacheKey(filePath);
  const hit = openerCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > OPENER_CACHE_TTL_MS) {
    openerCache.delete(key);
    return null;
  }
  openerCache.delete(key);
  openerCache.set(key, hit);
  return hit.openers;
};

const writeCachedOpeners = (filePath: string, openers: Opener[]) => {
  const key = openerCacheKey(filePath);
  openerCache.delete(key);
  openerCache.set(key, { at: Date.now(), openers });
  while (openerCache.size > OPENER_CACHE_MAX) {
    const oldest = openerCache.keys().next().value;
    if (oldest === undefined) break;
    openerCache.delete(oldest);
  }
};

export const OpenWithMenu = memo(function OpenWithMenu({ filePath }: { filePath: string }) {
  const t = useT();
  const tokens = useTokens();
  const id = `open-with:${useId()}`;
  const [open, setOpen] = useState(false);
  const [openerResult, setOpenerResult] = useState<{ filePath: string; openers: Opener[] } | null>(null);
  const openers = openerResult?.filePath === filePath ? openerResult.openers : null;

  useEffect(() => {
    if (!open || openers) return;
    const cached = readCachedOpeners(filePath);
    if (cached) {
      setOpenerResult({ filePath, openers: cached });
      return;
    }
    let cancelled = false;
    const api = window.desktop?.system;
    if (!api?.listExternalOpeners) {
      setOpenerResult({ filePath, openers: [] });
      return;
    }
    void api
      .listExternalOpeners(filePath)
      .then((result) => {
        const next = result?.openers ?? [];
        writeCachedOpeners(filePath, next);
        if (!cancelled) setOpenerResult({ filePath, openers: next });
      })
      .catch(() => {
        if (!cancelled) setOpenerResult({ filePath, openers: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [open, openers, filePath]);

  const select = (openerId: string) => {
    const api = window.desktop?.system;
    if (!api?.openWithExternal) return;
    void api
      .openWithExternal(filePath, openerId)
      .then((result) => {
        if (!result?.ok && result?.error) showOpenPathError(result.error);
      })
      .catch(() => undefined);
  };

  const appOpeners = openers?.filter((entry) => entry.kind === "app") ?? [];
  const builtins = openers?.filter((entry) => entry.kind !== "app") ?? [];
  return (
    <DropdownMenu
      id={id}
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="end"
      sideOffset={6}
      trigger={(trigger) => (
        <box
          id={trigger.id}
          role="button"
          focusable
          title={t("app.chat.openWith.otherWaysTitle")}
          label={t("app.chat.openWith.otherWaysLabel")}
          pad={2}
          radius={radius.xs}
          center
          hoverGroup
          focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
          onPress={trigger.toggle}
        >
          <box hoverColor={tokens.c.textStrong}>
            <Icon icon={withStroke(Icons.stella.ChevronDown, 2)} size={12} color={trigger.open ? tokens.c.textStrong : tokens.c.textWeak} />
          </box>
        </box>
      )}
    >
      {openers === null ? (
        <text py={6} px={12} size={fontSize.sm} color={tokens.c.textWeak}>
          {t("app.chat.openWith.loading")}
        </text>
      ) : (
        <>
          {appOpeners.map((opener) => (
            <MenuItem key={opener.id} onSelect={() => select(opener.id)}>
              {opener.label}
            </MenuItem>
          ))}
          {appOpeners.length > 0 && builtins.length > 0 ? <MenuSeparator /> : null}
          {builtins.map((opener) => (
            <MenuItem key={opener.id} onSelect={() => select(opener.id)}>
              {opener.label}
            </MenuItem>
          ))}
        </>
      )}
    </DropdownMenu>
  );
});
