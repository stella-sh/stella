"use client";

import { createAuthClient } from "better-auth/react";
import { jwtClient, magicLinkClient } from "better-auth/client/plugins";
import { readBackendUrl } from "./backend-url";
import {
  getSessionGeneration,
  onSessionChange,
  readSessionToken,
  writeSessionToken,
} from "./desktop-bridge-auth";

export { getSessionGeneration, writeSessionToken };

type ResponseJwtSeed = {
  jwt: string;
  generation: number;
};

type RequestSessionMeta = {
  generation: number;
  token: string;
};

let latestResponseJwt: ResponseJwtSeed | null = null;
const requestMeta = new WeakMap<object, RequestSessionMeta>();

export const hasSessionToken = (): boolean => readSessionToken() !== "";

export const consumeResponseJwt = (expectedGeneration: number): string | null => {
  const seed = latestResponseJwt;
  latestResponseJwt = null;
  if (!seed || seed.generation !== expectedGeneration) return null;
  return seed.jwt;
};

export const clearResponseJwt = (): void => {
  latestResponseJwt = null;
};

const createPlugins = () => [magicLinkClient(), jwtClient()];

type WebAuthClient = ReturnType<
  typeof createAuthClient<{ plugins: ReturnType<typeof createPlugins> }>
>;

type AuthClientStore = {
  notify?: (signal: string) => void;
  atoms?: {
    session?: {
      get: () => Record<string, unknown>;
      set: (value: Record<string, unknown>) => void;
    };
  };
};

let _instance: WebAuthClient | null = null;

onSessionChange((event) => {
  latestResponseJwt = null;
  if (!event.identityChanged || !_instance) return;
  const store = (_instance as unknown as { $store?: AuthClientStore }).$store;
  const sessionAtom = store?.atoms?.session;
  if (sessionAtom) {
    const current = sessionAtom.get();
    sessionAtom.set({
      ...current,
      data: null,
      error: null,
      isPending: event.token !== "",
      isRefetching: false,
    });
  }
  if (event.token !== "") {
    store?.notify?.("$sessionSignal");
  }
});

export const authClient = new Proxy({} as WebAuthClient, {
  get(_target, prop, receiver) {
    if (!_instance) {
      const baseURL = readBackendUrl();
      if (!baseURL) {
        throw new Error("NEXT_PUBLIC_STELLA_BACKEND_URL is not configured.");
      }
      _instance = createAuthClient({
        baseURL,
        plugins: createPlugins(),
        fetchOptions: {
          credentials: "omit",
          onRequest(context) {
            const generation = getSessionGeneration();
            const token = readSessionToken();
            if (token) context.headers.set("Authorization", `Bearer ${token}`);
            if (typeof context === "object" && context !== null) {
              requestMeta.set(context as object, { generation, token });
            }
            return context;
          },
          onResponse(context) {
            const meta =
              typeof context.request === "object" && context.request !== null
                ? requestMeta.get(context.request as object)
                : undefined;
            if (
              !meta ||
              getSessionGeneration() !== meta.generation ||
              readSessionToken() !== meta.token
            ) {
              return;
            }
            const url = String(
              typeof context.request === "string" ||
                context.request instanceof URL
                ? context.request
                : context.request.url,
            );
            if (url.includes("/sign-out")) return;

            const rotated = context.response.headers
              .get("set-auth-token")
              ?.trim();
            if (rotated) {
              writeSessionToken(rotated, {
                source: meta.token ? "rotation" : "write",
              });
            }
            const jwt = context.response.headers.get("set-auth-jwt")?.trim();
            if (jwt && readSessionToken() !== "") {
              latestResponseJwt = {
                jwt,
                generation: getSessionGeneration(),
              };
            }
          },
        },
        sessionOptions: {
          refetchOnWindowFocus: false,
        },
      });
    }
    return Reflect.get(_instance, prop, receiver);
  },
});
