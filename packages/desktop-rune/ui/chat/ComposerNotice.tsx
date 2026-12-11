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
import { ClaudeSignInNotice } from "@/features/claude/ClaudeSignInNotice";
import { useConnectPlanHeadsUp } from "@/features/chat/connect-plan/use-connect-plan-heads-up";
import { useConnectPlan } from "@/features/chat/connect-plan/use-connect-plan";
import { useConnectPlanPill } from "@/features/chat/connect-plan/use-connect-plan-pill";
import { useLighterModelNotice } from "@/features/chat/connect-plan/use-lighter-model-notice";
import { useClaudeLoginHeadsUp } from "@/features/claude/use-claude-login-heads-up";
import { AntigravitySignInPrompt } from "@/features/antigravity/AntigravitySignInPrompt";
import { ClaudeLoginPrompt } from "@/features/claude/ClaudeLoginPrompt";
import { ClaudeCliInstallStatus } from "@/features/claude/ClaudeCliInstallStatus";
import { EngineConnectPrompt } from "@/features/cloud/EngineConnectPrompt";
import { APP_TRACKING, BrandIcon, Button } from "../kit/compat";
import { Icon, Icons, type IconData } from "../kit";
import { derive, mixOklch, radius, readableMuted, useTokens } from "../theme";
import { onPhone } from "../shell/phone";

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
    tile: mixOklch(k.c.foreground, 5, "transparent"),
    dismissHover: mixOklch(k.c.foreground, 8, "transparent"),
    planFill: mixOklch(k.c.foreground, 3, "transparent"),
    planHover: mixOklch(k.c.foreground, 8, "transparent"),
    primaryHover: mixOklch(k.c.primary, 88, k.c.foreground),
    primarySoft: mixOklch(k.c.primary, 10, "transparent"),
    primarySoftHover: mixOklch(k.c.primary, 16, "transparent"),
    pill: mixOklch(k.c.foreground, k.dark ? 9 : 10, "transparent"),
    pillFill: mixOklch(k.c.foreground, k.dark ? 2.5 : 1.5, "transparent"),
    pillHover: mixOklch(k.c.foreground, k.dark ? 18 : 20, "transparent"),
    pillHoverFill: mixOklch(k.c.foreground, k.dark ? 6.5 : 4.5, "transparent"),
  }));
}

/** `.composer-notice`: centred over the composer at min(50rem, 100% − 96px), or the full width when compact. */
function NoticeFrame({
  compact,
  column,
  alignStart,
  pad,
  dismiss,
  label,
  role = "status",
  children,
}: {
  compact: boolean;
  column?: boolean;
  alignStart?: boolean;
  pad?: { y: number; compactY: number };
  dismiss: { label: string; onPress: () => void; inset: number };
  label?: string;
  role?: "status" | "group";
  children: ReactNode;
}) {
  const t = useTokens();
  const l = useNoticeLook();
  const [narrow, setNarrow] = useState(false);
  const py = compact ? (pad?.compactY ?? 9) : (pad?.y ?? 12);
  const frame = (
    <box
      role={role}
      label={label}
      w="full"
      maxW={compact ? undefined : 800}
      pt={py + 1}
      pb={py + 1}
      pl={(compact ? 10 : 14) + 1}
      pr={(compact ? 32 : 40) + 1}
      border={t.c.border}
      radius={compact ? radius.xl : radius["2xl"]}
      fill={t.c.surfaceInset}
      enter={{ opacity: 0, y: 6, dur: 0.2, bounce: 0 }}
    >
      {column ? (
        <col w="full" gap={10} align="stretch">
          {children}
        </col>
      ) : (
        <row w="full" align={alignStart ? "start" : "center"} gap={compact ? 9 : 12} rowGap={10} wrap={(compact || narrow) && !alignStart}>
          {children}
        </row>
      )}
      <box absolute={{ top: dismiss.inset + 1, right: dismiss.inset + 1 }} w={24} h={24} center radius={radius.full} hoverFill={l.dismissHover} hoverGroup role="button" focusable cursor="pointer" label={dismiss.label} onPress={dismiss.onPress}>
        <icon svg={Icons.stella.X.body} name={Icons.stella.X.name} view={Icons.stella.X.view} size={14} color={t.c.textWeak} hoverColor={t.c.textStrong} />
      </box>
    </box>
  );
  if (compact) return <col w="full" mb={8}>{frame}</col>;
  return (
    <row w="full" justify="center" px={narrow ? 8 : 48} mb={10} onSize={(r) => setNarrow(r.w < NARROW_W)}>
      {frame}
    </row>
  );
}

