import { CString, dlopen, FFIType as F, ptr, type Pointer } from 'bun:ffi';

const cocoa = () => {
  dlopen('/System/Library/Frameworks/AppKit.framework/AppKit', { NSApplicationLoad: { args: [], returns: F.bool } }).symbols.NSApplicationLoad();
  const { symbols: objc } = dlopen('/usr/lib/libobjc.A.dylib', {
    objc_getClass: { args: [F.cstring], returns: F.u64 },
    sel_registerName: { args: [F.cstring], returns: F.u64 },
    objc_msgSend: { args: [F.u64, F.u64, F.u64], returns: F.u64 },
  });
  const two3 = dlopen('/usr/lib/libobjc.A.dylib', { objc_msgSend: { args: [F.u64, F.u64, F.u64, F.u64], returns: F.u64 } }).symbols.objc_msgSend;
  const text = (value: string) => Buffer.from(`${value}\0`);
  const send = (to: bigint, message: string, value: bigint = 0n) => BigInt(objc.objc_msgSend(to, objc.sel_registerName(text(message)), value));
  const named = (name: string) => BigInt(objc.objc_getClass(text(name)));
  const put = (to: bigint, message: string, one: bigint, two: bigint) => BigInt(two3(to, objc.sel_registerName(text(message)), one, two));
  const word = (value: string) => send(named('NSString'), 'stringWithUTF8String:', BigInt(ptr(text(value))));
  return { send, named, put, word };
};

/** Asks an app to quit the way its own menu does: it still offers to save. False when it is not running any more. */
export function quitApp(pid: number): boolean {
  const { send, named } = cocoa();
  const app = send(named('NSRunningApplication'), 'runningApplicationWithProcessIdentifier:', BigInt(pid));
  return app !== 0n && (send(app, 'terminate') & 0xffn) !== 0n;
}

// A picture made of shapes and words alone: nothing in it may load a file or an address, or run.
const REACHES = /<(?:image|script|foreignObject|iframe|!ENTITY|!DOCTYPE|\?xml-stylesheet)|\bhref=["'](?!#)|url\((?!\s*["']?#)|@import|\son\w+=/iu;

/** Puts a picture written as SVG on the clipboard. Gives back what puts the person's own things there again, or why it could not. */
export function lendClipboard(svg: string): (() => void) | string {
  if (REACHES.test(svg)) return 'not done: only shapes, paths, gradients and text can be in it, nothing loaded from elsewhere';
  const { send, named, put, word } = cocoa();
  const source = Buffer.from(/\sxmlns=/u.test(svg) ? svg : svg.replace(/^<svg/iu, '<svg xmlns="http://www.w3.org/2000/svg"'));
  const drawn = send(send(named('NSImage'), 'alloc'), 'initWithData:', put(named('NSData'), 'dataWithBytes:length:', BigInt(ptr(source)), BigInt(source.length)));
  const bitmap = drawn && send(drawn, 'TIFFRepresentation');
  // 4 is PNG.
  const picture = bitmap && put(send(named('NSBitmapImageRep'), 'imageRepWithData:', bitmap), 'representationUsingType:properties:', 4n, send(named('NSDictionary'), 'dictionary'));
  if (drawn) send(drawn, 'release');
  if (!picture) return 'not done: that SVG could not be drawn. Check that it is whole and well formed';
  const board = send(named('NSPasteboard'), 'generalPasteboard');
  const make = (name: string) => send(send(named(name), 'alloc'), 'init');
  // What was there stops being readable once something new is: copies are kept.
  const kept = make('NSMutableArray');
  const items = send(board, 'pasteboardItems');
  for (let i = 0n; items && i < send(items, 'count'); i++) {
    const item = send(items, 'objectAtIndex:', i);
    const copy = make('NSPasteboardItem');
    const types = send(item, 'types');
    for (let t = 0n; t < send(types, 'count'); t++) {
      const type = send(types, 'objectAtIndex:', t);
      const data = send(item, 'dataForType:', type);
      if (data) put(copy, 'setData:forType:', data, type);
    }
    send(kept, 'addObject:', copy);
    send(copy, 'release');
  }
  send(board, 'clearContents');
  put(board, 'setData:forType:', picture, word('public.png'));
  // Clipboard managers leave alone what says it is only passing through.
  put(board, 'setData:forType:', send(named('NSData'), 'data'), word('org.nspasteboard.TransientType'));
  const mine = send(board, 'changeCount');
  return () => {
    // They copied something meanwhile: that stays.
    if (send(board, 'changeCount') === mine) {
      send(board, 'clearContents');
      if (send(kept, 'count')) send(board, 'writeObjects:', kept);
    }
    send(kept, 'release');
  };
}

/** Brings one running app forward. By name, another copy of it could come instead. */
export function bringUp(pid: number): void {
  const { send, named } = cocoa();
  const app = send(named('NSRunningApplication'), 'runningApplicationWithProcessIdentifier:', BigInt(pid));
  // 3 is all its windows, over whatever app is active.
  if (app) send(app, 'activateWithOptions:', 3n);
}

/** The app web pages open in, as a path. */
export function defaultBrowser(): string | null {
  const { send, named } = cocoa();
  const address = Buffer.from('https://stella.sh\0');
  const string = send(named('NSString'), 'stringWithUTF8String:', BigInt(ptr(address)));
  const app = send(send(named('NSWorkspace'), 'sharedWorkspace'), 'URLForApplicationToOpenURL:', send(named('NSURL'), 'URLWithString:', string));
  const path = app && send(send(app, 'path'), 'UTF8String');
  return path ? new CString(Number(path) as Pointer).toString() : null;
}
