import type { SnapshotDocument, SnapshotNode } from '@stella/node-shared/computer-use/mac-ax';
import type { LiveRect } from '@stella/contracts/desktop/live-control';
import { paintSurface } from './windows/paint.js';

/** One thing on screen the model can name by number. */
export type Control = {
  ref: string;
  role: string;
  label: string;
  frame: LiveRect;
  editable: boolean;
  focused: boolean;
  secret: boolean;
  actions: string[];
};

export type Scene = {
  snapshot: SnapshotDocument;
  app: string;
  title: string;
  text: string;
  controls: Control[];
  paint?: ReturnType<typeof paintSurface>;
  /** Whether the picture says more than the text does (a game, a canvas, a video). */
  thin: boolean;
  stamp: string;
};

const MAX_TEXT = 12_000;
const MAX_CONTROLS = 170;

const SECRET_FIELD =
  /passw(?:or)?d|passphrase|passcode|passkey|one.?time.?code|security.?code|verification.?code|recovery.?(?:key|phrase|code)|seed.?phrase|private.?key|api.?key|\b(?:pin|otp|2fa|mfa|cvv|cvc|ssn)\b|card.?number|密码|验证码|パスワード|contraseña|mot de passe|passwort|senha|парол/iu;
const SECRET_VALUE = /\b(?:sk-|gh[pousr]_|xox[baprs]-|AKIA)[\w-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:\d[ -]?){13,19}\b/u;

const ROLES: Record<string, string> = {
  AXButton: 'button',
  AXLink: 'link',
  AXTextField: 'field',
  AXTextArea: 'text area',
  AXSearchField: 'search',
  AXComboBox: 'combo',
  AXPopUpButton: 'popup',
  AXMenuButton: 'menu button',
  AXMenuItem: 'menu item',
  AXMenuBarItem: 'menu',
  AXCheckBox: 'checkbox',
  AXRadioButton: 'option',
  AXTabGroup: 'tabs',
  AXSlider: 'slider',
  AXDisclosureTriangle: 'disclosure',
  AXImage: 'image',
  AXRow: 'row',
  AXCell: 'cell',
  AXScrollArea: 'scroll area',
  AXWebArea: 'page',
  AXTable: 'table',
  AXOutline: 'list',
  AXList: 'list',
  AXIncrementor: 'stepper',
};

