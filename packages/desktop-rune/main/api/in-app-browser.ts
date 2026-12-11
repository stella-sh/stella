import { z } from "zod";
import type {
  BrowserExtensionClientsState,
  BrowserExtensionRouting,
  BrowserViewLayout,
  BrowserViewState,
} from "@stella/contracts/desktop/browser-view";
import type { InAppBrowserService } from "../services/in-app-browser-service.js";
import { subscribe } from "./define.js";
import { browserExtensionClientsChanged, browserViewState } from "./events.js";

type InAppBrowserApiOptions = {
  service: InAppBrowserService;
  ensureAgentRouting?: () => Promise<void>;
  extensionClients: {
    get: () => Promise<BrowserExtensionClientsState>;
    setRouting: (
      routing: BrowserExtensionRouting,
    ) => Promise<BrowserExtensionClientsState>;
  };
};

let cachedSchemas: {
  record: z.ZodType<Record<string, unknown>>;
  connectPayload: z.ZodType<{ reconnect?: boolean }>;
  createTabPayload: z.ZodType<{ url?: string; ownerId?: string; activate?: boolean }>;
  ownerScopePayload: z.ZodType<{ ownerId?: string }>;
  extensionRouting: z.ZodType<{ preferredKey: string | null; disabledKeys: string[] }>;
  bounds: z.ZodType<{ x: number; y: number; width: number; height: number }>;
} | null = null;

const getSchemas = () => {
  if (cachedSchemas) return cachedSchemas;
  const optionalStringField = z.string().optional().catch(undefined);
  cachedSchemas = {
    record: z.record(z.string(), z.unknown()),
    connectPayload: z
      .object({
        reconnect: z.boolean().optional().catch(undefined),
      })
      .catch({}),
    createTabPayload: z
      .object({
        url: optionalStringField,
        ownerId: optionalStringField,
        activate: z.boolean().optional().catch(undefined),
      })
      .catch({}),
    ownerScopePayload: z
      .object({ ownerId: optionalStringField })
      .catch({}),
    extensionRouting: z.strictObject({
      preferredKey: z.string().min(1).max(4096).nullable(),
      disabledKeys: z.array(z.string().min(1).max(4096)).max(64),
    }),
    bounds: z.looseObject({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite(),
      height: z.number().finite(),
    }),
  };
  return cachedSchemas;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  getSchemas().record.safeParse(value).success;

const requireObject = (value: unknown, label: string) => {
  if (!isRecord(value)) {
    throw new Error(`${label} is required.`);
  }
  return value;
};

const requireString = (
  value: unknown,
  label: string,
  options: { allowEmpty?: boolean } = {},
) => {
  if (
    typeof value !== "string" ||
    (!options.allowEmpty && value.trim().length === 0)
  ) {
    throw new Error(`${label} is required.`);
  }
  return value;
};

const ownerField = (record: Record<string, unknown>) =>
  record.ownerId === undefined
    ? {}
    : { ownerId: requireString(record.ownerId, "ownerId") };

const parseLayout = (value: unknown): BrowserViewLayout => {
  const payload = requireObject(value, "Browser layout");
  const parseBounds = (candidate: unknown, label: string) => {
    const parsed = getSchemas().bounds.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      if (!issue || issue.path.length === 0) {
        throw new Error(`${label} is required.`);
      }
      throw new Error(
        `${label}.${String(issue.path[0])} must be a finite number.`,
      );
    }
    const { x, y, width, height } = parsed.data;
    return { x, y, width, height };
  };
  return {
    pageBounds: parseBounds(payload.pageBounds, "pageBounds"),
    surfaceBounds: parseBounds(payload.surfaceBounds, "surfaceBounds"),
  };
};