function NoticeTile({ icon, compact, color, plain }: { icon: IconData; compact: boolean; color?: string; plain?: boolean }) {
  const t = useTokens();
  const l = useNoticeLook();
  const size = compact ? 28 : 34;
  return (
    <box w={size} h={size} radius={compact ? 8 : 10} border={t.c.border} fill={plain ? undefined : l.tile} center shrink={false}>
      <Icon icon={icon} size={compact ? 14 : 16} color={color ?? t.c.textWeak} />
    </box>
  );
}

function NoticeTitle({ children, compact, lineHeight }: { children: ReactNode; compact: boolean; lineHeight?: number }) {
  const t = useTokens();
  const size = compact ? 12.5 : 13;
  return (
    <text size={size} weight={600} lineHeight={lineHeight ?? Math.round(size * 1.45)} tracking={APP_TRACKING} color={t.c.textStrong}>
      {children}
    </text>
  );
}

function NoticeSub({ children, compact, mt = 2, grow }: { children: ReactNode; compact: boolean; mt?: number; grow?: boolean }) {
  const t = useTokens();
  const size = compact ? 11.5 : 12.5;
  return (
    <text size={size} lineHeight={Math.round(size * 1.35 * 100) / 100} tracking={APP_TRACKING} color={t.c.textWeak} maxLines={3} truncate mt={mt} grow={grow ? 1 : undefined} minW={0}>
      {children}
    </text>
  );
}

function NoticeActions({ compact, children, wide }: { compact: boolean; children: ReactNode; wide?: boolean }) {
  return (
    <row align="center" gap={8} shrink={false} w={compact && wide ? "full" : undefined} justify={compact && wide ? "end" : undefined}>
      {children}
    </row>
  );
}

const PILL_STYLE = { h: 28 } as const;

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
  const actions =
    notice.action || notice.secondaryAction ? (
      <NoticeActions compact={compact} wide>
        {notice.secondaryAction ? (
          <Button variant="ghost" className="pill-btn composer-notice__secondary" {...PILL_STYLE} onClick={() => run(notice.secondaryAction!)}>
            {notice.secondaryAction.label}
          </Button>
        ) : null}
        {notice.action ? (
          <Button variant="primary" className="pill-btn pill-btn--primary composer-notice__primary" {...PILL_STYLE} onClick={() => run(notice.action!)}>
            {notice.action.label}
          </Button>
        ) : null}
      </NoticeActions>
    ) : null;

  return (
    <NoticeFrame
      compact={compact}
      label={notice.title}
      dismiss={{
        label: t("common.close"),
        onPress: () => {
          dismissComposerNotice(notice.id);
          notice.onClose?.();
        },
        inset: compact ? 6 : 8,
      }}
    >
      <NoticeTile icon={KIND_ICON[notice.kind]} compact={compact} />
      <col grow={1} basis={180} minW={0}>
        <NoticeTitle compact={compact}>
          {notice.title}
        </NoticeTitle>
        {notice.description ? (
          <NoticeSub compact={compact}>{notice.description}</NoticeSub>
        ) : null}
      </col>
      {actions}
    </NoticeFrame>
  );
});

