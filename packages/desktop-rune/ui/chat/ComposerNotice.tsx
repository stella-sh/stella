import { memo, useEffect, useState, type ReactNode } from "react";
import { useT } from "@/shared/i18n";
import {
  dismissComposerNotice,
  registerComposerNoticeSurface,
  useComposerNotice,
  type ComposerNotice as ComposerNoticeRecord,
  type ComposerNoticeAction,
  type ComposerNoticeKind,
} from "@/features/chat/composer-notice-store";
import { ClaudeSignInNotice } from "@/global/claude/ClaudeSignInNotice";
import { useConnectPlanHeadsUp } from "@/features/chat/connect-plan/use-connect-plan-heads-up";
import { useConnectPlan } from "@/features/chat/connect-plan/use-connect-plan";
import { useConnectPlanPill } from "@/features/chat/connect-plan/use-connect-plan-pill";
import { useLighterModelNotice } from "@/features/chat/connect-plan/use-lighter-model-notice";
import { useSignedOutWebsite } from "@/features/chat/signed-out-website";
import { openSignInDialog } from "@/features/chat/held-send";
import { openExternalUrl } from "@/platform/desktop/open-external";
import { platformCapabilities } from "@/platform/capabilities";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useClaudeLoginHeadsUp } from "@/features/claude/use-claude-login-heads-up";
import { AntigravitySignInPrompt } from "@/global/antigravity/AntigravitySignInPrompt";
import { ClaudeLoginPrompt } from "@/global/claude/ClaudeLoginPrompt";
import { ClaudeCliInstallStatus } from "@/global/claude/ClaudeCliInstallStatus";
import { EngineConnectPrompt } from "@/global/cloud/EngineConnectPrompt";
import { BrandIcon, Button, Icon, IconButton, Icons, Notice, type IconData, type NoticeAction } from "../kit";
import { APP_TRACKING, derive, fontSize, look, mixOklch, radius, useTokens } from "../theme";

const KIND_ICON: Record<ComposerNoticeKind, IconData> = {
  "sign-in": Icons.stella.LogIn,
  upgrade: Icons.stella.Sparkles,
  limit: Icons.stella.Clock,
  provider: Icons.stella.KeyRound,
  setup: Icons.stella.Download,
};

const NARROW_W = 600;

function useNoticeLook() {
  const t = useTokens();
  return derive(t, "composer-notice", (k) => ({
    planFill: mixOklch(k.c.foreground, 3, "transparent"),
    planHover: mixOklch(k.c.foreground, 8, "transparent"),
  }));
}

const TITLE = look(fontSize.base, 600, { lh: 1.45 });
const SUB = look(fontSize.sm, 400, { lh: 1.35 });
const FINE = look(fontSize.sm, 400, { lh: 1.4 });

/** Where a composer notice sits: centred over the composer at up to 800 wide, or the full width when compact. */
function NoticeRow({ compact, children }: { compact: boolean; children: ReactNode }) {
  const [narrow, setNarrow] = useState(false);
  if (compact) return <col w="full" mb={8}>{children}</col>;
  return (
    <row w="full" justify="center" px={narrow ? 8 : 48} mb={10} onSize={(r) => setNarrow(r.w < NARROW_W)}>
      <col w="full" maxW={800} enter={{ opacity: 0, y: 6, dur: 0.2, bounce: 0 }}>
        {children}
      </col>
    </row>
  );
}

/** The connect-plan chooser's panel: a quiet surface (it holds several rows of choices), the kit × at its corner. */
function ChooserFrame({ compact, label, dismiss, children }: { compact: boolean; label?: string; dismiss: { label: string; onPress: () => void }; children: ReactNode }) {
  const t = useTokens();
  const py = compact ? 10 : 12;
  return (
    <NoticeRow compact={compact}>
      <col role="group" label={label} w="full" gap={10} align="stretch" pt={py + 1} pb={py + 1} pl={(compact ? 10 : 14) + 1} pr={(compact ? 10 : 14) + 1} border={t.c.border} radius={compact ? radius.xl : radius["2xl"]} fill={t.c.surfaceRaised} shadows={t.shadow.subtle}>
        {children}
        <box absolute={{ top: compact ? 7 : 9, right: compact ? 7 : 9 }}>
          <IconButton icon={Icons.stella.X} label={dismiss.label} size="sm" onPress={dismiss.onPress} />
        </box>
      </col>
    </NoticeRow>
  );
}

