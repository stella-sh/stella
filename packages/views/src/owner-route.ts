type Backend = {
  call(name: string, args: unknown, options?: unknown): Promise<unknown>;
  watch(view: string, args: unknown, onValue: (value: never) => void, onError?: (error: never) => void): () => void;
};

export type ViewOwnerRoute = (conversationId: string) => { client: object; conversationId: string } | null;

const split = (viewId: unknown): { conversationId: string; slug: string } | null => {
  if (typeof viewId !== "string") return null;
  const at = viewId.indexOf("/");
  return at > 0 ? { conversationId: viewId.slice(0, at), slug: viewId.slice(at + 1) } : null;
};

const target = (route: ViewOwnerRoute, viewId: unknown): { client: Backend; viewId: string } | null => {
  const parts = split(viewId);
  const found = parts ? route(parts.conversationId) : null;
  return found && parts ? { client: found.client as Backend, viewId: `${found.conversationId}/${parts.slug}` } : null;
};

export function routeViewOwners<B extends object>(given: B | null, route: ViewOwnerRoute): B {
  const local = given as Backend | null;
  const unavailable = () => Promise.reject(Object.assign(new Error("Stella isn't signed in here."), { code: "UNAVAILABLE", retryable: true }));
  const routed = {
    call(name: string, args: unknown, options?: unknown) {
      if (name === "viewStorage.write") {
        const remote = target(route, (args as { viewId?: unknown } | null)?.viewId);
        if (remote) {
          const { owner: _owner, ...write } = args as Record<string, unknown>;
          return remote.client.call(name, { ...write, viewId: remote.viewId }, options);
        }
      }
      return local ? local.call(name, args, options) : unavailable();
    },
    watch(view: string, args: unknown, onValue: (value: never) => void, onError?: (error: never) => void) {
      const key = view === "viewStorage.get" ? "viewId" : view === "viewIndex.data" ? "id" : null;
      const id = key ? (args as Record<string, unknown> | null)?.[key] : undefined;
      const remote = key ? target(route, id) : null;
      if (remote && key) {
        const back = (value: unknown) => {
          if (view !== "viewStorage.get" || !value || typeof value !== "object") return (onValue as (value: unknown) => void)(value);
          const { owner: _owner, ...state } = value as Record<string, unknown>;
          (onValue as (value: unknown) => void)({ ...state, viewId: id });
        };
        return remote.client.watch(view, { ...(args as object), [key]: remote.viewId }, back as (value: never) => void, onError);
      }
      return local ? local.watch(view, args, onValue, onError) : () => undefined;
    },
  };
  return routed as unknown as B;
}