export function ConnectPlanNotice({ notice, compact, onDismiss }: { notice: ComposerNoticeRecord; compact: boolean; onDismiss: () => void }) {
  const tokens = useTokens();
  const l = useNoticeLook();
  const plan = useConnectPlan({ notice, onDismiss });
  const { t } = plan;
  const fine = { size: 12, lineHeight: 17, color: tokens.c.textWeak } as const;
  const connectButtons = (
    <row w="full" gap={8} mr={-28} role="group" label={t("chat.connectPlan.chooseTitle")}>
      {plan.options.map((option) => (
        <row
          key={option.id}
          role="button"
          focusable={!option.disabled}
          disabled={option.disabled}
          label={option.pending ? `${option.label}, ${t("common.loading")}` : option.label}
          grow={1}
          basis={0}
          minW={0}
          h={compact ? 36 : 40}
          px={12}
          align="center"
          justify="center"
          gap={8}
          radius={radius.lg}
          border={tokens.c.border}
          fill={l.planFill}
          hoverFill={option.disabled ? undefined : l.planHover}
          focusFill={l.planHover}
          opacity={option.disabled ? 0.55 : 1}
          cursor={option.disabled || option.pending ? undefined : "pointer"}
          onPress={option.disabled || option.pending ? undefined : () => plan.run(option.id)}
        >
          {option.pending ? (
            <Icon icon={Icons.stella.LoaderCircle} size={16} strokeWidth={2} color={tokens.c.primary} spin={0.8} />
          ) : (
            <BrandIcon brand={option.brand} size={18} />
          )}
          <text size={compact ? 12.5 : 13} weight={600} color={tokens.c.textStrong} maxLines={1} truncate>
            {option.label}
          </text>
        </row>
      ))}
      {plan.stella && !plan.plus ? (
        <row
          role="button"
          focusable
          label={plan.stella.label}
          grow={1}
          basis={0}
          minW={0}
          h={compact ? 36 : 40}
          px={12}
          align="center"
          justify="center"
          gap={8}
          radius={radius.lg}
          border={tokens.c.primary}
          fill={tokens.c.primary}
          hoverFill={l.primaryHover}
          focusFill={l.primaryHover}
          cursor="pointer"
          onPress={plan.stella.open}
        >
          <BrandIcon brand="stella" size={18} />
          <text size={compact ? 12.5 : 13} weight={600} color={tokens.c.primaryForeground} maxLines={1} truncate>
            {plan.stella.label}
          </text>
        </row>
      ) : null}
    </row>
  );

  return (
    <NoticeFrame compact={compact} column label={plan.title} dismiss={{ label: t("common.close"), onPress: plan.close, inset: compact ? 6 : 8 }}>
      <row w="full" align="center" gap={compact ? 9 : 12} minW={0}>
        <NoticeTile icon={plan.reason === "no-engine" || plan.reason === "stronger-model" ? Icons.stella.Plug : Icons.stella.Sparkles} compact={compact} />
        <col grow={1} minW={0}>
          <NoticeTitle compact={compact}>{plan.title}</NoticeTitle>
          {plan.description ? <NoticeSub compact={compact}>{plan.description}</NoticeSub> : null}
        </col>
      </row>

      {plan.leadWithPaidPlans ? (
        <row w="full" gap={8} mr={-28} role="group" label={t("billing.v3.plan.heading")}>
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
              border={tier.recommended ? tokens.c.primary : tokens.c.border}
              fill={tier.recommended ? l.primarySoft : l.planFill}
              hoverFill={tier.disabled ? undefined : tier.recommended ? l.primarySoftHover : l.planHover}
              focusFill={tier.recommended ? l.primarySoftHover : l.planHover}
              opacity={tier.disabled ? 0.55 : 1}
              cursor={tier.disabled || tier.pending ? undefined : "pointer"}
              onPress={tier.disabled || tier.pending ? undefined : tier.start}
            >
              <row w="full" align="center" justify="between" gap={6}>
                <row align="center" gap={5} minW={0}>
                  {tier.pending ? (
                    <Icon icon={Icons.stella.LoaderCircle} size={13} strokeWidth={2} color={tokens.c.primary} spin={0.8} />
                  ) : tier.recommended ? (
                    <box w={6} h={6} radius={radius.full} fill={tokens.c.primary} shrink={false} />
                  ) : null}
                  <text size={compact ? 12.5 : 13.5} weight={600} color={tokens.c.textStrong} maxLines={1} truncate>
                    {tier.label}
                  </text>
                </row>
                <text size={compact ? 11.5 : 12} weight={600} color={tokens.c.textWeak} nowrap>
                  {tier.price}
                </text>
              </row>
              <text size={compact ? 11.5 : 12} weight={500} color={tokens.c.textBase} maxLines={1} truncate>
                {tier.tagline}
              </text>
            </col>
          ))}
        </row>
      ) : (
        connectButtons
      )}

      {plan.flow === "claude-install" ? (
        <col w="full" mr={-28}>
          <ClaudeCliInstallStatus state={plan.claudeInstall.state} onRetry={plan.installClaude} />
        </col>
      ) : plan.flow === "claude-login" ? (
        <col w="full" mr={-28}>
          <ClaudeLoginPrompt login={plan.claudeLogin} />
        </col>
      ) : plan.flow === "chatgpt-connect" ? (
        <col w="full" mr={-28}>
          <EngineConnectPrompt connect={plan.connect} />
        </col>
      ) : plan.flow === "gemini" ? (
        <col w="full" mr={-28}>
          <AntigravitySignInPrompt antigravity={plan.antigravity} onStart={plan.retryGemini} />
        </col>
      ) : plan.flow === "waiting" ? (
        <row gap={4} align="center">
          <text {...fine}>{plan.waiting}</text>
          <box role="button" focusable cursor="pointer" onPress={plan.cancel}>
            <text {...fine} color={tokens.c.primary}>
              {t("common.cancel")}
            </text>
          </box>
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
        <row w="full" mr={-28} align="center" justify="between" wrap gap={8} minW={0}>
          <row align="center" wrap gap={6} minW={0}>
            {plan.connectLead ? (
              <text size={12} color={tokens.c.textWeaker}>
                {plan.connectLead}
              </text>
            ) : null}
            {plan.options.map((option) => (
              <row
                key={option.id}
                role="button"
                focusable={!option.disabled}
                disabled={option.disabled}
                label={option.pending ? `${option.label}, ${t("common.loading")}` : option.label}
                h={26}
                px={9}
                align="center"
                gap={5}
                radius={radius.full}
                border={tokens.c.border}
                hoverFill={option.disabled ? undefined : l.planHover}
                focusFill={l.planHover}
                opacity={option.disabled ? 0.55 : 1}
                cursor={option.disabled || option.pending ? undefined : "pointer"}
                onPress={option.disabled || option.pending ? undefined : () => plan.run(option.id)}
              >
                {option.pending ? (
                  <Icon icon={Icons.stella.LoaderCircle} size={12} strokeWidth={2} color={tokens.c.primary} spin={0.8} />
                ) : (
                  <BrandIcon brand={option.brand} size={13} />
                )}
                <text size={12} weight={500} color={tokens.c.textBase} nowrap>
                  {option.label}
                </text>
              </row>
            ))}
          </row>
          {plan.other ? (
            <box role="button" focusable cursor="pointer" onPress={plan.other.open}>
              <text size={12} color={tokens.c.textWeaker} hoverColor={tokens.c.textStrong}>
                {plan.other.label}
              </text>
            </box>
          ) : null}
        </row>
      ) : plan.plus || plan.other ? (
        <row w="full" mr={-28} align="center" justify="between" wrap gap={6} minW={0}>
          {plan.plus ? (
            <row align="center" gap={8} minW={0}>
              <text size={12.5} color={tokens.c.textWeak}>
                {plan.plus.lead}
              </text>
              <Button variant="primary" className="pill-btn pill-btn--primary composer-notice__primary" {...PILL_STYLE} disabled={plan.plus.busy} onClick={plan.plus.start}>
                {plan.plus.label}
              </Button>
            </row>
          ) : null}
          {plan.other ? (
            <box role="button" focusable cursor="pointer" onPress={plan.other.open}>
              <text size={12} color={tokens.c.textWeak} hoverColor={tokens.c.textStrong}>
                {plan.other.label}
              </text>
            </box>
          ) : null}
        </row>
      ) : null}
    </NoticeFrame>
  );
}

