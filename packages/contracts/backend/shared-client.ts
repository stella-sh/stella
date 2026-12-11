import {
  BackendClient,
  backendTokenSubject,
  type BackendClientOptions,
  type TokenProvider,
} from "./client.js";

export type BackendClientLease = {
  readonly client: BackendClient;
  noteAuthToken(token: string | null): void;
  release(): void;
};

type Entry = {
  client: BackendClient;
  tokens: TokenProvider[];
  subject: string | null;
};

const entries = new Map<string, Entry>();

const keyOf = (baseUrl: string): string => baseUrl.trim().replace(/\/+$/, "");

const entryFor = (
  key: string,
  options: Omit<BackendClientOptions, "baseUrl" | "getToken">,
): Entry => {
  const existing = entries.get(key);
  if (existing) return existing;
  const entry: Entry = {
    client: null as unknown as BackendClient,
    tokens: [],
    subject: null,
  };
  entry.client = new BackendClient({
    ...options,
    baseUrl: key,
    getToken: async (request) => {
      let failure: unknown = null;
      for (const provider of [...entry.tokens]) {
        try {
          const token = await provider(request);
          if (token) return token;
        } catch (error) {
          failure ??= error;
        }
      }
      if (failure !== null) throw failure;
      return null;
    },
  });
  entries.set(key, entry);
  return entry;
};

export const sharedBackendClients = (): BackendClient[] => [...entries.values()].map((entry) => entry.client);

export const leaseBackendClient = (
  options: BackendClientOptions,
): BackendClientLease => {
  const key = keyOf(options.baseUrl);
  const { baseUrl: _baseUrl, getToken, ...rest } = options;
  const entry = entryFor(key, rest);
  const token: TokenProvider = (request) => getToken(request);
  entry.tokens.push(token);
  let released = false;
  return {
    client: entry.client,
    noteAuthToken(next) {
      if (released) return;
      const subject = backendTokenSubject(next);
      if (subject === entry.subject) return;
      entry.subject = subject;
      entry.client.noteSubject(subject);
    },
    release() {
      if (released) return;
      released = true;
      entry.tokens = entry.tokens.filter((provider) => provider !== token);
      if (entry.tokens.length > 0 || entries.get(key) !== entry) return;
      entries.delete(key);
      entry.client.dispose();
    },
  };
};

export const disposeAllLeasedBackendClients = (): void => {
  for (const entry of entries.values()) {
    entry.tokens = [];
    try {
      entry.client.dispose();
    } catch {}
  }
  entries.clear();
};
