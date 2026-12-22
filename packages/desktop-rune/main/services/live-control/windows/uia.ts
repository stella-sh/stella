import { FFIType as F } from 'bun:ffi';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import type { SnapshotNode } from '@stella/node-shared/computer-use/mac-ax';
import { ask, call, create, out, readVariant, release, takeText, withNumbers, withText, type Com, type Value } from './com.js';

/**
 * Other apps through UI Automation. A window is read in one request that brings back everything asked for, since every
 * separate question crosses into the other app. Nodes come out under the names macOS uses, which is what the rest of
 * Live control reads.
 */
const CONNECTION_MS = 1_500;
/** Now and then a read waits out the whole connection time and then comes back in one piece; asked again it takes 30 ms. */
const QUICK_MS = 200;
const TRANSACTION_MS = 4_000;

const P = {
  runtimeId: 30000,
  bounds: 30001,
  type: 30003,
  name: 30005,
  focused: 30008,
  enabled: 30010,
  automationId: 30011,
  help: 30013,
  password: 30019,
  offscreen: 30022,
  framework: 30024,
  expands: 30028,
  invokes: 30031,
  scrolls: 30034,
  selects: 30036,
  toggles: 30041,
  hasValue: 30043,
  value: 30045,
  readOnly: 30046,
  scrollsAcross: 30057,
  scrollsDown: 30058,
  expanded: 30070,
  selected: 30079,
  toggled: 30086,
  press: 30100,
} as const;

const TYPES: Record<number, string> = {
  50000: 'AXButton',
  50002: 'AXCheckBox',
  50003: 'AXPopUpButton',
  50004: 'AXTextField',
  50005: 'AXLink',
  50006: 'AXImage',
  50007: 'AXRow',
  50008: 'AXList',
  50010: 'AXMenuBar',
  50009: 'AXMenu',
  50011: 'AXMenuItem',
  50012: 'AXProgressIndicator',
  50013: 'AXRadioButton',
  50015: 'AXSlider',
  50016: 'AXIncrementor',
  50017: 'AXStatusBar',
  50018: 'AXTabGroup',
  50019: 'AXTab',
  50020: 'AXStaticText',
  50021: 'AXToolbar',
  50023: 'AXOutline',
  50024: 'AXTreeItem',
  50025: 'AXCustom',
  50026: 'AXGroup',
  50028: 'AXTable',
  50029: 'AXRow',
  50030: 'AXDocument',
  50031: 'AXSplitButton',
  50032: 'AXWindow',
  50033: 'AXPane',
  50034: 'AXHeader',
  50035: 'AXColumnHeader',
  50036: 'AXTable',
};
const BUTTON = 50000;
const RADIO = 50013;
const EDIT = 50004;
const COMBO = 50003;
const DOCUMENT = 50030;
const ROW = 50007;
const DATA_ROW = 50029;
const TREE_ROW = 50024;
const TITLE_BAR = 50037;
const SCROLL_BAR = 50014;
/** Kinds whose value means something to a person. Others report a position in a list or an address. */
const SAYS_VALUE = new Set([EDIT, COMBO, DOCUMENT, DATA_ROW, 50012, 50015, 50016]);
const PRESSES = /^(?:click|press|jump|open|check|uncheck|select|activate|execute|switch|collapse|expand|double ?click)$/iu;

const PATTERN = { invoke: 10000, selectionItem: 10010, value: 10002, scroll: 10004, expandCollapse: 10005, toggle: 10015, text: 10014, scrollItem: 10017, legacy: 10018 };

