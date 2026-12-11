import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useState, type ForwardedRef } from "react";
import { readRecentModels, recordRecentModel } from "@/global/settings/lib/recent-models";
import {
  COMPOSER_ENGINE_MENTION_OPTIONS,
  filterComposerModelMentionOptions,
  resolveCurrentModelMentionValue,
  type ComposerModelMentionMenuHandle,
  type ComposerModelMentionOption,
  type ComposerModelMentionTrigger,
} from "@/app/chat/ComposerModelMentionMenu";
import { useT } from "@/shared/i18n";
import { BrandIcon } from "@/kit";
import { MENU_GLASS_RADIUS, menuGlass } from "../kit/menu-glass";
import { Surface } from "../looks/seams";
import { AppModeScope, fontSize, layer, look, useTokens } from "../theme";

export type EngineMentionPreferences = { agentRuntimeEngine: "default" | "claude_code_local" | "codex_cli"; modelOverrides: Record<string, string> };

let cachedEngineMentionPreferences: EngineMentionPreferences | null = null;
let mentionPreferencesSubscribed = false;
const preferenceListeners = new Set<() => void>();

const sameEngineMentionCurrent = (
  a: EngineMentionPreferences | null,
  b: EngineMentionPreferences | null,
) => resolveCurrentModelMentionValue(a) === resolveCurrentModelMentionValue(b);

const refreshCachedEngineMentionPreferences = async () => {
  const next = await window.desktop?.system?.getLocalModelPreferences?.();
  if (!next) return;
  const changed = !sameEngineMentionCurrent(cachedEngineMentionPreferences, next);
  cachedEngineMentionPreferences = next;
  if (changed) {
    for (const listener of preferenceListeners) listener();
  }
};

const ensureMentionPreferencesSubscription = () => {
  if (mentionPreferencesSubscribed || typeof window === "undefined") return;
  mentionPreferencesSubscribed = true;
  window.addEventListener("stella:local-model-preferences-changed", () => {
    void refreshCachedEngineMentionPreferences().catch(() => undefined);
  });
};

const MENU_W = 300;
const MENU_MAX_H = 360;
const MENU_PAD = 6 + 1;
const ITEM_RADIUS = MENU_GLASS_RADIUS - 7;
const ITEM_TEXT = look(fontSize.base, 500, { lh: 1.3 });

/** The @ menu's glass panel, shared with the multi-plan tip's demo so it draws the same menu. */
export const mentionMenuFrame = (tokens: ReturnType<typeof useTokens>) => {
  const glass = menuGlass(tokens);
  return { w: MENU_W, pad: MENU_PAD, radius: MENU_GLASS_RADIUS, border: glass.border, fx: glass.fx, fill: glass.fill, shadows: glass.shadows, enter: glass.enter };
};

export function MentionOptionRow({ option, index, active, onHover, onPress }: { option: ComposerModelMentionOption; index: number; active: boolean; onHover?: (inside: boolean) => void; onPress?: () => void }) {
  const tokens = useTokens();
  const glass = menuGlass(tokens);
  return (
    <Surface slot="menu.item" as="row"
      id={`composer-model-mention-${index}`}
      role="option"
      selected={active}
      label={option.label}
      w="full"
      align="center"
      gap={10}
      px={12}
      py={8}
      radius={ITEM_RADIUS}
      fill={active ? glass.pill : undefined}
      motion={{ dur: 0.12 }}
      onHover={onHover}
      onPress={onPress}
    >
      <box w={16} h={16} center shrink={false}>
        <BrandIcon brand={option.brand} size={16} />
      </box>
      <text {...ITEM_TEXT} color={active ? tokens.c.textStrong : tokens.c.textBase} grow={1} shrink minW={0} nowrap truncate>
        {option.label}
      </text>
    </Surface>
  );
}

type ComposerModelMentionMenuProps = {
  trigger: ComposerModelMentionTrigger;
  anchorTo: string;
  onSelect: (option: ComposerModelMentionOption) => void;
  onDismiss: () => void;
};

