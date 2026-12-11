import { EmptyState, Icon, Icons, focusRingFor } from "../kit";
import { radius, useTokens } from "../theme";
import type { Run } from "../rune";
import { useSettings } from "./settings.styles";
import { memo, useMemo, useState } from "react";
import {
  expandedMatchTerms,
  searchSettings,
  type ScoredSettingsSearchEntry,
} from "@/global/settings/lib/settings-search-index";
import {
  SETTINGS_TABS,
  type SettingsTab,
} from "@/global/settings/settings-tabs";
import { useT } from "@/shared/i18n";
import { platformCapabilities } from "@/platform/capabilities";
import { useRealtimeVoiceOffered } from "@/shared/lib/realtime-voice-visibility";
import { useAutoUpdateAvailable } from "@/features/app-source/app-source-store";

interface SettingsSearchResultsProps {
  query: string;
  onSelect: (result: ScoredSettingsSearchEntry) => void;
  onClear: () => void;
}

const TAB_LABEL_KEY_MAP = new Map<SettingsTab, string>(
  SETTINGS_TABS.map((entry) => [entry.key, entry.labelKey]),
);

const SettingsSearchResultRow = memo(function SettingsSearchResultRow({
  entry,
  index,
  highlightRegex,
  onSelect,
}: {
  entry: ScoredSettingsSearchEntry;
  index: number;
  highlightRegex: RegExp | null;
  onSelect: (result: ScoredSettingsSearchEntry) => void;
}) {
  const s = useSettings();
  const t = useT();
  const [hovered, setHovered] = useState(false);
  const focusRing = focusRingFor(useTokens());

  const titleNode = useMemo(
    () => highlightRuns(entry.title, highlightRegex, s.settingsSearchMatch.fill as string),
    [entry.title, highlightRegex, s.settingsSearchMatch.fill],
  );
  const descNode = useMemo(
    () => highlightRuns(entry.description, highlightRegex, s.settingsSearchMatch.fill as string),
    [entry.description, highlightRegex, s.settingsSearchMatch.fill],
  );

  return (
    <col w="full" {...(index > 0 ? s.settingsSearchResultDivider : null)}>
      <row
        {...s.settingsSearchResultButton}
        role="option"
        focusable
        focusRing={focusRing}
        selected={index === 0}
        onHover={setHovered}
        onPress={() => onSelect(entry)}
      >
        <col {...s.settingsSearchResultBody}>
          <text w="full" {...s.settingsSearchResultTitle} spans={titleNode} />
          <text w="full" {...s.settingsSearchResultDesc} spans={descNode} />
        </col>
        <row {...s.settingsSearchResultMeta}>
          <text {...s.settingsSearchResultTab}>
            {t(TAB_LABEL_KEY_MAP.get(entry.tab) ?? "")}
          </text>
          <box {...s.settingsSearchResultArrow} {...(hovered ? { opacity: 1, x: 0 } : { x: -3 })}>
            <Icon icon={Icons.stella.ArrowRight} size={13} strokeWidth={1.85} color={(hovered ? s.settingsSearchResultArrowHover.color : s.settingsSearchResultArrow.color) as string} />
          </box>
        </row>
      </row>
    </col>
  );
});

export function SettingsSearchResults({
  query,
  onSelect,
  onClear,
}: SettingsSearchResultsProps) {
  const s = useSettings();
  const t = useT();

  // The wake word row shows only while voice conversations are offered (NativeWakeWordRow).
  const realtimeVoice = useRealtimeVoiceOffered();
  const autoUpdate = useAutoUpdateAvailable();
  const highlightRegex = useMemo(() => buildHighlightRegex(expandedMatchTerms(query)), [query]);
  const results = useMemo(
    () =>
      searchSettings(query, t, {
        host: platformCapabilities.website ? "website" : "native",
        platform: window.desktop?.platform,
        available: { realtimeVoice, autoUpdate },
      }),
    [query, t, realtimeVoice, autoUpdate],
  );
  const trimmedQuery = query.trim();

  if (results.length === 0) {
    return (
      <col {...s.settingsSearchResults} grow={1} minH={220}>
        <EmptyState
          id="settings-search-no-results"
          motif="search"
          size="compact"
          title="No matching settings"
          detail={trimmedQuery ? `“${trimmedQuery}”` : undefined}
          action={{ label: t("settings.search.clear"), onClick: onClear }}
        />
      </col>
    );
  }

  const resultsCount = results.length;
  const countKey =
    resultsCount === 1
      ? "settings.search.resultsOne"
      : "settings.search.resultsOther";
  const ariaKey =
    resultsCount === 1
      ? "settings.search.resultsAriaOne"
      : "settings.search.resultsAriaOther";

  return (
    <col {...s.settingsSearchResults} role="listbox" label={t(ariaKey, { count: resultsCount })}>
      <row w="full" wrap {...s.settingsSearchResultsHeader}>
        <text {...s.settingsSearchResultsHeader} pt={0} pb={0} border={undefined} borderSides={undefined}>{`${t(countKey, { count: resultsCount })}\u00a0`}</text>
        <text {...s.settingsSearchResultsHeader} pt={0} pb={0} border={undefined} borderSides={undefined} {...s.settingsSearchResultsHeaderQuery}>
          {trimmedQuery}
        </text>
      </row>
      <col {...s.settingsSearchResultsList}>
        {results.map((entry, index) => (
          <SettingsSearchResultRow
            key={`${entry.tab}:${entry.title}`}
            entry={entry}
            index={index}
            highlightRegex={highlightRegex}
            onSelect={onSelect}
          />
        ))}
      </col>
    </col>
  );
}

function buildHighlightRegex(terms: string[]): RegExp | null {
  if (terms.length === 0) return null;
  const sorted = [...terms]
    .filter((term) => term.length > 0)
    .sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return null;
  return new RegExp(`(${sorted.map(escapeRegExp).join("|")})`, "gi");
}

function highlightRuns(text: string, regex: RegExp | null, fill: string): Run[] {
  if (!text || !regex) return [{ t: text }];
  const parts = text.split(regex);
  return parts.flatMap((part, index) => (part === "" ? [] : index % 2 === 1 ? [{ t: part, bg: fill, box: { pad: 2, radius: radius.xs } }] : [{ t: part }]));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