type Automation = { uia: Com; request: Com };
let ready: Automation | null = null;
function automation(): Automation {
  if (ready) return ready;
  const uia = create('e22ad333-b25f-460c-83d0-0581107395c9', '34723aff-0c9d-49d0-9896-7ab52df8cd8a');
  if (!uia) throw new Error('UI Automation is not available');
  call(uia, 61, [F.u32], CONNECTION_MS);
  call(uia, 63, [F.u32], TRANSACTION_MS);
  const request = ask(uia, 20, []);
  for (const property of Object.values(P)) call(request, 3, [F.i32], property);
  const SUBTREE = 7;
  call(request, 7, [F.i32], SUBTREE);
  const controls = ask(uia, 18, []);
  call(request, 9, [F.ptr], controls);
  release(controls);
  return (ready = { uia, request });
}

const cached = (element: Com, property: number): Value => readVariant((at) => call(element, 12, [F.i32, F.ptr], property, at));
const words = (value: Value): string => (typeof value === 'string' ? value : '');

export type Ref = { runtimeId: number[]; frame: LiveRect | null };
export const refOf = (ref: Ref): string => JSON.stringify(ref);
export const readRef = (text: string): Ref => JSON.parse(text) as Ref;

type Budget = { nodes: number; window: LiveRect | null; listed: Set<string> };

/** Minimize, maximize and close, which each app draws for itself: closing a window is a key, never a button to press by mistake. */
const CAPTION = /^(?:minimi[sz]e|maximi[sz]e|restore|close)\b/iu;
const isCaption = (type: number, name: string, frame: LiveRect | null, { window }: Budget) =>
  type === BUTTON && !!frame && !!window && CAPTION.test(name) && frame.y < window.y + 20 && frame.height < 60 && frame.x > window.x + window.width - 190;

const listed = (id: string, budget: Budget): boolean => {
  if (id === 'null' || !id) return false;
  if (budget.listed.has(id)) return true;
  budget.listed.add(id);
  return false;
};

function readNode(element: Com, budget: Budget, row = false): SnapshotNode | null {
  if (budget.nodes <= 0) return null;
  budget.nodes--;
  const runtimeId = cached(element, P.runtimeId);
  const id = `${runtimeId}`;
  if (listed(id, budget)) return null;
  const type = Number(cached(element, P.type));
  if (type === TITLE_BAR || type === SCROLL_BAR) return null;
  const hidden = cached(element, P.offscreen) === true;
  const children: SnapshotNode[] = [];
  const list = ask(element, 19, []);
  if (list) {
    out.take();
    call(list, 3, [F.ptr], out.at);
    const count = out.int();
    out.take();
    for (let i = 0; i < count && budget.nodes > 0; i++) {
      const child = ask(list, 4, [F.i32], i);
      if (!child) continue;
      const read = readNode(child, budget, row || type === ROW || type === DATA_ROW);
      if (read) children.push(read);
      release(child);
    }
    release(list);
  }
  // A list that is scrolled away says so, and so do its rows; a few frameworks say it of a box whose contents show.
  if (hidden && !children.length) return null;

  const name = words(cached(element, P.name));
  const bounds = cached(element, P.bounds);
  const [x, y, width, height] = Array.isArray(bounds) ? bounds : [];
  const frame = !hidden && width && height ? { x: x!, y: y!, width, height } : null;
  if ((!frame && !children.length) || isCaption(type, name, frame, budget)) return null;
  const secret = cached(element, P.password) === true;
  const readOnly = cached(element, P.readOnly) !== false;
  const hasValue = cached(element, P.hasValue) === true;
  const focused = cached(element, P.focused) === true;
  // The columns of a list call themselves fields, but nothing can be typed there until one is being renamed.
  const column = row && type === EDIT && !focused;
  const editable = !secret && !column && ((type === EDIT || type === COMBO || type === DOCUMENT) && hasValue ? !readOnly : false);
  const toggled = cached(element, P.toggles) === true ? Number(cached(element, P.toggled)) : null;
  const expands = cached(element, P.expands) === true ? Number(cached(element, P.expanded)) : null;
  const LEAF = 3;
  const actions: string[] = [];
  if (secret || cached(element, P.invokes) === true || toggled !== null || cached(element, P.selects) === true || (expands !== null && expands !== LEAF) || PRESSES.test(words(cached(element, P.press)))) actions.push('AXPress');
  if (cached(element, P.scrolls) === true && (cached(element, P.scrollsDown) === true || cached(element, P.scrollsAcross) === true)) actions.push('AXScrollDownByPage');
  const isOn = toggled === 1 || (type === RADIO && cached(element, P.selected) === true);
  const role = secret ? 'AXSecureTextField' : type === DOCUMENT ? (editable ? 'AXTextArea' : 'AXWebArea') : type === COMBO && editable ? 'AXComboBox' : column ? 'AXStaticText' : type === BUTTON && toggled !== null ? 'AXSwitch' : (TYPES[type] ?? 'AXGroup');
  // What is typed in a secret field is never asked for, only whether it is one.
  const value = secret || !hasValue || !SAYS_VALUE.has(type) || (type === DOCUMENT && !editable) ? null : words(cached(element, P.value));
  return {
    ref: Array.isArray(runtimeId) && runtimeId.length ? refOf({ runtimeId, frame }) : null,
    role,
    title: role === 'AXStaticText' ? null : name || null,
    description: null,
    value: toggled !== null || type === RADIO ? (isOn ? '1' : '0') : value || (role === 'AXStaticText' && name) || null,
    valueType: 'string',
    settable: editable && !secret,
    help: words(cached(element, P.help)) || null,
    identifier: words(cached(element, P.automationId)) || null,
    enabled: cached(element, P.enabled) !== false,
    focused,
    selected: cached(element, P.selected) === true,
    expanded: expands === null || expands === LEAF ? null : expands === 1,
    frame,
    actions,
    children,
  };
}