function NoticeText({ title, description }: { title: string; description?: string }) {
  const t = useTokens();
  return (
    <col grow={1} shrink minW={0}>
      <text {...TITLE} tracking={APP_TRACKING} color={t.c.textStrong}>
        {title}
      </text>
      {description ? (
        <text {...SUB} tracking={APP_TRACKING} color={t.c.textWeak} maxLines={3} truncate mt={2} minW={0}>
          {description}
        </text>
      ) : null}
    </col>
  );
}

export const ComposerNotice = memo(function ComposerNotice({ compact = false, conversationId, spacious = false, quietHidden = false }: { compact?: boolean; conversationId?: string | null; spacious?: boolean; quietHidden?: boolean }) {
  const t = useT();
  const notice = useComposerNotice(conversationId);

  useEffect(() => registerComposerNoticeSurface(), []);
  useConnectPlanHeadsUp(conversationId ?? null);
  useClaudeLoginHeadsUp();

  if (!notice) {
    return compact ? null : <ComposerQuietLine conversationId={conversationId ?? null} spacious={spacious} hidden={quietHidden} />;
  }
  if (notice.connectPlan) return <ConnectPlanNotice key={notice.id} notice={notice} compact={compact} onDismiss={() => dismissComposerNotice(notice.id)} />;
  if (notice.claudeSignIn) return <ClaudeSignInNotice key={notice.id} notice={notice} compact={compact} onDismiss={() => dismissComposerNotice(notice.id)} />;

  const run = (action: ComposerNoticeAction) => {
    dismissComposerNotice(notice.id);
    action.onClick();
  };
  const actions: NoticeAction[] = [];
  if (notice.secondaryAction) actions.push({ id: "composer-notice-secondary", label: notice.secondaryAction.label, variant: "secondary", onPress: () => run(notice.secondaryAction!) });
  if (notice.action) actions.push({ id: "composer-notice-primary", label: notice.action.label, variant: "primary", onPress: () => run(notice.action!) });

  return (
    <NoticeRow compact={compact}>
      <Notice
        id="composer-notice"
        icon={KIND_ICON[notice.kind]}
        actions={actions}
        dismissLabel={t("common.close")}
        onDismiss={() => {
          dismissComposerNotice(notice.id);
          notice.onClose?.();
        }}
      >
        <NoticeText title={notice.title} description={notice.description} />
      </Notice>
    </NoticeRow>
  );
});

