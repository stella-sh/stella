export type OpenCodeStatus = {
  installed: boolean;
  signedIn: boolean;
  models: { id: string; name: string }[];
};

export const isOpenCodeCliReference = (pick: string): boolean =>
  /^(?:opencode-cli(?:[/:]|$)|opencode\/[^/]+\/.)/iu.test(pick.trim());

export const isOpenCodeModelId = (id: unknown): id is string =>
  typeof id === "string" && id.length <= 256 &&
  /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_@][a-zA-Z0-9_.:@+/-]*$/u.test(id) &&
  !/nemotron.*free/iu.test(id);
