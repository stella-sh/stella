/** Commands and small scripts she runs for the person, for what has no button: files, folders, sums, code. */
const LONGEST_MS = 30_000;
const MOST = 2_400;

// Where passwords, keys and sessions live. Not even on a yes: a web page could have asked for it.
const SECRETS = /\.ssh\b|\.gnupg|\.aws\b|\.netrc|\.env\b|\bsecurity\s+(?:find|dump|export|unlock)|keychain|cookies|login data|credential|stella-live|\.config\/gh|id_(?:rsa|ed25519)|\.pem\b|password/iu;
// Only these run at once: they look, count or add something new, and can't take away, overwrite or reach the outside.
const PLAIN = new Set('ls cat head tail wc sort uniq cut tr grep rg egrep fgrep find mdfind mdls stat file du df pwd echo printf date cal bc expr seq basename dirname realpath which sw_vers uptime ps sleep true test [ diff cmp comm column nl rev fold shasum md5 mkdir touch say open mv cp ditto jq sips'.split(' '));
const CODE = /^(?:python3?|node|bun|ruby|perl)$/u;
/** Sums and text in a line of code, and nothing that reaches a file, a program or the network. */
const SUMS = /^(?:(?:python3?)\s+-c|(?:node|bun)\s+-e)\s/u;
const REACHES = /\b(?:open|exec|eval|compile|require|fetch|process|Bun|Deno|globals|getattr|input|breakpoint|WebSocket|XMLHttpRequest|Function|__\w+)\b|\bimport\b(?!\s+(?:math|datetime|json|re|statistics|random|collections|itertools|calendar|fractions|decimal|string|textwrap)\b(?!\s*,))/u;
const TAKES = /\s-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)\b|--pre\b|>\||\bopen\b[^|;&]*:\/\/|\b(?:mv|cp)\b(?!\s+-\w*n)|\bditto\b|\bsips\b[^|;&]*\s(?:-s|-z|-Z|-r|-c|-f|--)|\bsort\b[^|;&]*\s-\w*o|[<>]\(/u;

/** Whether a command may run: never, only on their yes, or at once. What isn't known to be harmless is asked about. */
export const weigh = (command: string): 'never' | 'ask' | 'go' => {
  if (SECRETS.test(command)) return 'never';
  const script = command.replace(/\\n/gu, '\n').trim();
  if (SUMS.test(script)) return REACHES.test(script) || /[`]|\$\(|["']\s*[|;&<>]/u.test(script) ? 'ask' : 'go';
  if (TAKES.test(script)) return 'ask';
  const words = script.replace(/\\./gu, 'x').split(/\|\|?|&&?|;|\n|\$\(|`|\(/u).map((part) => part.trim().split(/\s+/u)[0] ?? '').filter((word) => word && word !== ')');
  return words.every((word) => PLAIN.has(word) && !CODE.test(word)) ? 'go' : 'ask';
};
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
    return `${late ? 'stopped after 30 seconds' : code === 0 ? 'worked' : `failed with code ${code}`}${shown ? `, it printed:\n${shown}` : ', it printed nothing'}`;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
