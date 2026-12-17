import { memo, useEffect, useState } from "react";
import type {
  AppSourceActionResult,
  AppSourceDraftOffer,
  AppSourceFailure,
  AppSourceReleaseRefusal,
  AppSourceWaiting,
  AppSourceWaitsFor,
} from "@stella/contracts/desktop/app-source";
import { showToast } from "@/kit";
import { useLocale, useT, useTPlural } from "@/shared/i18n";
import {
  agentChange,
  appSourceApi,
  offersUpdate,
  runAppSourceAction,
  useAppSourceState,
  usePendingAppSourceAction,
} from "./app-source-store";
import { UpdateCard } from "@/chat/app-source/UpdateCard";

export const useNow = () => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
};

export const ago = (locale: string, date: number, now: number) => {
  const minutes = Math.round((date - now) / 60_000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (Math.abs(minutes) < 60) return format.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return format.format(hours, "hour");
  return format.format(Math.round(hours / 24), "day");
};

const REMOTE_MERGE_SUBJECT = "Merge the changes from another computer";
const UPSTREAM_MERGE_SUBJECT = "Merge the published Stella update";

const reverted = (subject: string): { inner: string; depth: number } => {
  const inner = /^Revert "(.*)"$/.exec(subject)?.[1];
  if (inner === undefined) return { inner: subject, depth: 0 };
  const deeper = reverted(inner);
  return { inner: deeper.inner, depth: deeper.depth + 1 };
};

export const describeChange = (t: ReturnType<typeof useT>, subject: string): string => {
  const { inner, depth } = reverted(subject);
  const change = inner.startsWith(REMOTE_MERGE_SUBJECT)
    ? t("shell.appSource.updates.fromOtherComputers")
    : inner.startsWith(UPSTREAM_MERGE_SUBJECT)
      ? t("shell.appSource.updates.newVersion")
      : inner;
  return depth % 2 === 1 ? t("shell.appSource.updates.removed", { change }) : change;
};

/** What the Updates tab and Notifications say about an upstream version that wasn't installed, by why. */
export const RELEASE_REFUSED_KEYS = {
  unsigned: "shell.appSource.updates.releaseRefused",
  older: "shell.appSource.updates.releaseRefusedOlder",
  unchecked: "shell.appSource.updates.releaseRefusedUnchecked",
} as const satisfies Record<AppSourceReleaseRefusal, string>;

const FAILURE_KEYS = {
  nothing: "shell.appSource.failure.nothing",
  unavailable: "shell.appSource.failure.unavailable",
  "not-ready": "shell.appSource.failure.notReady",
  "in-progress": "shell.appSource.failure.inProgress",
  gone: "shell.appSource.failure.gone",
  unsigned: "shell.appSource.failure.unsigned",
  older: "shell.appSource.failure.older",
  unchecked: "shell.appSource.failure.unchecked",
  "data-newer": "shell.appSource.failure.dataNewer",
  "would-not-start": "shell.appSource.failure.wouldNotStart",
  "taken-back": "shell.appSource.failure.takenBack",
  "take-back-incomplete": "shell.appSource.failure.takeBackIncomplete",
  unexpected: "shell.appSource.failure.unexpected",
} as const satisfies Record<AppSourceFailure, string>;

const failureSentence = (
  t: ReturnType<typeof useT>,
  result: Extract<AppSourceActionResult, { ok: false }>,
) => (result.reason ? t(FAILURE_KEYS[result.reason]) : result.error);

export const useAppSourceAction = () => {
  const t = useT();
  const pending = usePendingAppSourceAction();
  const run = async (
    key: string,
    action: () => Promise<AppSourceActionResult>,
  ) => {
    const result = await runAppSourceAction(key, action);
    if (result.ok) return;
    showToast({
      title: t("shell.appSource.failed"),
      description: failureSentence(t, result),
      ...(result.detail
        ? { detail: { label: t("shell.appSource.failure.details"), text: result.detail } }
        : {}),
      variant: "error",
    });
  };
  return { pending, run };
};

/** Why an update being put in hasn't gone in yet, or null while nothing holds it. */
export const useWaitsForText = (offered?: AppSourceWaitsFor) => {
  const t = useT();
  const waitsFor = useAppSourceState()?.heldFor ?? offered;
  if (waitsFor === "recording") return t("shell.appSource.afterRecording");
  if (waitsFor === "reply") return t("shell.appSource.afterReply");
  if (waitsFor === "idle") return t("shell.appSource.whenIdle");
  return waitsFor === "busy" ? t("shell.appSource.whenFree") : null;
};

const DraftUpdateCard = ({
  draft,
  busy,
  disabled,
  placement,
  mt,
  onUpdate,
}: {
  draft: AppSourceDraftOffer;
  busy: boolean;
  disabled: boolean;
  placement?: "message" | "composer";
  mt?: number;
  onUpdate: () => void;
}) => {
  const t = useT();
  const tPlural = useTPlural();
  const waiting = useWaitsForText(draft.waitsFor);
  const shape = draft.restart
    ? t("shell.appSource.restarts")
    : tPlural("shell.appSource.files", draft.files);
  return (
    <UpdateCard
      tone={draft.problem ? "attention" : "update"}
      title={describeChange(t, draft.summary)}
      detail={
        draft.problem ??
        (draft.waitsFor === "idle" ? t("shell.appSource.whenIdle") : draft.stale ? t("shell.appSource.outdated") : `${t("shell.appSource.title")} · ${shape}`)
      }
      waiting={waiting}
      busy={busy}
      disabled={disabled}
      placement={placement}
      mt={mt}
      action={{
        label: t("shell.appSource.update"),
        primary: true,
        onClick: onUpdate,
      }}
    />
  );
};

export const AgentUpdateCard = memo(function AgentUpdateCard({
  agentId,
  mt,
}: {
  agentId: string;
  mt?: number;
}) {
  const t = useT();
  const locale = useLocale();
  const now = useNow();
  const state = useAppSourceState();
  const { pending: running, run } = useAppSourceAction();
  const api = appSourceApi();
  const change = state ? agentChange(state, agentId) : null;
  const waiting = useWaitsForText(change && change.kind !== "applied" ? change.offer.waitsFor : undefined);
  if (!state || !api || !change) return null;
  const pending = running === agentId;
  const blocked =
    state.merging !== undefined || ((state.busy || running !== null) && !pending);

  if (change.kind === "merge") {
    const { offer } = change;
    const offered = pending || offersUpdate(state, offer);
    return (
      <UpdateCard
        tone="update"
        mt={mt}
        title={t("shell.appSource.updates.newVersion")}
        detail={t("shell.appSource.updating")}
        waiting={waiting}
        busy={pending || offer.adding}
        disabled={blocked && !offer.adding}
        action={
          offered
            ? { label: t("shell.appSource.update"), primary: true, onClick: () => void run(agentId, () => addOffer(offer)) }
            : null
        }
      />
    );
  }

  if (change.kind === "draft") {
    const { offer } = change;
    if (!pending && !offer.adding && !offersUpdate(state, offer)) return null;
    return (
      <DraftUpdateCard
        draft={offer}
        busy={pending || offer.adding}
        disabled={blocked && !offer.adding}
        mt={mt}
        onUpdate={() => void run(agentId, () => api.apply(offer.name))}
      />
    );
  }

  const { commit } = change;
  const subject =
    commit.kind === "version"
      ? t("shell.appSource.updates.newVersion")
      : commit.kind === "other-computer"
        ? t("shell.appSource.updates.fromOtherComputers")
        : describeChange(t, commit.subject);
  const recent = now - commit.date < 60_000;
  const when = ago(locale, commit.date, now);
  return (
    <UpdateCard
      tone={commit.undone ? "update" : "done"}
      mt={mt}
      title={subject}
      detail={
        commit.undone
          ? recent
            ? t("shell.appSource.undoneJustNow")
            : t("shell.appSource.undoneAgo", { ago: when })
          : recent
            ? t("shell.appSource.updatedJustNow")
            : t("shell.appSource.updatedAgo", { ago: when })
      }
      waiting={waiting}
      busy={pending}
      disabled={blocked}
      action={
        !state.developerCheckout
          ? {
              label: commit.undone ? t("shell.appSource.update") : t("shell.appSource.undo"),
              primary: commit.undone,
              onClick: () => void run(agentId, () => api.undo(commit.sha)),
            }
          : null
      }
    />
  );
});

export const deviceLabel = (device: string) =>
  device.replace(/\.(local|localdomain|lan|home)$/i, "").replace(/[-_]+/g, " ").trim();

export const addOffer = (offer: AppSourceWaiting) => {
  const api = appSourceApi();
  if (!api) return Promise.resolve<AppSourceActionResult>({ ok: false, error: "" });
  if (offer.kind === "version") {
    return offer.draft ? api.apply(offer.draft) : api.applyUpstream();
  }
  return api.apply(offer.name);
};