/** The in-app browser's API, and `dispose` for when its service shuts down: calls after it fail. */
export const createInAppBrowserApi = (options: InAppBrowserApiOptions) => {
  let disposed = false;
  // Each method validates what it's given as before: the UI's types aren't checked at run time.
  const method =
    <A extends unknown[], R>(name: string, handler: (...args: A) => R | Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (disposed) throw new Error(`The in-app browser has shut down (browserView.${name}).`);
      return await handler(...args);
    };
  const tabPayload = (payload: unknown) => {
    const record = requireObject(payload, "Browser tab");
    return {
      tabId: requireString(record.tabId, "tabId"),
      ...ownerField(record),
    };
  };

  return {
    dispose: () => {
      disposed = true;
    },
    api: {
      browserView: {
        getState: method("getState", (): Promise<BrowserViewState> | BrowserViewState =>
          options.service.getState(),
        ),
        connect: method("connect", async (payload?: { reconnect?: boolean }): Promise<BrowserViewState> => {
          const record = getSchemas().connectPayload.parse(payload);
          const state = record.reconnect
            ? await options.service.reconnectExtension()
            : await options.service.connect();
          if (state.connection === "connected") {
            await options.ensureAgentRouting?.();
            return await options.service.getState();
          }
          return state;
        }),
        show: method("show", (layout: BrowserViewLayout): Promise<BrowserViewState> | BrowserViewState =>
          options.service.show(parseLayout(layout)),
        ),
        setOwnerScope: method(
          "setOwnerScope",
          (payload: { ownerId?: string } = {}): Promise<BrowserViewState> | BrowserViewState => {
            const record = getSchemas().ownerScopePayload.parse(payload);
            return options.service.setOwnerScope(record.ownerId);
          },
        ),
        setLayout: method("setLayout", (layout: BrowserViewLayout): Promise<BrowserViewState> | BrowserViewState =>
          options.service.setLayout(parseLayout(layout)),
        ),
        hide: method("hide", (): Promise<BrowserViewState> | BrowserViewState => options.service.hide()),
        createTab: method(
          "createTab",
          async (
            payload: { url?: string; ownerId?: string; activate?: boolean } = {},
          ): Promise<BrowserViewState> => {
            const record = getSchemas().createTabPayload.parse(payload);
            await options.service.createTab({
              ...(record.url !== undefined ? { url: record.url } : {}),
              ...(record.ownerId !== undefined ? { ownerId: record.ownerId } : {}),
              ...(record.activate !== undefined ? { activate: record.activate } : {}),
            });
            return await options.service.getState();
          },
        ),
        selectTab: method(
          "selectTab",
          (payload: { tabId: string; ownerId?: string; activate?: boolean }): Promise<BrowserViewState> | BrowserViewState => {
            const record = requireObject(payload, "Browser tab");
            return options.service.selectTab({
              tabId: requireString(record.tabId, "tabId"),
              ...ownerField(record),
              ...(record.activate === true ? { activate: true } : {}),
            });
          },
        ),
        closeTab: method("closeTab", (payload: { tabId: string; ownerId?: string }): Promise<BrowserViewState> | BrowserViewState =>
          options.service.closeTab(tabPayload(payload)),
        ),
        navigate: method(
          "navigate",
          (payload: { tabId: string; url: string; ownerId?: string }): Promise<BrowserViewState> | BrowserViewState => {
            const record = requireObject(payload, "Browser navigation");
            return options.service.navigate({
              tabId: requireString(record.tabId, "tabId"),
              url: requireString(record.url, "url"),
              ...ownerField(record),
            });
          },
        ),
        goBack: method("goBack", (payload: { tabId: string; ownerId?: string }): Promise<BrowserViewState> | BrowserViewState =>
          options.service.goBack(tabPayload(payload)),
        ),
        goForward: method("goForward", (payload: { tabId: string; ownerId?: string }): Promise<BrowserViewState> | BrowserViewState =>
          options.service.goForward(tabPayload(payload)),
        ),
        reload: method("reload", (payload: { tabId: string; ownerId?: string }): Promise<BrowserViewState> | BrowserViewState =>
          options.service.reload(tabPayload(payload)),
        ),
        requestExtensionConnect: method(
          "requestExtensionConnect",
          (): Promise<BrowserViewState> | BrowserViewState => options.service.requestExtensionConnect(),
        ),
        onState: subscribe(browserViewState),
        getExtensionClients: method(
          "getExtensionClients",
          (): Promise<BrowserExtensionClientsState> => options.extensionClients.get(),
        ),
        setExtensionRouting: method(
          "setExtensionRouting",
          (payload: BrowserExtensionRouting): Promise<BrowserExtensionClientsState> =>
            options.extensionClients.setRouting(getSchemas().extensionRouting.parse(payload)),
        ),
        onExtensionClients: subscribe(browserExtensionClientsChanged),
      },
    },
  };
};
