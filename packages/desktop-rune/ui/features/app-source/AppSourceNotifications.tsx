import { memo, useMemo } from "react";
import { releaseKey, releaseSummary } from "@stella/contracts/stella-releases";
import type {
  AppSourceActionResult,
  AppSourceConflicts,
  AppSourceWaiting,
} from "@stella/contracts/desktop/app-source";
import { useT, useTPlural } from "@/shared/i18n";
import {
  useNotificationSource,
  type NotificationInput,
} from "@/features/notifications/notification-store";
import {
  appSourceApi,
  useAppSourceState,
  usePendingAppSourceAction,
  useRelayedAgents,
} from "./app-source-store";
import { addOffer, describeChange, deviceLabel, useAppSourceAction, useNow } from "./AppSourceCards";
import { releaseNewIn } from "@/features/whats-new/release-news";
import { whatsNewDialog } from "@/features/whats-new/whats-new-store";

const ARRIVED_SHOWN_MS = 12 * 60 * 60_000;

type Translate = ReturnType<typeof useT>;

const conflictDetail = (t: Translate, conflicts: AppSourceConflicts) => {
  const names = conflicts.files.map((file) => file.split("/").at(-1) ?? file);
  const shown = names.slice(0, 2).join(", ");
  const files = names.length > 2 ? `${shown} +${names.length - 2}` : shown;
  const how =
    conflicts.why === "allowance"
      ? t("shell.appSource.conflicts.allowance")
      : t("shell.appSource.conflicts.unsure");
  return files ? `${files} · ${how}` : how;
};

export const AppSourceNotifications = memo(function AppSourceNotifications({
  conversationId,
}: {
  conversationId: string | null;
}) {
  const t = useT();
  const tPlural = useTPlural();
  const now = useNow();
  const state = useAppSourceState();
  const relayed = useRelayedAgents(conversationId);
  const pending = usePendingAppSourceAction();
  const api = appSourceApi();
  const arrivedSha = state?.arrived && !state.arrived.change ? state.arrived.sha : null;
  const news = useMemo(() => (arrivedSha ? releaseNewIn(arrivedSha) : null), [arrivedSha]);
  const items: NotificationInput[] = [];

  const { run } = useAppSourceAction();
  const act = (key: string, action: () => Promise<AppSourceActionResult>) => () => run(key, action);

  if (state && api) {
    const merging = state.merging !== undefined;
    const blocked = state.busy || pending !== null || merging;
    const arrived = state.arrived;
    if (
      arrived &&
      now - arrived.date < ARRIVED_SHOWN_MS &&
      !state.recent.some(
        (commit) => commit.sha === arrived.sha && commit.agentId && relayed.has(commit.agentId),
      )
    ) {
      const key = `arrived:${arrived.flip}`;
      const change = arrived.change;
      items.push({
        id: `app-source:arrived:${arrived.sha}`,
        kind: change !== undefined ? "device-change" : "update",
        title:
          change === undefined
            ? t("shell.notifications.stellaUpdated")
            : arrived.from
              ? t("shell.appSource.updates.fromDevice", { device: deviceLabel(arrived.from) })
              : t("shell.appSource.updates.fromOtherComputer"),
        detail: arrived.undone
          ? t("shell.notifications.undone")
          : change !== undefined
            ? describeChange(t, change)
            : news
              ? releaseSummary(news)
              : arrived.from
                ? t("shell.notifications.updatedFrom", { device: deviceLabel(arrived.from) })
                : t("shell.appSource.updates.newVersionDetail"),
        ...(change === undefined
          ? {
              open: {
                lasting: news ? { open: "whats-new" as const, release: releaseKey(news) } : { open: "whats-new" as const },
                run: () => whatsNewDialog.open(news ? releaseKey(news) : undefined),
              },
            }
          : {}),
        createdAt: arrived.date,
        busy: pending === key,
        busyLabel: arrived.undone ? t("shell.appSource.updating") : t("shell.appSource.updates.undoing"),
        actions: !state.developerCheckout
          ? [
              {
                label: arrived.undone ? t("shell.appSource.update") : t("shell.appSource.undo"),
                keep: true,
                panelOnly: true,
                disabled: blocked,
                run: act(key, () => api.undo(arrived.flip)),
              },
            ]
          : [],
      });
    }

    if (state.releaseRefused) {
      items.push({
        id: `app-source:release-refused:${state.releaseRefused.version}`,
        kind: "update",
        title: t("shell.appSource.updates.releaseRefusedTitle"),
        detail: t("shell.appSource.updates.releaseRefused"),
      });
    }

    const version = state.waiting.find(
      (offer): offer is Extract<AppSourceWaiting, { kind: "version" }> => offer.kind === "version",
    );
    if (version?.conflicts && !state.busy && !merging && !version.adding && !version.draft && !version.byItself) {
      items.push({
        id: `app-source:conflicts:${version.key}`,
        kind: "update",
        offer: true,
        title: t("shell.appSource.conflicts.title"),
        detail: conflictDetail(t, version.conflicts),
        busy: pending === version.key,
        busyLabel: t("shell.appSource.updating"),
        actions: [
          {
            label: t("shell.appSource.update"),
            primary: true,
            keep: true,
            disabled: blocked,
            run: act(version.key, () => addOffer(version)),
          },
        ],
      });
    }

    // Only what waits on the user, one row per change: what Automatic updates will take, what a task is still making,
    // what is being merged or put in right now (unless the user just pressed its Update here), and a draft another
    // ready draft already holds are Stella's to finish, and an Update on them would only be refused.
    for (const offer of state.waiting) {
      if (offer.kind === "version") continue;
      const mine = pending === offer.key;
      if (offer.includedIn) continue;
      if (!mine && (state.busy || merging || offer.adding || offer.byItself || offer.taskRunning)) continue;
      const adding = offer.adding || mine;
      if (offer.agentId && relayed.has(offer.agentId)) continue;
      const shape = offer.restart
        ? t("shell.appSource.restarts")
        : tPlural("shell.appSource.files", offer.files);
      items.push({
        id: `app-source:draft:${offer.name}:${offer.sha}`,
        kind: "update",
        offer: true,
        title: offer.summary,
        detail:
          offer.problem ??
          (offer.stale ? t("shell.appSource.outdated") : `${t("shell.appSource.title")} · ${shape}`),
        busy: adding,
        busyLabel: t("shell.appSource.updating"),
        actions: [
          {
            label: t("shell.appSource.update"),
            primary: true,
            keep: true,
            disabled: blocked && !adding,
            run: act(offer.key, () => addOffer(offer)),
          },
        ],
      });
    }
  }

  useNotificationSource("app-source", items);
  return null;
});
