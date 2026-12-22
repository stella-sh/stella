import { CString, dlopen, FFIType as F, ptr, type Pointer } from 'bun:ffi';

const cocoa = () => {
  dlopen('/System/Library/Frameworks/AppKit.framework/AppKit', { NSApplicationLoad: { args: [], returns: F.bool } }).symbols.NSApplicationLoad();
  const { symbols: objc } = dlopen('/usr/lib/libobjc.A.dylib', {
    objc_getClass: { args: [F.cstring], returns: F.u64 },
    sel_registerName: { args: [F.cstring], returns: F.u64 },
    objc_msgSend: { args: [F.u64, F.u64, F.u64], returns: F.u64 },
  });
  const text = (value: string) => Buffer.from(`${value}\0`);
  const send = (to: bigint, message: string, value: bigint = 0n) => BigInt(objc.objc_msgSend(to, objc.sel_registerName(text(message)), value));
  const named = (name: string) => BigInt(objc.objc_getClass(text(name)));
  return { send, named };
};

/** Asks an app to quit the way its own menu does: it still offers to save. False when it is not running any more. */
export function quitApp(pid: number): boolean {
  const { send, named } = cocoa();
  const app = send(named('NSRunningApplication'), 'runningApplicationWithProcessIdentifier:', BigInt(pid));
  return app !== 0n && (send(app, 'terminate') & 0xffn) !== 0n;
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
