import { useEffect, useState } from "react";
import { useT } from "@/shared/i18n";
import { uiState } from "@/platform/ui-state";
import { useOneTimeTip } from "@/features/tips/one-time-tip";
import { TipDialog } from "@/features/tips/TipDialog";
import { useLookState } from "../../looks/store";
import { SelfModDemo } from "./SelfModDemo";

const DUE_KEY = "stella.selfModTip.due";
// After a look is tried and settled (kept, or back to Default), a moment passes before the tip.
const AFTER_LOOK_MS = 2500;

/**
 * Once someone has tried "Change how Stella looks", shows once that looks are only the start: Stella can change
 * anything about herself. Waits for the try-on to end (and its "kept" notice to go) before it shows.
 */
export function SelfModTipDialog() {
  const t = useT();
  const { tryOn, keptAt } = useLookState();
  const [due, setDue] = useState(() => Boolean(uiState.getItem(DUE_KEY)));
  useEffect(() => {
    if (!tryOn || due) return;
    uiState.setItem(DUE_KEY, "1");
    setDue(true);
  }, [due, tryOn]);
  const tip = useOneTimeTip({ id: "self-mod-tip", seenKey: "stella.selfModTip.seen", wanted: due && !tryOn && keptAt === null, settleMs: AFTER_LOOK_MS });
  if (!tip.open) return null;
  return (
    <TipDialog id="self-mod-tip" title={t("global.selfModTip.title")} body={t("global.selfModTip.body")} note={t("global.selfModTip.note")} onDismiss={tip.dismiss}>
      <SelfModDemo />
    </TipDialog>
  );
}