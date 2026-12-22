import { dlopen, FFIType as F, ptr } from 'bun:ffi';
import { ask, call, freeMemory, guid, out, release, wideAt } from './com.js';

/** The apps on this computer as the Start menu lists them: Store apps and ordinary programs alike. */
const shell32 = dlopen('shell32.dll', {
  SHGetKnownFolderItem: { args: [F.ptr, F.u32, F.ptr, F.ptr, F.ptr], returns: F.i32 },
  ShellExecuteW: { args: [F.ptr, F.ptr, F.ptr, F.ptr, F.ptr, F.i32], returns: F.ptr },
}).symbols;

const APPS_FOLDER = guid('1e87508d-89c2-42f0-8a7e-645a0f50ca58');
const ENUM_ITEMS = guid('94f60519-2850-4924-aa5a-d15e84868039');
const SHELL_ITEM = guid('43826d1e-e718-42ee-bc55-a1e261c37bfe');
const ENUM_SHELL_ITEMS = guid('70629033-e363-4a28-a567-0db78006e6d7');
const NAME = 0;
const ID = 0x8001_8001 | 0;

export type App = { name: string; id: string };
let known: App[] | null = null;

const nameOf = (item: number, kind: number): string => {
  const at = ask(item, 5, [F.i32], kind);
  const text = wideAt(at);
  if (at) freeMemory(at);
  return text;
};

export function installedApps(): App[] {
  if (known) return known;
  const apps: App[] = [];
  if (shell32.SHGetKnownFolderItem(APPS_FOLDER, 0, null, SHELL_ITEM, out.at) >= 0) {
    const folder = out.take();
    const items = ask(folder, 3, [F.ptr, F.ptr, F.ptr], null, ENUM_ITEMS, ENUM_SHELL_ITEMS);
    const one = new BigUint64Array(1);
    while (items && call(items, 3, [F.u32, F.ptr, F.ptr], 1, ptr(one), null) === 0) {
      const item = Number(one[0]);
      apps.push({ name: nameOf(item, NAME), id: nameOf(item, ID) });
      release(item);
    }
    release(items);
    release(folder);
  }
  return (known = apps.filter((app) => app.name && app.id));
}
/** Apps come and go: the next question reads the list again. */
export const forgetApps = () => void (known = null);
export const appNamed = (id: string): string | undefined => installedApps().find((app) => app.id.toLowerCase() === id.toLowerCase())?.name;

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const ALSO: Record<string, string> = { files: 'file explorer', explorer: 'file explorer', 'windows explorer': 'file explorer', cmd: 'command prompt', powershell: 'windows powershell' };
const NOT_THE_APP = /\b(?:uninstall|website|release notes|documentation|readme|help|reset|faqs?)\b/iu;

/** The app somebody means by a name: exactly that, else the shortest whose words include theirs ("chrome", "word"). */
export function closest<T extends { name: string }>(name: string, among: T[]): T | null {
  const said = plain(name).replace(/ (?:app|application|program)$/u, '');
  const wanted = ALSO[said] ?? said;
  if (!wanted) return null;
  const exact = among.find((app) => plain(app.name) === wanted);
  if (exact) return exact;
  const words = wanted.split(' ');
  return (
    among
      .filter((app) => !NOT_THE_APP.test(app.name) && words.every((word) => plain(app.name).split(' ').includes(word)))
      .sort((a, b) => a.name.length - b.name.length)[0] ?? null
  );
}

const SHOW = 1;
const wideText = (text: string) => new Uint8Array(Buffer.from(`${text}\0`, 'utf16le'));
/** Opens a Start menu entry or an https address, as double-clicking it would. */
export const launch = (what: string): boolean => Number(shell32.ShellExecuteW(null, wideText('open'), wideText(what), null, null, SHOW) ?? 0) > 32;
export const launchApp = (app: App): boolean => launch(`shell:AppsFolder\\${app.id}`);