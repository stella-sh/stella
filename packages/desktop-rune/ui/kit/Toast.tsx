import { Surface } from "../looks/seams";
import { createContext, useContext, useState, useSyncExternalStore } from "react";
import { fontSize, layer, look, radius, useTokens, derive } from "../theme";
import { useT } from "../i18n";
import { Button, ButtonSpinner, IconButton } from "./Button";
import { Icon, Icons } from "./icons";
import { legibleGlass } from "./legible-glass";

export type ToastAction = { label: string; onClick: () => void };
export type ToastDetail = { label: string; text: string };
export type ToastOptions = {
  /** Optional explicit dedupe key; pass a unique receipt id when distinct toasts may share title/description. */
  key?: string;
  title?: string;
  description?: string;
  detail?: ToastDetail;
  variant?: "default" | "success" | "error" | "loading";
  duration?: number;
  action?: ToastAction;
  secondaryAction?: ToastAction;
};
type Toast = ToastOptions & { id: string };

let toasts: Toast[] = [];
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const keys = new Map<string, string>();

function emit(next: Toast[]) {
  toasts = next;
  for (const l of listeners) l();
}

export function dismissToast(id: string): void {
  if (!id) return;
  const timer = timers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(id);
  for (const [k, v] of keys) if (v === id) keys.delete(k);
  emit(toasts.filter((t) => t.id !== id));
}

export function showToast(options: ToastOptions | string): string {
  const opts = typeof options === "string" ? { description: options } : options;
  const dedupe = opts.key ?? `${opts.variant ?? "default"}::${opts.title ?? ""}::${opts.description ?? ""}`;
  const existing = keys.get(dedupe);
  const id = existing ?? Math.random().toString(36).substring(2, 9);
  if (existing) {
    emit(toasts.map((t) => (t.id === existing ? { ...t, ...opts, id } : t)));
    const prev = timers.get(existing);
    if (prev !== undefined) clearTimeout(prev);
    timers.delete(existing);
  } else {
    emit([...toasts, { id, ...opts }]);
    keys.set(dedupe, id);
  }
  if (opts.duration !== 0 && !opts.detail) {
    timers.set(
      id,
      setTimeout(() => {
        keys.delete(dedupe);
        dismissToast(id);
      }, opts.duration || 4000),
    );
  }
  return id;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Where a window that is not the desktop's places its toasts instead (the phone: full width, under its status and top bars). */
export const ToastPlacementContext = createContext<{ top: number; left: number; right: number } | null>(null);


export function ToastRegion({ top = 48 }: { top?: number }) {
  const list = useSyncExternalStore(subscribe, () => toasts);
  const placed = useContext(ToastPlacementContext);
  if (list.length === 0) return null;
  return (
    <Surface slot="toast.region" as="col" id="toast-region" fixed absolute={placed ?? { top, right: 16 }} raise={layer.toast} {...(placed ? {} : { w: 400 })} maxW="100%" gap={8}>
      {list.map((t) => (
        <ToastItem key={t.id} toast={t} onClose={() => dismissToast(t.id)} />
      ))}
    </Surface>
  );
}

const TITLE = look(fontSize.base, 500, { lh: 1.43 });
const DESC = look(fontSize.base, 500, { lh: 1.55 });

export function ToastItem({ toast, onClose }: { toast: Toast; onClose: () => void }) {
  const t = useTokens();
  const tr = useT();
  const c = t.c;
  const [detailOpen, setDetailOpen] = useState(false);
  const g = derive(t, "toast-glass", (t) => legibleGlass(t, t.shadow.overlay));
  const hasActions = toast.action || toast.secondaryAction;
  return (
    <Surface slot="toast" as="row" variant={toast.variant ?? "default"} about={{ id: toast.id, name: toast.title, detail: toast.description }}
      id={`toast-${toast.id}`}
      role="status"
      w="full"
      gap={16}
      align="start"
      px={16 + 1}
      py={14 + 1}
      radius={radius.lg}
      border={g.border}
      fx={g.fx}
      fill={g.fill}
      shadows={g.shadows}
      clip={radius.lg}
      enter={{ y: -12, scale: 0.98, dur: 0.18 }}
      exit={{ scale: 0.96, dur: 0.12 }}
      layout={0.15}
    >
      {toast.variant === "success" || toast.variant === "error" || toast.variant === "loading" ? (
        <box id="toast-status" w={16} h={20} center shrink={false} mr={-6}>
          {toast.variant === "loading" ? <ButtonSpinner size={16} color={c.textWeak} /> : <Icon icon={toast.variant === "success" ? Icons.stella.CheckCircle2 : Icons.stella.AlertCircle} size={16} color={toast.variant === "success" ? c.success : c.destructive} />}
        </box>
      ) : null}
      <col grow={1} shrink minW={0} gap={2} pr={!toast.title && hasActions ? 28 : 0}>
        {toast.title ? (
          <text {...TITLE} color={c.textStrong} pr={22}>
            {toast.title}
          </text>
        ) : null}
        {toast.description || hasActions ? (
          <row w="full" gap={12} align="center" justify="between">
            {toast.description ? (
              <text {...DESC} color={c.textBase} grow={1} shrink pr={toast.title ? 0 : 22}>
                {toast.description}
              </text>
            ) : null}
            {hasActions ? (
              <row gap={6} align="center" shrink={false} my={-2}>
                {toast.secondaryAction ? (
                  <Button
                    id={`toast-${toast.id}-secondary`}
                    variant="ghost"
                    size="sm"
                    onPress={() => {
                      toast.secondaryAction!.onClick();
                      onClose();
                    }}
                  >
                    {toast.secondaryAction.label}
                  </Button>
                ) : null}
                {toast.action ? (
                  <Button
                    id={`toast-${toast.id}-action`}
                    variant="primary"
                    size="sm"
                    onPress={() => {
                      toast.action!.onClick();
                      onClose();
                    }}
                  >
                    {toast.action.label}
                  </Button>
                ) : null}
              </row>
            ) : null}
          </row>
        ) : null}
        {toast.detail ? (
          <col mt={4} gap={6}>
            <text {...look(fontSize.sm, 500)} color={c.textWeak} hoverColor={c.textBase} role="button" focusable onPress={() => setDetailOpen(!detailOpen)}>
              {`${detailOpen ? "▾" : "▸"} ${toast.detail.label}`}
            </text>
            {detailOpen ? (
              <col maxH={160} scrollY>
                <text mono size={11} lineHeight={16.5} color={c.textWeak} selectable>
                  {toast.detail.text}
                </text>
              </col>
            ) : null}
          </col>
        ) : null}
      </col>
      <box absolute={{ top: 11, right: 11 }}>
        <IconButton id={`toast-${toast.id}-close`} icon={Icons.stella.X} label={tr("common.close")} size="sm" onPress={onClose} />
      </box>
    </Surface>
  );
}
