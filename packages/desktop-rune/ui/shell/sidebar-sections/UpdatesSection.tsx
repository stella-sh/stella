import type { ReactNode } from "react";
import type { AppSourceCommit, AppSourceWaiting } from "@stella/contracts/desktop/app-source";
import { useLocale, useT } from "@/shared/i18n";
import { appSourceApi, offersUpdate, useAppSourceState, useAutoUpdate } from "@/features/app-source/app-source-store";
import { whatsNewDialog } from "@/features/whats-new/whats-new-store";
import { addOffer, ago, describeChange, RELEASE_REFUSED_KEYS, useWaitsForText, useAppSourceAction, useNow } from "@/features/app-source/AppSourceCards";
import { Button, EmptyState, Icon, Icons, Switch } from "../../kit";
import { useDismissLayer } from "../../kit/dismiss-layer";
import { useTopInset } from "../top-inset";
import { fontSize, look, mixOklch, useTokens, radius } from "../../theme";

const SMALL = look(fontSize.sm, 400);
const XS = look(fontSize.xs, 400);

function Status({ children }: { children: string }) {
  const t = useTokens();
  return (
    <text {...SMALL} color={t.c.textWeak} nowrap>
      {children}
    </text>
  );
}

function Item({ id, title, titleTooltip, detail, detailTooltip, bordered = false, quietTitle = false, actions }: { id: string; title: string; titleTooltip?: string; detail?: string; detailTooltip?: string; bordered?: boolean; quietTitle?: boolean; actions?: ReactNode }) {
  const t = useTokens();
  return (
    <row id={id} role="listitem" align="center" gap={12} minH={44} pt={8} pb={8} pl={10} pr={6} mb={bordered ? 6 : 0} radius={radius.xl} border={bordered ? t.c.border : undefined} hover={mixOklch(t.c.foreground, 4, "transparent")} motion={{ dur: 0.12 }}>
      <col grow={1} minW={0}>
        <text {...look(fontSize.sm, quietTitle ? 400 : 500)} color={quietTitle ? t.c.textBase : t.c.textStrong} nowrap truncate title={titleTooltip}>
          {title}
        </text>
        {detail ? (
          <text {...XS} pt={1} color={t.c.textWeak} nowrap truncate title={detailTooltip}>
            {detail}
          </text>
        ) : null}
      </col>
      {actions ? (
        <row shrink={false} align="center" gap={6}>
          {actions}
        </row>
      ) : null}
    </row>
  );
}

function WaitingItem({ offer, offered, pending, blocked, bordered, quiet, onAdd, onSkip }: { offer: AppSourceWaiting; offered: boolean; pending: boolean; blocked: boolean; bordered: boolean; quiet: boolean; onAdd: () => void; onSkip?: () => void }) {
  const t = useT();
  const title = offer.kind === "version" ? t("shell.appSource.updates.newVersion") : t("shell.appSource.updates.readyChange");
  const adding = offer.adding || pending;
  const waits = useWaitsForText(offer.waitsFor);
  const detail = offer.kind === "draft" && offer.taskRunning && !adding
    ? t("app.chat.activityPill.statusRunning")
    : (adding || offer.waitsFor === "idle" ? waits : null) ?? (offer.kind === "version" ? t("shell.appSource.updates.newVersionDetail") : describeChange(t, offer.summary));
  const addLabel = offer.kind === "version" ? t("shell.appSource.update") : t("shell.appSource.updates.add");
  return (
    <Item
      id={`updates-item-${offer.key}`}
      title={title}
      detail={detail || undefined}
      detailTooltip={detail || undefined}
      bordered={bordered}
      quietTitle={quiet}
      actions={
        adding ? (
          <Status>{t("shell.appSource.updates.adding")}</Status>
        ) : (
          <>
            {onSkip ? <Button id={`updates-skip-${offer.key}`} size="sm" disabled={blocked} onPress={onSkip}>{t("shell.appSource.updates.skip")}</Button> : null}
            {offered ? <Button id={`updates-add-${offer.key}`} size="sm" variant={onSkip ? "primary" : "secondary"} disabled={blocked} onPress={onAdd}>{addLabel}</Button> : null}
          </>
        )
      }
    />
  );
}

function HistoryItem({ commit, now, pending, blocked, onUndo }: { commit: AppSourceCommit; now: number; pending: boolean; blocked: boolean; onUndo: (() => void) | null }) {
  const t = useT();
  const locale = useLocale();
  const title = commit.kind === "version" ? t("shell.appSource.updates.newVersion") : commit.kind === "other-computer" ? t("shell.appSource.updates.fromOtherComputers") : describeChange(t, commit.subject);
  const when = now - commit.date < 60_000 ? t("shell.appSource.updates.justNow") : ago(locale, commit.date, now);
  return (
    <Item
      id={`updates-history-${commit.sha}`}
      title={title}
      titleTooltip={title}
      detail={when}
      actions={commit.kind === "version" || !onUndo ? undefined : pending ? <Status>{t("shell.appSource.updates.undoing")}</Status> : <Button id={`updates-undo-${commit.sha}`} size="sm" disabled={blocked} onPress={onUndo}>{t("shell.appSource.undo")}</Button>}
    />
  );
}

export function UpdatesHeading({ children, first = false }: { children: string; first?: boolean }) {
  const t = useTokens();
  return (
    <text role="heading" {...look(fontSize.xs, 500, { em: 0.02 })} mt={first ? 0 : 10} mb={4} mx={4} color={t.c.textWeak}>
      {children}
    </text>
  );
}

