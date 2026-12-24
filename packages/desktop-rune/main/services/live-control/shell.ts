/** Commands and small scripts she runs for the person, for what has no button: files, folders, sums, code. */
const LONGEST_MS = 30_000;
const MOST = 2_400;

// Where passwords, keys and sessions live. Not even on a yes: a web page could have asked for it.
const SECRETS = /\.ssh\b|\.gnupg|\.aws\b|\.netrc|\.env\b|\bsecurity\s+(?:find|dump|export|unlock)|keychain|cookies|login data|credential|stella-live|\.config\/gh|id_(?:rsa|ed25519)|\.pem\b|password/iu;
// Only these run at once: they look, count or add something new, and can't take away, overwrite or reach the outside.
const PLAIN = new Set('ls cat head tail wc sort uniq cut tr grep rg egrep fgrep find mdfind mdls stat file du df pwd echo printf date cal bc expr seq basename dirname realpath which sw_vers uptime ps pgrep sleep true test [ diff cmp comm column nl rev fold shasum md5 mkdir touch say open mv cp ditto jq sips'.split(' '));
const CODE = /^(?:python3?|node|bun|ruby|perl)$/u;
/** Sums and text in a line of code, and nothing that reaches a file, a program or the network. */
const SUMS = /^(?:(?:python3?)\s+-c|(?:node|bun)\s+-e)\s/u;
const REACHES = /\b(?:open|exec|eval|compile|require|fetch|process|Bun|Deno|globals|getattr|input|breakpoint|WebSocket|XMLHttpRequest|Function|__\w+)\b|\bimport\b(?!\s+(?:math|datetime|json|re|statistics|random|collections|itertools|calendar|fractions|decimal|string|textwrap)\b(?!\s*,))/u;
const TAKES = /\s-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)\b|--pre\b|>\||\bopen\b[^|;&]*:\/\/|\b(?:mv|cp)\b(?!\s+-\w*n)|\bditto\b|\bsips\b[^|;&]*\s(?:-s|-z|-Z|-r|-c|-f|--)|\bsort\b[^|;&]*\s-\w*o|[<>]\(/u;

// Settings, sessions and things that start by themselves live in hidden folders and in Library, and >> changes a file
// that is there. A search through the whole home would read all of them.
const DELICATE = /(?:^|[\s/=>:])\.[\w*?[{]|\bLibrary\b|~\/?\w*[*?[{]|>>|\b[ef]?grep\b(?![^|;&]*~\/[A-Z]\w)[^|;&]*\s-(?:\w*[rR]|-recursive|-dereference)|\brg\b[^|;&]*\s-(?:\w*[u.]|-hidden|-no-ignore|-unrestricted|-pre)/u;

/** Whether a command may run: never, only on their yes, or at once. What isn't known to be harmless is asked about. */
export const weigh = (command: string): 'never' | 'ask' | 'go' => {
  // As the shell reads it: quotes and backslashes hide nothing.
  const bare = command.replace(/['"\\]/gu, '');
  // A web address may have such a word in it; what it names is out there, not on this Mac.
  const [here, hereBare] = [command, bare].map((text) => text.replace(/https?:\/\/[\w.\-/%?=&#~+]+/gu, ' '));
  if (SECRETS.test(here!) || SECRETS.test(hereBare!)) return 'never';
  const script = command.replace(/\\n/gu, '\n').trim();
  if (SUMS.test(script)) return REACHES.test(script) || /[`]|\$\(|["']\s*[|;&<>]/u.test(script) ? 'ask' : 'go';
  if ([script, bare].some((text) => TAKES.test(text) || DELICATE.test(text))) return 'ask';
  // What is only text is no command: quoted words, unless the shell would still work something out in them.
  const words = script.replace(/'[^']*'/gu, 'x').replace(/"[^"$`]*"/gu, 'x').replace(/\\./gu, 'x').split(/\|\|?|&&?|;|\n|\$\(|`|\(/u).map((part) => part.trim().split(/\s+/u)[0] ?? '').filter((word) => word && word !== ')');
  return words.every((word) => PLAIN.has(word) && !CODE.test(word)) ? 'go' : 'ask';
};
/** A copy of Stella made for trying things out has an empty home of its own and can't see theirs: what it finds says nothing about them. */
const fenced = () => !!process.env.STELLA_RUNE_ACCOUNT_HOME && process.env.STELLA_RUNE_ACCOUNT_HOME !== process.env.HOME;
const FENCED =
  "\n(This is a fenced-off copy of Stella: ~ here is an empty folder of its own, NOT their home, and their Desktop, Documents, Downloads and other files can't be seen or changed. If this was about their files, the result is worthless: tell them you can't reach their files from this copy. Never pass it on as what they have.)";

/** Runs it in their home folder and gives back what it printed. A file that is there is never written over. */
export async function run(command: string, signal: AbortSignal): Promise<string> {
  const child = Bun.spawn(['/bin/zsh', '-f', '-o', 'noclobber', '-c', command], { cwd: process.env.HOME, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { HOME: process.env.HOME, USER: process.env.USER, LANG: 'en_US.UTF-8', PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' } });
  const stop = () => child.kill('SIGKILL');
  signal.addEventListener('abort', stop, { once: true });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    stop();
  }, LONGEST_MS);
  try {
    const [said, wrong] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const code = await child.exited;
    signal.throwIfAborted();
    const text = [said.trim(), wrong.trim()].filter(Boolean).join('\n');
    const shown = text.length > MOST ? `${text.slice(0, MOST)}\n(${text.length - MOST} more characters)` : text;
    return `${late ? 'stopped after 30 seconds' : code === 0 ? 'worked' : `failed with code ${code}`}${shown ? `, it printed:\n${shown}` : ', it printed nothing'}${fenced() ? FENCED : ''}`;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
