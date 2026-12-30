import { memo, useEffect, useMemo } from "react";
import { localizeRelease, releaseKey, releaseSummary } from "@stella/contracts/stella-releases";
import type {
  AppSourceActionResult,
  AppSourceConflicts,
  AppSourceDraftOffer,
  AppSourceWaiting,
} from "@stella/contracts/desktop/app-source";
import { useLocale, useT, useTPlural } from "@/shared/i18n";
import {
  useNotificationSource,
  type NotificationInput,
} from "@/features/notifications/notification-store";
import {
  appSourceApi,
  useAppSourceState,
  usePendingAppSourceAction,
  offersUpdate,
  useRelayedAgents,
  versionOffer,
} from "./app-source-store";
import { describeChange, deviceLabel, RELEASE_REFUSED_KEYS, useAppSourceAction, useNow } from "./AppSourceCards";
import { uiState } from "@/platform/ui-state";
import { releaseNewIn } from "@/features/whats-new/release-news";
import { whatsNewDialog } from "@/features/whats-new/whats-new-store";

const ARRIVED_SHOWN_MS = 12 * 60 * 60_000;
const UPDATE_ALL_KEY = "update-all";

type VersionOffer = Extract<AppSourceWaiting, { kind: "version" }>;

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
  const locale = useLocale();
  const now = useNow();
  const state = useAppSourceState();
  const relayed = useRelayedAgents(conversationId);
  const pending = usePendingAppSourceAction();
  const api = appSourceApi();
  const arrivedSha = state?.arrived && !state.arrived.change ? state.arrived.sha : null;
  const news = useMemo(() => (arrivedSha ? releaseNewIn(arrivedSha) : null), [arrivedSha]);
  const roundup = news?.showOnUpdate && state?.arrived && !state.arrived.undone && !state.wentBack &&
    now - state.arrived.date < ARRIVED_SHOWN_MS ? releaseKey(news) : null;
  useEffect(() => {
    if (!roundup || uiState.getItem("stella.whatsNew.openedRoundup") === roundup) return;
    whatsNewDialog.open(roundup);
    uiState.setItem("stella.whatsNew.openedRoundup", roundup);
  }, [roundup]);
  const items: NotificationInput[] = [];

  const { run } = useAppSourceAction();
  const act = (key: string, action: () => Promise<AppSourceActionResult>) => () => run(key, action);

  if (state && api) {
    const merging = state.merging !== undefined;
    const blocked = state.busy || pending !== null || merging;
    const arrived = state.arrived;
    const wentBack = state.wentBack;
    if (wentBack && now - wentBack.date < ARRIVED_SHOWN_MS) {
      items.push({
        id: `app-source:went-back:${wentBack.left}`,
        kind: "update",
        title: t("shell.notifications.wentBack.title"),
        detail: t(wentBack.ownChanges ? "shell.notifications.wentBack.own" : "shell.notifications.wentBack.clean", { release: wentBack.release }),
        toast: true,
        createdAt: wentBack.date,
      });
    }
    if (
      arrived &&
      // The update that didn't start didn't arrive either.
      !(wentBack && arrived.change === undefined) &&
      now - arrived.date < ARRIVED_SHOWN_MS &&
      // More of the same kind goes in right behind it: only the last one is told.
      !state.waiting.some((offer) =>
        offer.kind === "draft"
          ? arrived.change !== undefined && offer.byItself && !offer.taskRunning && !offer.includedIn && offer.waitsFor !== "idle"
          : arrived.change === undefined && state.autoUpdate && offer.autoPending && offer.waitsFor !== "idle",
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
            : arrived.own
              ? t("shell.appSource.title")
              : arrived.from
              ? t("shell.appSource.updates.fromDevice", { device: deviceLabel(arrived.from) })
              : t("shell.appSource.updates.fromOtherComputer"),
        detail: arrived.undone
          ? t("shell.notifications.undone")
          : change !== undefined
            ? describeChange(t, change)
            : news
              ? releaseSummary(localizeRelease(news, locale))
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
        // A featured roundup opens instead of a second toast. Keep the bell entry either way.
        toast: !roundup && !arrived.quiet && !arrived.undone,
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
        detail: t(RELEASE_REFUSED_KEYS[state.releaseRefused.why]),
      });
    }

    // One row and one Update for everything Update is offered for (offersUpdate), shown only once it is ready: while a
    // task still makes a draft, a merge runs or anything is being prepared or put in, there is nothing to press yet.
    const version = versionOffer(state);
    const drafts = state.waiting.filter(
      (offer): offer is AppSourceDraftOffer =>
        offer.kind === "draft" && offersUpdate(state, offer) && !offer.includedIn && !(offer.agentId && relayed.has(offer.agentId)),
    );
    const shownVersion = version && !version.adding && offersUpdate(state, version) ? version : null;
    const updating = pending === UPDATE_ALL_KEY;
    const inProgress =
      state.busy ||
      merging ||
      state.preparing !== undefined ||
      state.waiting.some((offer) => offer.adding || (offer.kind === "draft" && offer.taskRunning));
    const count = drafts.length + (shownVersion ? 1 : 0);
    if (count > 0 && (updating || !inProgress)) {
      const onlyDraft = count === 1 ? (drafts[0] ?? null) : null;
      const onlyVersion = count === 1 && !onlyDraft ? shownVersion : null;
      const shape = (offer: AppSourceDraftOffer) =>
        offer.problem ??
        (offer.waitsFor === "idle" ? t("shell.appSource.whenIdle") : offer.stale
          ? t("shell.appSource.outdated")
          : `${t("shell.appSource.title")} · ${offer.restart ? t("shell.appSource.restarts") : tPlural("shell.appSource.files", offer.files)}`);
      const versionTitle = (offer: VersionOffer) =>
        offer.conflicts ? t("shell.appSource.conflicts.title") : t("shell.appSource.updates.newVersion");
      const versionDetail = (offer: VersionOffer) =>
        offer.conflicts ? conflictDetail(t, offer.conflicts) : offer.waitsFor === "idle" ? t("shell.appSource.whenIdle") : t("shell.appSource.updates.newVersionDetail");
      const manualDrafts = drafts.filter((offer) => !offer.byItself);
      const manualVersion = shownVersion && (!state.autoUpdate || !shownVersion.autoPending) ? shownVersion : null;
      const manual = manualDrafts.length > 0 || manualVersion !== null;
      const rowDrafts = manual ? manualDrafts : drafts;
      const rowVersion = manual ? manualVersion : shownVersion;
      const keys = [...rowDrafts.map((offer) => offer.key), ...(rowVersion ? [rowVersion.key] : [])];
      const madeAt = rowVersion ? 0 : Math.max(0, ...rowDrafts.map((offer) => offer.date ?? 0));
      const summaries = drafts
        .sort((a, b) => Number(!!a.byItself) - Number(!!b.byItself) || b.date - a.date)
        .map((offer) => offer.summary);
      if (manualVersion) summaries.unshift(versionTitle(manualVersion));
      else if (shownVersion) summaries.push(versionTitle(shownVersion));
      items.push({
        id: `app-source:${manual ? "ready" : "automatic"}:${keys.join(",")}`,
        kind: "update",
        offer: true,
        ...(madeAt > 0 ? { createdAt: madeAt } : {}),
        title: onlyDraft
          ? onlyDraft.summary
          : onlyVersion
            ? versionTitle(onlyVersion)
            : t("shell.appSource.title"),
        detail: onlyDraft
          ? shape(onlyDraft)
          : onlyVersion
            ? versionDetail(onlyVersion)
            : summaries.join(" · "),
        toast: manual,
        busy: updating,
        busyLabel: t("shell.appSource.updating"),
        actions: [
          {
            label: t("shell.appSource.update"),
            primary: true,
            keep: true,
            disabled: updating || state.busy || pending !== null || merging,
            run: act(UPDATE_ALL_KEY, () => api.applyAll()),
          },
        ],
      });
    }
  }

  useNotificationSource("app-source", items);
  return null;
});