/** Windows that take longer than that every time. */
const slow = new Set<number>();
function rootWithin(hwnd: number): Com {
  const { uia, request } = automation();
  if (!slow.has(hwnd)) {
    call(uia, 61, [F.u32], QUICK_MS);
    const started = performance.now();
    const root = ask(uia, 10, [F.ptr, F.ptr], hwnd, request);
    call(uia, 61, [F.u32], CONNECTION_MS);
    if (root && performance.now() - started < QUICK_MS) return root;
    release(root);
  }
  const started = performance.now();
  const root = ask(uia, 10, [F.ptr, F.ptr], hwnd, request);
  const took = performance.now() - started;
  if (took > QUICK_MS && took < CONNECTION_MS) slow.add(hwnd);
  return root;
}

/** Null when the window would not say what is in it, which is not the same as there being nothing. */
export function readWindow(hwnd: number, limit: number, window: LiveRect | null, listed: Set<string>): SnapshotNode[] | null {
  const root = rootWithin(hwnd);
  if (!root) return null;
  try {
    const node = readNode(root, { nodes: limit, window, listed });
    return node ? [node] : [];
  } finally {
    release(root);
  }
}

const pattern = (element: Com, id: number): Com => ask(element, 16, [F.i32], id);
const property = (element: Com, id: number): Value => readVariant((at) => call(element, 10, [F.i32, F.ptr], id, at));
const isSecret = (element: Com) => property(element, P.password) !== false;

function focusedElement(): Com {
  return ask(automation().uia, 8, []);
}
/** What the person has selected, when the field it is in isn't a secret one. */
export function selection(pid: number): string | null {
  const element = focusedElement();
  if (!element) return null;
  try {
    out.take();
    call(element, 20, [F.ptr], out.at);
    const owner = out.int();
    out.take();
    if (owner !== pid || isSecret(element)) return null;
    return textOf(element, 400, true);
  } finally {
    release(element);
  }
}

function textOf(element: Com, limit: number, selected: boolean): string | null {
  const text = pattern(element, PATTERN.text);
  if (!text) return null;
  let range = 0;
  if (selected) {
    const ranges = ask(text, 5, []);
    range = ranges ? ask(ranges, 4, [F.i32], 0) : 0;
    release(ranges);
  } else range = ask(text, 7, []);
  const words = range ? takeText(ask(range, 12, [F.i32], limit)) : null;
  release(range);
  release(text);
  return words || null;
}

