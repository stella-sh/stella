import { useT } from "@/shared/i18n";
import { MenuItem } from "../kit";
import { useViewId } from "../shell/display/canvas-tab/CanvasShareBar";
import { useViewKindIcon } from "./ViewsLibrary";
import { setViewKind, useIndexedView, viewKindOf } from "./view-kind";

export function ViewKindMenuItem({ filePath }: { filePath: string }) {
  const t = useT();
  const view = useIndexedView(useViewId(filePath));
  const isApp = view ? viewKindOf(view) === "app" : false;
  const icon = useViewKindIcon(isApp);
  if (!view) return null;
  return (
    <MenuItem icon={icon} onSelect={() => void setViewKind(view, isApp ? "view" : "app")}>
      {t(isApp ? "app.apps.removeView" : "app.apps.addToApps")}
    </MenuItem>
  );
}