export function ConnectPlanNotice({ notice, compact, onDismiss }: { notice: ComposerNoticeRecord; compact: boolean; onDismiss: () => void }) {
  const tokens = useTokens();
  const l = useNoticeLook();
  const plan = useConnectPlan({ notice, onDismiss });
  const { t } = plan;
  const fine = { ...FINE, color: tokens.c.textWeak } as const;
  const size = compact ? "md" : "lg";
  const connectButtons = (
    <row w="full" gap={8} role="group" label={t("chat.connectPlan.chooseTitle")}>
      {plan.options.map((option) => (
        <box key={option.id} grow={1} basis={0} minW={0}>
          <Button
            id={`connect-plan-${option.id}`}
            w="full"
            size={size}
            leading={<BrandIcon brand={option.brand} size={16} />}
            label={option.pending ? `${option.label}, ${t("common.loading")}` : option.label}
            busy={option.pending}
            disabled={option.disabled}
            onPress={() => plan.run(option.id)}
          >
            {option.label}
          </Button>
        </box>
      ))}
      {plan.stella && !plan.plus ? (
        <box grow={1} basis={0} minW={0}>
          <Button id="connect-plan-stella" w="full" size={size} variant="primary" leading={<BrandIcon brand="stella" size={16} />} onPress={plan.stella.open}>
            {plan.stella.label}
          </Button>
        </box>
      ) : null}
    </row>
  );

  return (
    <ChooserFrame compact={compact} label={plan.title} dismiss={{ label: t("common.close"), onPress: plan.close }}>
      <row w="full" align="center" gap={10} minW={0} pr={28}>
        <Icon icon={plan.reason === "no-engine" || plan.reason === "stronger-model" ? Icons.stella.Plug : Icons.stella.Sparkles} size={16} color={tokens.c.textMuted} />
        <NoticeText title={plan.title} description={plan.description} />
      </row>

      {plan.leadWithPaidPlans ? (
        <row w="full" gap={8} role="group" label={t("billing.v3.plan.heading")}>
          {plan.paidPlans.map((tier) => (
            <col
              key={tier.id}
              role="button"
              focusable={!tier.disabled}
              disabled={tier.disabled}
              label={`${tier.label}, ${tier.price}, ${tier.tagline}`}
              grow={1}
              basis={0}
              minW={0}
              py={compact ? 8 : 10}
              px={compact ? 10 : 12}
              gap={3}
              align="stretch"
              radius={radius.lg}
              border={tokens.c.border}
              fill={l.planFill}
              hoverFill={tier.disabled ? undefined : l.planHover}
              focusFill={l.planHover}
              opacity={tier.disabled ? 0.45 : 1}
              cursor={tier.disabled || tier.pending ? undefined : "pointer"}
              onPress={tier.disabled || tier.pending ? undefined : tier.start}
            >
              <row w="full" align="center" justify="between" gap={6}>
                <row align="center" gap={5} minW={0}>
                  {tier.pending ? (
                    <Icon icon={Icons.stella.LoaderCircle} size={14} color={tokens.c.textMuted} spin={0.8} />
                  ) : tier.recommended ? (
                    <box w={6} h={6} radius={radius.full} fill={tokens.c.primary} shrink={false} />
                  ) : null}
                  <text {...look(compact ? fontSize.sm : fontSize.base, 600)} color={tokens.c.textStrong} maxLines={1} truncate>
                    {tier.label}
                  </text>
                </row>
                <text {...look(fontSize.sm, 600)} color={tokens.c.textWeak} nowrap>
                  {tier.price}
                </text>
              </row>
              <text {...look(fontSize.sm, 500)} color={tokens.c.textBase} maxLines={1} truncate>
                {tier.tagline}
              </text>
            </col>
          ))}
        </row>
      ) : (
        connectButtons
      )}

      {plan.flow === "claude-install" ? (
        <col w="full">
          <ClaudeCliInstallStatus state={plan.claudeInstall.state} onRetry={plan.installClaude} />
        </col>
      ) : plan.flow === "claude-login" ? (
        <col w="full">
          <ClaudeLoginPrompt login={plan.claudeLogin} />
        </col>
      ) : plan.flow === "chatgpt-connect" ? (
        <col w="full">
          <EngineConnectPrompt connect={plan.connect} />
        </col>
      ) : plan.flow === "gemini" ? (
        <col w="full">
          <AntigravitySignInPrompt antigravity={plan.antigravity} onStart={plan.retryGemini} />
        </col>
      ) : plan.flow === "waiting" ? (
        <row gap={6} align="center">
          <text {...fine}>{plan.waiting}</text>
          <Button id="connect-plan-cancel" variant="ghost" size="sm" onPress={plan.cancel}>
            {t("common.cancel")}
          </Button>
        </row>
      ) : null}

      {plan.error ? (
        <text {...fine} role="alert" color={tokens.c.danger}>
          {plan.error}
        </text>
      ) : plan.fine ? (
        <text {...fine}>{plan.fine}</text>
      ) : null}

      {plan.leadWithPaidPlans ? (
        <row w="full" align="center" justify="between" wrap gap={8} minW={0}>
          <row align="center" wrap gap={6} minW={0}>
            {plan.connectLead ? <text {...fine} color={tokens.c.textWeaker}>{plan.connectLead}</text> : null}
            {plan.options.map((option) => (
              <Button
                key={option.id}
                id={`connect-plan-small-${option.id}`}
                size="sm"
                leading={<BrandIcon brand={option.brand} size={14} />}
                label={option.pending ? `${option.label}, ${t("common.loading")}` : option.label}
                busy={option.pending}
                disabled={option.disabled}
                onPress={() => plan.run(option.id)}
              >
                {option.label}
              </Button>
            ))}
          </row>
          {plan.other ? (
            <Button id="connect-plan-other" variant="ghost" size="sm" onPress={plan.other.open}>
              {plan.other.label}
            </Button>
          ) : null}
        </row>
      ) : plan.plus || plan.other ? (
        <row w="full" align="center" justify="between" wrap gap={6} minW={0}>
          {plan.plus ? (
            <row align="center" gap={8} minW={0}>
              <text {...fine}>{plan.plus.lead}</text>
              <Button id="connect-plan-plus" variant="primary" size="sm" busy={plan.plus.busy} onPress={plan.plus.start}>
                {plan.plus.label}
              </Button>
            </row>
          ) : null}
          {plan.other ? (
            <Button id="connect-plan-other" variant="ghost" size="sm" onPress={plan.other.open}>
              {plan.other.label}
            </Button>
          ) : null}
        </row>
      ) : null}
    </ChooserFrame>
  );
}

