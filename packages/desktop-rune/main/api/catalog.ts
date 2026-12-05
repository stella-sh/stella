import type { CatalogLaunch } from "../services/catalog-launch.js";
import { subscribe, syncCall } from "./define.js";
import { catalogAppChanged } from "./events.js";

export const createCatalogApi = (options: { catalogLaunch: CatalogLaunch }) => ({
  catalog: {
    /** The catalog App this computer opens with, read as the window first draws (no wait). */
    current: syncCall(() => options.catalogLaunch.current()),
    /** The App waiting to open in the panel (a new install's first launch, a `stella://app` link), once. */
    takeOpen: () => options.catalogLaunch.takeOpen(),
    onChanged: subscribe(catalogAppChanged),
  },
});