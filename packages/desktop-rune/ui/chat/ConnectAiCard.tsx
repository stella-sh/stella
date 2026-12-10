import type { ReactNode } from "react";
import type { ComposerNotice as ComposerNoticeRecord } from "@/features/chat/composer-notice-store";
import { useConnectAi } from "@/features/own-ai/use-connect-ai";
import { AntigravitySignInPrompt } from "@/global/antigravity/AntigravitySignInPrompt";
import { ClaudeCliInstallStatus } from "@/global/claude/ClaudeCliInstallStatus";
import { ClaudeLoginPrompt } from "@/global/claude/ClaudeLoginPrompt";
import { EngineConnectPrompt } from "@/global/cloud/EngineConnectPrompt";
import { SettingsSelect } from "../settings/parts";
import { BrandIcon, Button, Icon, Icons, TextField } from "../kit";
import { APP_TRACKING, derive, fontSize, look, mixOklch, radius, useTokens } from "../theme";
import { ChooserFrame, NoticeText } from "./composer-notice-frame";

const K = "chat.ownAi";
const LANE = look(fontSize.xs, 600, { lh: 1.3 });
const FINE = look(fontSize.sm, 400, { lh: 1.4 });
const ROW_TITLE = look(fontSize.base, 600, { lh: 1.35 });

function useLaneLook() {
  const t = useTokens();
  return derive(t, "connect-ai-lanes", (k) => ({
    fill: mixOklch(k.c.foreground, 3, "transparent"),
    hover: mixOklch(k.c.foreground, 8, "transparent"),
  }));
}

function Lane({ title, children }: { title: string; children: ReactNode }) {
  const tokens = useTokens();
  return (
    <col w="full" gap={6} role="group" label={title}>
      <text {...LANE} tracking={APP_TRACKING} color={tokens.c.textWeaker}>
        {title}
      </text>
      {children}
    </col>
  );
}

/** One choice: a brand mark, a name, a line of what it is, pressed as a whole. */
function LaneRow({
  id,
  brand,
  title,
  detail,
  busy,
  disabled,
  action,
  onPress,
}: {
  id: string;
  brand: string;
  title: string;
  detail?: string | null;
  busy?: boolean;
  disabled?: boolean;
  action?: string;
  onPress: () => void;
}) {
  const tokens = useTokens();
  const l = useLaneLook();
  const off = Boolean(disabled) && !busy;
  return (
    <row
      id={id}
      role="button"
      focusable={!off}
      disabled={off}
      label={detail ? `${title}, ${detail}` : title}
      w="full"
      minW={0}
      gap={10}
      py={8}
      px={10}
      align="center"
      radius={radius.lg}
      border={tokens.c.border}
      fill={l.fill}
      hoverFill={off ? undefined : l.hover}
      focusFill={l.hover}
      opacity={off ? 0.45 : 1}
      cursor={off || busy ? undefined : "pointer"}
      onPress={off || busy ? undefined : onPress}
    >
      <BrandIcon brand={brand} size={18} />
      <col grow={1} shrink minW={0}>
        <text {...ROW_TITLE} color={tokens.c.textStrong} maxLines={1} truncate>
          {title}
        </text>
        {detail ? (
          <text {...FINE} color={tokens.c.textWeak} maxLines={2} truncate>
            {detail}
          </text>
        ) : null}
      </col>
      {busy ? (
        <Icon icon={Icons.stella.LoaderCircle} size={14} color={tokens.c.textMuted} spin={0.8} />
      ) : action ? (
        <text {...look(fontSize.sm, 600)} color={tokens.c.primary} nowrap>
          {action}
        </text>
      ) : null}
    </row>
  );
}

