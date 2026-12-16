import { useState } from "react";
import { useOpenCode } from "@/features/opencode/use-open-code";
import type { ModelDestination } from "@/features/execution-placement/use-model-destination";
import { Button, Icons } from "@/kit";
import { EngineScopedModelList } from "@/settings/EngineScopedModelList";
import { useT } from "@/shared/i18n";
import { AiInUse, AiPrimaryAccount, AiProviderSection } from "../cloud/AiProviderSection";
import { useEnginePlace } from "../execution-placement/engine-place.styles";

const K = "settings.engineAccounts";

type Status = ReturnType<typeof useOpenCode>;
type Models = readonly { id: string; name: string }[];

function Install() {
  const t = useT();
  return (
    <Button size="sm" role="link" iconRight={Icons.stella.ExternalLink} onPress={() => void window.desktop?.system?.openExternal("https://opencode.ai/")}>
      {t("app.chat.connectorConnect.install")}
    </Button>
  );
}

function statusText(t: ReturnType<typeof useT>, { data, error, isLoading }: Status) {
  if (error) return t("settings.agentModelPicker.errors.refreshTitle");
  if (isLoading) return t("settings.engineModels.loading", { engine: "OpenCode" });
  if (!data?.installed) return t(`${K}.openCodeInstall`);
  if (!data.models.length) return t("settings.engineModels.empty", { engine: "OpenCode" });
  return data.signedIn ? t(`${K}.placeSignedIn`, { place: t(`${K}.placeComputer`) }) : t(`${K}.whereComputer`);
}

export function OpenCodeAccountSection({ engineInUse }: { engineInUse: boolean }) {
  const t = useT();
  const local = useOpenCode();
  if (!window.desktop?.system?.openCodeStatus) return null;
  const needsInstall = local.data?.installed === false;
  const hint = [needsInstall ? t(`${K}.openCodeInstall`) : "", t(`${K}.openCodeFree`), t(`${K}.openCodeLogin`)].filter(Boolean).join(" ");
  return (
    <AiProviderSection id="opencode-cli" titleKey={`${K}.openCodeTitle`} action={
      <Button size="sm" disabled={local.isFetching} onPress={() => void local.refresh()}>{t("app.usage.refresh")}</Button>
    }>
      <AiPrimaryAccount name={needsInstall ? t(`${K}.notConnected`) : statusText(t, local)} meta={hint}
        status={engineInUse && local.data?.models.length ? <AiInUse label={t(`${K}.inUse`)} /> : null}
        trailing={needsInstall ? <Install /> : null} />
    </AiProviderSection>
  );
}

const matches = (query: string, model: Models[number]) =>
  `OpenCode ${model.name} ${model.id}`.toLowerCase().includes(query.toLowerCase());

export function openCodeSection(destination: ModelDestination, local: Status, current: string, disabled: boolean, select: (value: string) => void) {
  const models = (destination.kind === "here" ? local.data?.models : destination.openCodeModels) ?? [];
  const prefix = "opencode-cli/";
  const selected = current.startsWith(prefix);
  return {
    key: "opencode-cli",
    label: "OpenCode",
    selected,
    matchesSearch: (query: string) => "opencode".includes(query.toLowerCase()) || models.some((model) => matches(query, model)),
    content: (query: string) => (
      <OpenCodeModels key={query} destination={destination} local={local} disabled={disabled}
        models={query ? models.filter((model) => matches(query, model)) : models}
        value={selected ? current.slice(prefix.length) : ""} onSelect={(id) => select(prefix + id)} />
    ),
  };
}

function OpenCodeModels({ destination, local, disabled, models, value, onSelect }: {
  destination: ModelDestination;
  local: Status;
  disabled: boolean;
  models: Models;
  value: string;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  const s = useEnginePlace();
  const [limit, setLimit] = useState(20);
  if (destination.kind === "cloud") return <text w="full" {...s.enginePlaceLine}>{t("settings.modelPlace.computersOnly")}</text>;
  const here = destination.kind === "here";
  const note = here && (!local.data?.installed || local.error || !models.length) ? statusText(t, local)
    : !models.length ? t("settings.engineModels.empty", { engine: "OpenCode" }) : "";
  const rows = models.slice(0, limit);
  const current = value && models.find((model) => model.id === value);
  if (current && !rows.includes(current)) rows.unshift(current);
  return (
    <>
      {note ? <row {...s.enginePlaceNote} role="note">
        <text {...s.enginePlaceNote_p}>{note}</text>
        {here && local.data?.installed === false ? <Install /> : null}
      </row> : null}
      <text w="full" {...s.enginePlaceLine}>{t(`${K}.openCodeFree`)}</text>
      {here ? <text w="full" {...s.enginePlaceLine}>{t(`${K}.openCodeLogin`)}</text> : null}
      {rows.length ? <EngineScopedModelList engineLabel="OpenCode" hideHead value={value} onSelect={onSelect}
        disabled={disabled || (here && !!local.error)} models={rows.map(({ id, name }) => ({ id, label: name || id, description: name && name !== id ? id : undefined }))} /> : null}
      {rows.length < models.length ? <Button variant="ghost" size="sm" onPress={() => setLimit(limit + 20)}>{t("app.chat.miniModelPicker.moreModels")}</Button> : null}
    </>
  );
}