export const ComposerModelMentionMenu = memo(forwardRef<ComposerModelMentionMenuHandle, ComposerModelMentionMenuProps>(function ComposerModelMentionMenu(props, ref) {
  return (
    <AppModeScope>
      <MentionMenuGlass {...props} handle={ref} />
    </AppModeScope>
  );
}));

function MentionMenuGlass({ trigger, anchorTo, onSelect, onDismiss, handle: ref }: ComposerModelMentionMenuProps & { handle: ForwardedRef<ComposerModelMentionMenuHandle> }) {
  const t = useT();
  const tokens = useTokens();
  const c = tokens.c;
  const frame = mentionMenuFrame(tokens);
  const [preferences, setPreferences] = useState<EngineMentionPreferences | null>(cachedEngineMentionPreferences);
  const [recentValues, setRecentValues] = useState(() => readRecentModels());
  const [selectionState, setSelectionState] = useState<{ key: string; index: number }>({ key: "", index: 0 });

  useEffect(() => {
    ensureMentionPreferencesSubscription();
    const sync = () => setPreferences(cachedEngineMentionPreferences);
    preferenceListeners.add(sync);
    if (cachedEngineMentionPreferences === null) {
      void refreshCachedEngineMentionPreferences().catch(() => undefined);
    }
    return () => {
      preferenceListeners.delete(sync);
    };
  }, []);

  const currentValue = resolveCurrentModelMentionValue(preferences);
  const filteredOptions = useMemo(() => filterComposerModelMentionOptions(COMPOSER_ENGINE_MENTION_OPTIONS, trigger.query, { currentValue, recentValues }), [currentValue, recentValues, trigger.query]);
  const selectOption = useCallback(
    (option: ComposerModelMentionOption) => {
      setRecentValues(recordRecentModel(option.value));
      onSelect(option);
    },
    [onSelect],
  );
  const selectionKey = `${trigger.query}\u0000${filteredOptions.map((option) => option.value).join("\u0000")}`;
  if (selectionState.key !== selectionKey && selectionState.index !== 0) {
    setSelectionState({ key: selectionKey, index: 0 });
  }
  const activeIndex =
    selectionState.key === selectionKey
      ? Math.min(selectionState.index, Math.max(0, filteredOptions.length - 1))
      : 0;

  useImperativeHandle(
    ref,
    () => ({
      handleKeyDown(event) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          if (filteredOptions.length > 0) {
            setSelectionState((prev) => {
              const current = prev.key === selectionKey ? Math.min(prev.index, filteredOptions.length - 1) : 0;
              return { key: selectionKey, index: (current + 1) % filteredOptions.length };
            });
          }
          return true;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          if (filteredOptions.length > 0) {
            setSelectionState((prev) => {
              const current = prev.key === selectionKey ? Math.min(prev.index, filteredOptions.length - 1) : 0;
              return { key: selectionKey, index: (current - 1 + filteredOptions.length) % filteredOptions.length };
            });
          }
          return true;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          onDismiss();
          return true;
        }
        if ((event.key === "Enter" || event.key === "Tab") && filteredOptions[activeIndex]) {
          event.preventDefault();
          selectOption(filteredOptions[activeIndex]);
          return true;
        }
        return false;
      },
    }),
    [activeIndex, filteredOptions, onDismiss, selectOption, selectionKey],
  );

  return (
    <Surface slot="menu" as="col"
      id="composer-model-mention-options"
      role="listbox"
      label={t("app.chat.modelMention.enginesLabel")}
      anchor={{ to: anchorTo, side: "top", align: "start", gap: 8 }}
      raise={layer.menu}
      {...frame}
      maxH={MENU_MAX_H}
    >
      <col w="full" minH={0} shrink scrollY align="stretch">
        {filteredOptions.map((option, index) => (
          <MentionOptionRow
            key={option.value}
            option={option}
            index={index}
            active={index === activeIndex}
            onHover={(inside) => inside && setSelectionState({ key: selectionKey, index })}
            onPress={() => selectOption(option)}
          />
        ))}
        {filteredOptions.length === 0 ? (
          <text {...ITEM_TEXT} py={8} px={12} color={c.textWeak}>
            {t("app.chat.modelMention.noMatch")}
          </text>
        ) : null}
      </col>
    </Surface>
  );
}
