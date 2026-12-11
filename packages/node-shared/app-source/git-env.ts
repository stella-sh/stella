/**
 * Git config every git Stella runs for itself carries, so it can never stop to ask someone for credentials.
 * `GIT_TERMINAL_PROMPT=0` only stops git reading from a terminal. Windows' PortableGit names a credential helper
 * in its own system config (`credential.helper=helper-selector`), and the selector opens a
 * "CredentialHelperSelector" window for every lookup. Git Credential Manager signs in through a window, and
 * `GIT_ASKPASS`/`SSH_ASKPASS` (Git Bash exports `git-askpass.exe`) open a password dialog. Any of them pops up
 * over the person's screen whenever a remote answers 401, and the fetch waits on it.
 * So Stella's git uses no credential helper at all (an empty `credential.helper` resets the list the system and
 * global config built), runs no askpass program (`core.askPass` empty, so git doesn't fall back to
 * `SSH_ASKPASS` either), and tells GCM never to be interactive in case one is still reached. Stella's remotes
 * authenticate with a token in `http.extraHeader`, so a 401 now fails at once with git's own error.
 * The old `'key=value'` quoting works on every git version.
 */
const NON_INTERACTIVE_GIT_CONFIG = [
  "credential.helper=",
  "credential.interactive=never",
  "core.askPass=",
] as const;

const quoteGitConfigParameter = (entry: string) => `'${entry.replace(/'/g, `'\\''`)}'`;

/**
 * Environment overrides for a git Stella runs for itself, given the environment it would otherwise get
 * (`base`, `process.env` and the caller's own variables). Any `GIT_CONFIG_PARAMETERS` already there is kept,
 * with these entries after it so they win; config through `GIT_CONFIG_COUNT` (Stella's token headers) is
 * unaffected, git reads both.
 */
export const nonInteractiveGitEnv = (base: NodeJS.ProcessEnv = process.env): Record<string, string> => {
  const inherited = base.GIT_CONFIG_PARAMETERS?.trim();
  const ours = NON_INTERACTIVE_GIT_CONFIG.map(quoteGitConfigParameter).join(" ");
  return {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_PARAMETERS: inherited ? `${inherited} ${ours}` : ours,
  };
};