export function ConnectAiCard({ notice, compact, onDismiss }: { notice: ComposerNoticeRecord; compact: boolean; onDismiss: () => void }) {
  const tokens = useTokens();
  const c = useConnectAi({ notice, onDismiss });
  const { t, plan } = c;
  const fine = { ...FINE, color: tokens.c.textWeak } as const;
  const busy = plan.flow !== null || plan.options.some((option) => option.pending);

  return (
    <ChooserFrame compact={compact} label={plan.title} dismiss={{ label: t("common.close"), onPress: c.close }}>
      <row w="full" align="center" gap={10} minW={0} pr={28}>
        <Icon icon={Icons.stella.Plug} size={16} color={tokens.c.textMuted} />
        <NoticeText title={plan.title} description={plan.description} />
      </row>

      {c.detected.length > 0 ? (
        <Lane title={t(`${K}.lanes.here`)}>
          {c.detected.map((lane) => (
            <LaneRow
              key={lane.id}
              id={`connect-ai-here-${lane.id}`}
              brand={lane.brand}
              title={lane.label}
              detail={lane.detail}
              action={t(`${K}.use`)}
              busy={lane.id !== "local" && plan.options.find((option) => option.id === lane.id)?.pending}
              disabled={busy}
              onPress={lane.use}
            />
          ))}
        </Lane>
      ) : null}

      {c.planOptions.length > 0 ? (
        <Lane title={t(`${K}.lanes.plan`)}>
          <row w="full" gap={8} role="group" label={t(`${K}.lanes.plan`)}>
            {c.planOptions.map((option) => (
              <box key={option.id} grow={1} basis={0} minW={0}>
                <Button
                  id={`connect-ai-plan-${option.id}`}
                  w="full"
                  size={compact ? "md" : "lg"}
                  leading={<BrandIcon brand={option.brand} size={16} />}
                  label={option.pending ? `${option.label}, ${t("common.loading")}` : option.label}
                  busy={option.pending}
                  disabled={option.disabled}
                  onPress={() => c.runPlan(option.id)}
                >
                  {option.id === "gemini" ? t(`${K}.geminiPlan`) : option.label}
                </Button>
              </box>
            ))}
          </row>
        </Lane>
      ) : null}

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
          <Button id="connect-ai-cancel" variant="ghost" size="sm" onPress={plan.cancel}>
            {t("common.cancel")}
          </Button>
        </row>
      ) : null}

      <Lane title={t(`${K}.lanes.free`)}>
        {c.geminiFree && !c.detected.some((lane) => lane.id === "gemini") ? (
          <LaneRow
            id="connect-ai-free-gemini"
            brand="antigravity"
            title={t(`${K}.free.gemini.title`)}
            detail={c.geminiFree.downloads ? `${t(`${K}.free.gemini.body`)} ${t(`${K}.free.gemini.download`)}` : t(`${K}.free.gemini.body`)}
            busy={c.geminiFree.busy}
            disabled={busy}
            onPress={c.geminiFree.start}
          />
        ) : null}
        <LaneRow
          id="connect-ai-free-openrouter"
          brand="openrouter"
          title={t(`${K}.free.openrouter.title`)}
          detail={t(`${K}.free.openrouter.body`)}
          disabled={busy}
          onPress={() => c.openKey("openrouter-free")}
        />
        <LaneRow
          id="connect-ai-free-google"
          brand="google"
          title={t(`${K}.free.google.title`)}
          detail={t(`${K}.free.google.body`)}
          disabled={busy}
          onPress={() => c.openKey("google-free")}
        />
        {c.local && !c.detected.some((lane) => lane.id === "local") ? (
          <LaneRow
            id="connect-ai-free-local"
            brand="local"
            title={t(`${K}.free.local.title`)}
            detail={t(`${K}.free.local.body`)}
            disabled={busy}
            onPress={c.local.tryAgain}
          />
        ) : null}
        {c.local?.hint ? (
          <row w="full" align="center" gap={8} wrap minW={0}>
            <text {...fine} shrink minW={0}>
              {t(`${K}.free.local.none`)}
            </text>
            <Button id="connect-ai-get-ollama" size="sm" variant="ghost" onPress={c.local.getOllama}>
              {t(`${K}.free.local.get`)}
            </Button>
          </row>
        ) : null}
      </Lane>

      {c.keyLane ? (
        <col w="full" gap={6}>
          <row w="full" gap={8} align="center" minW={0}>
            {c.keyLane === "any" ? (
              <box w={150} shrink={false}>
                <SettingsSelect id="connect-ai-key-provider" value={c.keyForm.provider} onValueChange={(value) => c.keyForm.setProvider(value)} aria-label={t(`${K}.key.provider`)} options={c.keyForm.providers} />
              </box>
            ) : null}
            <box grow={1} minW={0}>
              <TextField
                id="connect-ai-key"
                secure
                value={c.keyForm.draft}
                placeholder={c.keyForm.placeholder}
                label={t(`${K}.key.label`)}
                hideLabel
                onValueChange={c.keyForm.setDraft}
                onSubmit={c.keyForm.save}
                disabled={c.keyForm.saving}
              />
            </box>
            <Button id="connect-ai-key-save" variant="primary" busy={c.keyForm.saving} disabled={c.keyForm.saving || !c.keyForm.draft.trim()} onPress={c.keyForm.save}>
              {t("common.save")}
            </Button>
          </row>
          {c.keyForm.getKey ? (
            <row align="center" gap={6}>
              <Button id="connect-ai-get-key" size="sm" variant="ghost" onPress={c.keyForm.getKey}>
                {t(`${K}.key.get`)}
              </Button>
            </row>
          ) : null}
          {c.keyForm.error ? (
            <text {...fine} role="alert" color={tokens.c.danger}>
              {c.keyForm.error}
            </text>
          ) : null}
        </col>
      ) : null}

      {plan.error ? (
        <text {...fine} role="alert" color={tokens.c.danger}>
          {plan.error}
        </text>
      ) : null}

      <row w="full" align="center" justify="between" wrap gap={6} minW={0}>
        <row align="center" gap={6} wrap minW={0}>
          <Button id="connect-ai-api-key" variant="ghost" size="sm" leading={<Icon icon={Icons.stella.KeyRound} size={14} />} onPress={() => c.openKey("any")}>
            {t(`${K}.key.open`)}
          </Button>
          {c.onComputer ? (
            <Button id="connect-ai-on-computer" variant="ghost" size="sm" onPress={c.onComputer}>
              {t(`${K}.onComputer`)}
            </Button>
          ) : null}
        </row>
        <Button id="connect-ai-not-now" variant="ghost" size="sm" onPress={c.close}>
          {t(`${K}.notNow`)}
        </Button>
      </row>
    </ChooserFrame>
  );
}