// Characters that could hide or reorder text (bidi controls, zero-width) never reach the model.
const HIDDEN = /[\u0000-\u001F\u007F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]+/gu;
export const clean = (value: string | null | undefined, max: number): string => {
  const text = (value ?? '').replace(HIDDEN, ' ').replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

const inside = (frame: LiveRect, area: LiveRect | null | undefined) =>
  !area ||
  (frame.x < area.x + area.width && frame.x + frame.width > area.x && frame.y < area.y + area.height && frame.y + frame.height > area.y);

const isSecret = (node: SnapshotNode): boolean =>
  node.subrole === 'AXSecureTextField' ||
  node.role === 'AXSecureTextField' ||
  SECRET_FIELD.test([node.title, node.description, node.placeholder, node.identifier].filter(Boolean).join(' '));
const isEditable = (node: SnapshotNode): boolean =>
  /^AX(?:TextField|TextArea|SearchField|ComboBox|SecureTextField)$/u.test(node.role) || (node.settable === true && node.valueType === 'string');

/** A card number's last digit follows from the rest, which tells one from an order or tracking number. */
const isCard = (said: string): boolean =>
  [...said.replace(/\D/gu, '')].reverse().reduce((sum, digit, at) => sum + (at % 2 ? [0, 2, 4, 6, 8, 1, 3, 5, 7, 9][Number(digit)]! : Number(digit)), 0) % 10 === 0;
const saysSecret = (said: string | null | undefined): boolean => {
  const found = said && SECRET_VALUE.exec(said)?.[0];
  return !!found && (!/^[\d -]+$/u.test(found) || isCard(found));
};

/**
 * Where a window shows something the text above would hide, for covering in its picture. Plain text comes without a
 * place of its own: then it is the nearest thing around it that has one.
 */
export function privatePlaces(nodes: readonly SnapshotNode[], around: LiveRect | null = null): LiveRect[] {
  return nodes.flatMap((node) => {
    const place = node.frame ?? around;
    const below = privatePlaces(node.children, place);
    if (isSecret(node) && isEditable(node) && node.frame && (node.value || /Secure/u.test(node.subrole ?? node.role))) return [node.frame, ...below];
    if (below.length || !place) return below;
    return [node.value, node.title, node.description].some(saysSecret) ? [place] : [];
  });
}

/**
 * What a window says, for the model: its controls numbered in reading order with the text around them. Fields come with
 * what is in them, except secure ones, whose contents never leave this function.
 */
export function readScene(snapshot: SnapshotDocument): Scene {
  const controls: Control[] = [];
  const lines: string[] = [];
  let size = 0;
  let full = false;
  let words = 0;
  const area = snapshot.windowFrame;

  const push = (line: string) => {
    if (full) return;
    size += line.length + 1;
    if (size > MAX_TEXT) {
      full = true;
      lines.push('(more below)');
      return;
    }
    lines.push(line);
  };

  const visit = (node: SnapshotNode, labelled: string, tabs = false) => {
    const { role, frame } = node;
    if (/^AX(?:Close|Minimize|Zoom|FullScreen)Button$/u.test(node.subrole ?? '')) return;
    const visible = !frame || (frame.width > 1 && frame.height > 1 && inside(frame, area));
    if (!visible && role !== 'AXWindow') return;
    const name = clean(node.title || node.description || node.placeholder || node.help, 110);
    const secret = isSecret(node);
    const editable = isEditable(node);
    const pressable = node.actions.some((action) => /^AX(?:Press|ShowMenu|Confirm|Pick|Increment|Open)$/u.test(action));
    const scrolls = node.actions.some((action) => action.startsWith('AXScroll'));
    const value = secret && editable ? (node.value ? '(hidden)' : '') : SECRET_VALUE.test(node.value ?? '') ? '(hidden)' : clean(node.value, editable ? 900 : 260);

    let label = name;
    if (frame && node.ref && node.enabled !== false && (editable || pressable || scrolls) && controls.length < MAX_CONTROLS && !full) {
      if (!label && !editable) label = clean(firstText(node), 90);
      const kind = node.subrole === 'AXTabButton' || (role === 'AXRadioButton' && tabs) ? 'tab' : ROLES[role] ?? role.replace(/^AX/u, '').toLowerCase();
      controls.push({ ref: node.ref, role, label, frame, editable, focused: node.focused === true, secret, actions: node.actions });
      const flags = [
        node.focused ? 'focused' : '',
        node.selected ? 'selected' : '',
        node.expanded === true ? 'open' : '',
        /CheckBox|RadioButton|Switch/u.test(role) ? (node.value === '1' ? 'on' : 'off') : '',
      ].filter(Boolean);
      const said = value && !/CheckBox|RadioButton|Switch/u.test(role) && value !== label ? ` = "${value}"` : '';
      push(`${controls.length} ${kind}${label ? ` "${label}"` : ''}${said}${flags.length ? ` (${flags.join(', ')})` : ''}`);
      words += label.length + said.length;
    } else if (role === 'AXStaticText' || role === 'AXHeading') {
      const text = value || name;
      if (text && !labelled.includes(text)) {
        push(`- ${text}`);
        words += text.length;
      }
    }
    for (const child of node.children) visit(child, label || labelled, role === 'AXTabGroup');
  };
  for (const node of snapshot.nodes) visit(node, '');

  const paint = paintSurface(snapshot.bundleId, snapshot.nodes);
  if (paint && area) {
    const { x, y, width, height } = paint.rect;
    const corner = (a: number, b: number) => '@' + Math.round(1000 * (a - area.x) / area.width) + ',' + Math.round(1000 * (b - area.y) / area.height);
    const numbered = (nodes: SnapshotNode[]) => nodes.map(n => controls.findIndex(c => c.ref === n.ref) + 1).filter(Boolean).join(', ');
    lines.push('CANVAS ' + corner(x, y) + ' to ' + corner(x + width, y + height) + ': ' + clean(paint.title, 110),
      'TOOLS ' + numbered(paint.tools) + '; COLOR SLOTS ' + numbered(paint.slots) + '; SWATCHES ' + numbered(paint.swatches));
  }
  const title = clean(snapshot.windowTitle, 120);
  const selected = clean(snapshot.selectedText, 400);
  const text = [`APP ${clean(snapshot.appName, 60)}${title ? ` · window "${title}"` : ''}`, ...lines, selected ? `SELECTED "${selected}"` : ''].filter(Boolean).join('\n');
  return {
    snapshot,
    app: snapshot.appName,
    title,
    text,
    controls,
    paint,
    thin: controls.length < 5 || (words < 60 && controls.length < 9),
    stamp: Bun.hash(text).toString(36),
  };
}

/** Adds what is in an open pop-up or menu to what the window says: numbered on from its controls, so they press the same. */
export function addPopup(scene: Scene, parts: Array<{ role: string; label: string; frame: LiveRect }>, heading = 'OPEN ON TOP OF IT (a pop-up or menu)'): void {
  const lines = parts.flatMap(({ role, label, frame }) => {
    const name = clean(label, 80);
    if (!name || scene.controls.length >= MAX_CONTROLS + 90) return [];
    scene.controls.push({ ref: '', role, label: name, frame, editable: /TextField|TextArea|SearchField/u.test(role), focused: false, secret: false, actions: [] });
    return [`${scene.controls.length} ${ROLES[role] ?? role.replace(/^AX/u, '').toLowerCase()} "${name}"`];
  });
  if (!lines.length) return;
  scene.text += `\n${heading}\n${lines.join('\n')}`;
  scene.stamp = Bun.hash(scene.text).toString(36);
}

const firstText = (node: SnapshotNode): string => {
  for (const child of node.children) {
    const own = child.title || child.description || (child.role === 'AXStaticText' ? child.value : '');
    if (own) return own;
    const below = firstText(child);
    if (below) return below;
  }
  return '';
};