function AutoUpdateRow() {
  const t = useT();
  const tk = useTokens();
  const auto = useAutoUpdate();
  return (
    <row id="updates-auto-update" align="center" gap={12} minH={44} mb={6} py={8} px={10}>
      <col grow={1} minW={0}>
        <text {...look(fontSize.sm, 500)} color={tk.c.textStrong} nowrap truncate>
          {t("shell.appSource.autoUpdate.label")}
        </text>
        <text {...XS} pt={1} color={tk.c.textWeak}>
          {t("shell.appSource.autoUpdate.detail")}
        </text>
      </col>
      <Switch id="updates-auto-update-switch" checked={auto.on} onCheckedChange={auto.set} label={t("shell.appSource.autoUpdate.label")} hideLabel />
    </row>
  );
}

function WhatsNewLink() {
  const t = useT();
  const dismiss = useDismissLayer();
  return (
    <box mt={6}>
      <Button
        id="updates-whats-new"
        variant="ghost"
        size="sm"
        onPress={() => {
          dismiss?.();
          whatsNewDialog.open();
        }}
      >
        {t("shell.whatsNew.title")}
      </Button>
    </box>
  );
}

function Note({ id, children }: { id: string; children: string }) {
  const t = useTokens();
  return (
    <text id={id} {...look(fontSize.sm, 400, { lh: 1.45 })} pt={4} px={10} pb={10} color={t.c.textWeak}>
      {children}
    </text>
  );
}

export function UpdatesSection({ compact = false }: { compact?: boolean } = {}) {
  const t = useT();
  const tk = useTokens();
  const now = useNow();
  const state = useAppSourceState();
  const api = appSourceApi();
  const { pending, run } = useAppSourceAction();
  const inset = useTopInset();
  if (!state || !api || (state.waiting.length === 0 && state.skipped.length === 0 && state.recent.length === 0)) {
    const empty = <EmptyState id="updates-empty" motif="updates" size={compact ? "compact" : "regular"} title={t("shell.appSource.updates.upToDateTitle")} body={t("shell.appSource.updates.upToDateBody")} />;
    if (!state || !api || state.developerCheckout) return empty;
    return (
      <col id="updates-section" grow={1} minH={0} gap={4} pt={14 + inset} px={14} pb={20}>
        <col grow={1} minH={0}>
          {empty}
        </col>
        {state.releaseRefused ? <Note id="updates-release-refused">{t(RELEASE_REFUSED_KEYS[state.releaseRefused.why])}</Note> : null}
        <AutoUpdateRow />
      </col>
    );
  }
  const blocked = state.busy || pending !== null || state.merging !== undefined;
  return (
    <col id="updates-section" grow={1} minH={0} scrollY gap={4} pt={8 + inset} px={10} pb={14}>
      {state.developerCheckout ? (
        <Note id="updates-developer-checkout">{t("shell.appSource.updates.developerCheckout")}</Note>
      ) : (
        <>
          <AutoUpdateRow />
          <UpdatesHeading>{t("shell.appSource.updates.waiting")}</UpdatesHeading>
          {state.waiting.length === 0 ? (
            <row align="center" gap={8} pad={10}>
              <Icon icon={Icons.stella.Check} size={14} strokeWidth={2} color={tk.c.textMuted} />
              <text {...SMALL} color={tk.c.textWeak}>
                {t("shell.appSource.updates.upToDate")}
              </text>
            </row>
          ) : (
            <col id="updates-waiting" role="list" gap={2}>
              {state.waiting.filter((offer) => offer.kind !== "draft" || !offer.includedIn).map((offer) => (
                <WaitingItem key={offer.key} offer={offer} offered={offersUpdate(state, offer)} pending={pending === offer.key} blocked={blocked} bordered quiet={false} onAdd={() => void run(offer.key, () => addOffer(offer))} onSkip={offer.kind === "draft" ? () => void run(`skip:${offer.key}`, () => api.skip(offer.key)) : undefined} />
              ))}
            </col>
          )}
        </>
      )}
      {state.skipped.length > 0 ? (
        <>
          <UpdatesHeading>{t("shell.appSource.updates.skipped")}</UpdatesHeading>
          <col id="updates-skipped" role="list" gap={2}>
            {state.skipped.map((offer) => (
              <WaitingItem key={offer.key} offer={offer} offered pending={pending === offer.key} blocked={blocked} bordered={false} quiet onAdd={() => void run(offer.key, () => addOffer(offer))} />
            ))}
          </col>
        </>
      ) : null}
      {state.releaseRefused ? <Note id="updates-release-refused">{t(RELEASE_REFUSED_KEYS[state.releaseRefused.why])}</Note> : null}
      {state.notShared ? <Note id="updates-not-shared">{state.notShared === "conflict" ? t("shell.appSource.updates.notSharedConflict") : t("shell.appSource.updates.notSharedBuild")}</Note> : null}
      {state.recent.length > 0 ? (
        <>
          <row align="start" justify="between" gap={8}>
            <UpdatesHeading>{t("shell.appSource.updates.history")}</UpdatesHeading>
            <WhatsNewLink />
          </row>
          <col id="updates-history" role="list" gap={2}>
            {state.recent.map((commit) => (
              <HistoryItem key={commit.sha} commit={commit} now={now} pending={pending === `undo:${commit.sha}`} blocked={blocked} onUndo={!state.developerCheckout ? () => void run(`undo:${commit.sha}`, () => api.undo(commit.sha)) : null} />
            ))}
          </col>
        </>
      ) : null}
    </col>
  );
}