function ComposerQuietLine({ conversationId, spacious, hidden }: { conversationId: string | null; spacious: boolean; hidden: boolean }) {
  const tokens = useTokens();
  const lighterText = useLighterModelNotice();
  const signedOutWebsite = useSignedOutWebsite();
  const authLoadingOnWeb = useAuthState().isLoading && platformCapabilities.website;
  const [narrow, setNarrow] = useState(false);
  const mb = spacious ? 12 : 8;
  // Every message on the web needs an account first: no Starter AI line there, only the way in.
  if (signedOutWebsite) return <SignedOutWebsiteLine spacious={spacious} hidden={hidden} />;
  // Nor while the web is still reading the session: no account yet would read as Starter AI.
  if (authLoadingOnWeb) return null;
  if (lighterText) {
    return (
      <row w="full" justify="center" px={narrow ? 8 : 48} mb={mb} opacity={hidden ? 0 : 1} inert={hidden} motion={{ dur: 0.14 }} onSize={(r) => setNarrow(r.w < NARROW_W)}>
        <text role="status" maxW={800} {...FINE} tracking={APP_TRACKING} color={tokens.c.textWeak} align="center">
          {lighterText}
        </text>
      </row>
    );
  }
  return <ConnectPlanPill conversationId={conversationId} spacious={spacious} hidden={hidden} />;
}

const desktopDownloadUrl = () => new URL("/download", (import.meta.env.VITE_STELLA_WEB_URL as string | undefined)?.trim() || "https://stella.sh").toString();

/** A phone or tablet browser, where the desktop app is no way in. */
const onPhone = (): boolean => {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent.toLowerCase();
  return /iphone|ipad|ipod|android/.test(ua) || (ua.includes("mac") && navigator.maxTouchPoints > 0);
};

/** The web chat signed out: signing in is free and starts the chat; the desktop app needs no account. */
function SignedOutWebsiteLine({ spacious, hidden }: { spacious: boolean; hidden: boolean }) {
  const t = useT();
  const [desktopApp] = useState(() => !onPhone());
  const actions: NoticeAction[] = [{ id: "signed-out-web-sign-in", label: t("chat.heldSend.signIn"), onPress: openSignInDialog }];
  if (desktopApp) actions.push({ id: "signed-out-web-desktop-app", label: t("chat.signedOutWeb.desktopApp"), variant: "ghost", onPress: () => openExternalUrl(desktopDownloadUrl()) });
  return (
    <QuietRow spacious={spacious} hidden={hidden}>
      <Notice id="signed-out-web-note" size="sm" actions={actions}>
        {t("chat.signedOutWeb.lead")}
      </Notice>
    </QuietRow>
  );
}

/** The quiet line's place over the composer, hidden while the composer has other things to say. */
function QuietRow({ spacious, hidden, children }: { spacious: boolean; hidden: boolean; children: ReactNode }) {
  const [narrow, setNarrow] = useState(false);
  return (
    <row w="full" justify="center" px={narrow ? 8 : 48} mb={spacious ? 12 : 8} opacity={hidden ? 0 : 1} inert={hidden} motion={{ dur: 0.14 }} onSize={(r) => setNarrow(r.w < NARROW_W)}>
      <row w="fit" maxW={800} minW={0} enter={{ opacity: 0, y: 6, dur: 0.2, bounce: 0 }}>
        {children}
      </row>
    </row>
  );
}

/** The connect-your-plan nudge: one quiet line over the composer while the chat runs on Stella's own AI. */
function ConnectPlanPill({ conversationId, spacious, hidden }: { conversationId: string | null; spacious: boolean; hidden: boolean }) {
  const pill = useConnectPlanPill(conversationId);
  if (!pill) return null;
  return (
    <QuietRow spacious={spacious} hidden={hidden}>
      <Notice id="connect-plan-note" size="sm" actions={[{ id: "connect-plan-note-open", label: pill.action, onPress: pill.open }]} dismissLabel={pill.dismissLabel} onDismiss={pill.dismiss}>
        {pill.lead}
      </Notice>
    </QuietRow>
  );
}