/** The element a snapshot named, found again in the window as it is now. */
export function find(hwnds: number[], ref: Ref): Com {
  for (const hwnd of hwnds) {
    const found = findIn(hwnd, ref);
    if (found) return found;
  }
  return 0;
}
function findIn(hwnd: number, ref: Ref): Com {
  const { uia } = automation();
  const root = ask(uia, 6, [F.ptr], hwnd);
  if (!root) return 0;
  try {
    const condition = withNumbers(ref.runtimeId, (at) => ask(uia, 23, [F.i32, F.ptr], P.runtimeId, at));
    const SUBTREE = 7;
    const found = condition ? ask(root, 5, [F.i32, F.ptr], SUBTREE, condition) : 0;
    release(condition);
    return found;
  } finally {
    release(root);
  }
}

export const frameNow = (element: Com): LiveRect | null => {
  const bounds = property(element, P.bounds);
  const [x, y, width, height] = Array.isArray(bounds) ? bounds : [];
  return width && height ? { x: x!, y: y!, width, height } : null;
};

const using = (element: Com, id: number, use: (it: Com) => number): boolean => {
  const it = pattern(element, id);
  if (!it) return false;
  const result = use(it);
  release(it);
  return result >= 0;
};

/** Presses a control the way a screen reader does, without the mouse. False when it has no such thing. */
export function press(element: Com): boolean {
  if (using(element, PATTERN.invoke, (it) => call(it, 3, []))) return true;
  if (using(element, PATTERN.toggle, (it) => call(it, 3, []))) return true;
  if (using(element, PATTERN.selectionItem, (it) => call(it, 3, []))) return true;
  return using(element, PATTERN.expandCollapse, (it) => {
    out.take();
    call(it, 5, [F.ptr], out.at);
    const open = out.int() === 1;
    out.take();
    return call(it, open ? 4 : 3, []);
  });
}
export const isRow = (element: Com): boolean => {
  const type = Number(property(element, P.type));
  return type === ROW || type === DATA_ROW || type === TREE_ROW;
};
export const isEditable = (element: Com): boolean => {
  const type = Number(property(element, P.type));
  return type === EDIT || ((type === DOCUMENT || type === COMBO) && property(element, P.readOnly) === false);
};
export const focus = (element: Com): boolean => call(element, 3, []) >= 0;
export const isFocused = (element: Com): boolean => property(element, P.focused) === true;
export const intoView = (element: Com): boolean => using(element, PATTERN.scrollItem, (it) => call(it, 3, []));
/** Puts text in a field in one go, and says whether the field took it. */
export function setValue(element: Com, text: string): boolean {
  if (isSecret(element)) return false;
  const set = using(element, PATTERN.value, (it) => withText(text, (bstr) => call(it, 3, [F.ptr], bstr)));
  return set && words(property(element, P.value)).replace(/\r\n?/gu, '\n').trimEnd() === text.trimEnd();
}
export const secretFocused = (): boolean => {
  const element = focusedElement();
  if (!element) return false;
  const secret = property(element, P.password) === true;
  release(element);
  return secret;
};

const UNCHANGED = 2;
const LARGE = { back: 0, on: 3 };
export function scroll(element: Com, direction: 'up' | 'down' | 'left' | 'right', pages: number): boolean {
  return using(element, PATTERN.scroll, (it) => {
    const way = direction === 'up' || direction === 'left' ? LARGE.back : LARGE.on;
    const across = direction === 'left' || direction === 'right';
    let result = 0;
    for (let i = 0; i < pages && result >= 0; i++) result = call(it, 3, [F.i32, F.i32], across ? way : UNCHANGED, across ? UNCHANGED : way);
    return result;
  });
}