function ComposerQuietLine({ conversationId, spacious, hidden }: { conversationId: string | null; spacious: boolean; hidden: boolean }) {
  const tokens = useTokens();
  const lighterText = useLighterModelNotice();
  const [narrow, setNarrow] = useState(false);
  const mb = spacious ? 12 : 8;
  if (lighterText) {
    return (
      <row w="full" justify="center" px={narrow ? 8 : 48} mb={mb} opacity={hidden ? 0 : 1} inert={hidden} motion={{ dur: 0.14 }} onSize={(r) => setNarrow(r.w < NARROW_W)}>
        <text role="status" maxW={800} size={12.5} lineHeight={17} tracking={APP_TRACKING} color={tokens.c.textWeak} align="center">
          {lighterText}
        </text>
      </row>
    );
  }
  return <ConnectPlanPill conversationId={conversationId} spacious={spacious} hidden={hidden} />;
}

/** `.connect-plan-pill`: one quiet line over the composer while the chat runs on Stella's own AI. */
function ConnectPlanPill({ conversationId, spacious, hidden }: { conversationId: string | null; spacious: boolean; hidden: boolean }) {
  const tokens = useTokens();
  const l = useNoticeLook();
  const pill = useConnectPlanPill(conversationId);
  const [narrow, setNarrow] = useState(false);
  if (!pill) return null;
  return (
    <row w="full" justify="center" px={narrow ? 8 : 48} mb={spacious ? 12 : 8} opacity={hidden ? 0 : 1} inert={hidden} motion={{ dur: 0.14 }} onSize={(r) => setNarrow(r.w < NARROW_W)}>
      <row id="connect-plan-note" role="note" w="full" maxW={800} minW={0} align="center" justify="center" wrap gap={6} enter={{ opacity: 0, y: 6, dur: 0.2, bounce: 0 }}>
        <text minW={0} size={12.5} lineHeight={17} tracking={APP_TRACKING} color={onPhone() ? readableMuted(tokens, tokens.c.textWeaker) : tokens.c.textWeaker} align="center">
          {pill.lead}
        </text>
        <row align="center" gap={6}>
          <row
            role="button"
            focusable
            hoverGroup
            cursor="pointer"
            label={pill.action}
            focusRing={{ width: 2, offset: 0, color: tokens.c.ring }}
            h={26}
            px={10}
            align="center"
            gap={5}
            radius={radius.full}
            border={l.pill}
            fill={l.pillFill}
            hoverBorder={l.pillHover}
            hoverFill={l.pillHoverFill}
            onPress={pill.open}
          >
            <Icon icon={Icons.stella.Plug} size={12} color={tokens.c.textWeak} hoverColor={tokens.c.textStrong} />
            <text size={12} lineHeight={16} weight={500} tracking={APP_TRACKING} color={tokens.c.textBase} hoverColor={tokens.c.textStrong}>
              {pill.action}
            </text>
          </row>
          <box w={18} h={18} ml={2} center radius={radius.full} hoverFill={l.dismissHover} hoverGroup role="button" focusable cursor="pointer" label={pill.dismissLabel} onPress={pill.dismiss}>
            <icon svg={Icons.stella.X.body} name={Icons.stella.X.name} view={Icons.stella.X.view} size={12} color={tokens.c.textWeaker} hoverColor={tokens.c.textStrong} />
          </box>
        </row>
      </row>
    </row>
  );
}
