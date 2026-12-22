import { CFunction, dlopen, FFIType as F, ptr, read, type Pointer } from 'bun:ffi';

/**
 * COM from Bun: just enough to call UI Automation and the shell. An interface is a pointer to a table of functions, so a
 * method is its place in that table and its argument types.
 */
export type Com = number;

const ole32 = dlopen('ole32.dll', {
  CoInitializeEx: { args: [F.ptr, F.u32], returns: F.i32 },
  CoCreateInstance: { args: [F.ptr, F.ptr, F.u32, F.ptr, F.ptr], returns: F.i32 },
  CoTaskMemFree: { args: [F.ptr], returns: F.void },
}).symbols;
const oleaut32 = dlopen('oleaut32.dll', {
  VariantClear: { args: [F.ptr], returns: F.i32 },
  SysAllocStringLen: { args: [F.ptr, F.u32], returns: F.ptr },
  SysFreeString: { args: [F.ptr], returns: F.void },
  SafeArrayGetUBound: { args: [F.ptr, F.u32, F.ptr], returns: F.i32 },
  SafeArrayAccessData: { args: [F.ptr, F.ptr], returns: F.i32 },
  SafeArrayUnaccessData: { args: [F.ptr], returns: F.i32 },
  SafeArrayDestroy: { args: [F.ptr], returns: F.i32 },
  SafeArrayCreateVector: { args: [F.u16, F.i32, F.u32], returns: F.ptr },
}).symbols;

const ntdll = dlopen('ntdll.dll', { RtlMoveMemory: { args: [F.ptr, F.ptr, F.u64], returns: F.void } }).symbols;
/** A copy of memory another library owns. Never a view of it: Bun would free that when it collects the view. */
export function bytesAt(at: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  if (at && length) ntdll.RtlMoveMemory(bytes, at as Pointer, length);
  return bytes;
}

const MULTITHREADED = 0;
const APARTMENT = 2;
export const startCom = (kind: 'multithreaded' | 'apartment') => void ole32.CoInitializeEx(null, kind === 'multithreaded' ? MULTITHREADED : APARTMENT);

export const guid = (text: string): Uint8Array => {
  const hex = text.replace(/[{}-]/gu, '');
  const bytes = Uint8Array.from(hex.match(/../gu)!, (pair) => parseInt(pair, 16));
  // The first three groups are little-endian numbers.
  return Uint8Array.from([3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15], (i) => bytes[i]!);
};
export const wide = (text: string): Uint8Array => new Uint8Array(Buffer.from(`${text}\0`, 'utf16le'));

/** One out-parameter's worth of memory, read as a pointer. */
const cell = new BigUint64Array(1);
const cellAt = ptr(cell);
export const out = { at: cellAt, take: (): Com => { const value = Number(cell[0]); cell[0] = 0n; return value; }, int: (): number => Number(BigInt.asIntN(32, cell[0]!)) };

type Arg = (typeof F)[keyof typeof F];
type Given = number | bigint | Uint8Array | null;
type Call = (...args: Given[]) => number;
const calls = new Map<string, Call>();

/** Calls method `slot` of `self`. Methods are found once per address: two objects may answer with different tables. */
export function call(self: Com, slot: number, types: Arg[], ...args: Given[]): number {
  const at = read.ptr(read.ptr(self as Pointer, 0) as Pointer, slot * 8);
  const key = `${at}`;
  let method = calls.get(key);
  if (!method) {
    method = CFunction({ ptr: at as Pointer, args: [F.ptr, ...types], returns: F.i32 }) as unknown as Call;
    calls.set(key, method);
  }
  return method(self, ...args);
}
/** The same, for the methods that answer with one interface. */
export function ask(self: Com, slot: number, types: Arg[], ...args: Given[]): Com {
  cell[0] = 0n;
  const result = call(self, slot, [...types, F.ptr], ...args, cellAt);
  return result < 0 ? 0 : out.take();
}
export const release = (self: Com): void => {
  if (self) call(self, 2, []);
};
export function create(classId: string, interfaceId: string): Com {
  cell[0] = 0n;
  const INPROC = 1;
  const result = ole32.CoCreateInstance(guid(classId), null, INPROC, guid(interfaceId), cellAt);
  return result < 0 ? 0 : out.take();
}
export const freeMemory = (at: number): void => ole32.CoTaskMemFree(at as Pointer);

/** Text at an address, up to its terminator. */
export function wideAt(at: number, length?: number): string {
  if (!at) return '';
  let units = length ?? 0;
  if (length === undefined) while (units < 32_768 && read.u16(at as Pointer, units * 2)) units++;
  return units ? Buffer.from(bytesAt(at, units * 2).buffer).toString('utf16le') : '';
}

/** A BSTR handed to a callee for the length of one call. */
export function withText<T>(text: string, use: (bstr: Pointer) => T): T {
  const units = Buffer.from(text, 'utf16le');
  const bstr = oleaut32.SysAllocStringLen(units.length ? units : null, text.length) as Pointer;
  try {
    return use(bstr);
  } finally {
    oleaut32.SysFreeString(bstr);
  }
}
/** A BSTR a callee gave away: read, then freed. */
export function takeText(bstr: number): string {
  if (!bstr) return '';
  const text = wideAt(bstr, read.u32((bstr - 4) as Pointer, 0) / 2);
  oleaut32.SysFreeString(bstr as Pointer);
  return text;
}

// ---- VARIANT ----

const VARIANT = 24;
const I4 = 3;
const R8 = 5;
const BSTR = 8;
const BOOL = 11;
const ARRAY = 0x2000;
const variant = new DataView(new ArrayBuffer(VARIANT));
const variantAt = ptr(variant);

export type Value = string | number | boolean | number[] | null;

/** Reads what `fill` put in a VARIANT and lets go of it. */
export function readVariant(fill: (at: Pointer) => number): Value {
  variant.setBigUint64(0, 0n);
  variant.setBigUint64(8, 0n);
  if (fill(variantAt) < 0) return null;
  const type = variant.getUint16(0, true);
  if (type === I4) return variant.getInt32(8, true);
  if (type === BOOL) return variant.getInt16(8, true) !== 0;
  if (type === R8) return variant.getFloat64(8, true);
  let value: Value = null;
  if (type === BSTR) {
    const bstr = Number(variant.getBigUint64(8, true));
    value = bstr ? wideAt(bstr, read.u32((bstr - 4) as Pointer, 0) / 2) : '';
  } else if (type === (ARRAY | I4)) value = arrayAt(Number(variant.getBigUint64(8, true)), (at, i) => read.i32(at, i * 4));
  else if (type === (ARRAY | R8)) value = arrayAt(Number(variant.getBigUint64(8, true)), (at, i) => read.f64(at, i * 8));
  oleaut32.VariantClear(variantAt);
  return value;
}

function arrayAt(array: number, item: (at: Pointer, index: number) => number): number[] {
  if (!array) return [];
  const bound = new Int32Array(1);
  const data = new BigUint64Array(1);
  if (oleaut32.SafeArrayGetUBound(array as Pointer, 1, ptr(bound)) < 0 || oleaut32.SafeArrayAccessData(array as Pointer, ptr(data)) < 0) return [];
  const at = Number(data[0]) as Pointer;
  const items = Array.from({ length: bound[0]! + 1 }, (_, i) => item(at, i));
  oleaut32.SafeArrayUnaccessData(array as Pointer);
  return items;
}

/** A VARIANT holding a list of numbers, for the length of one call. Windows passes one by address on x64 and arm64. */
export function withNumbers<T>(numbers: number[], use: (at: Pointer) => T): T {
  const array = oleaut32.SafeArrayCreateVector(I4, 0, numbers.length)!;
  const data = new BigUint64Array(1);
  oleaut32.SafeArrayAccessData(array, ptr(data));
  if (numbers.length) ntdll.RtlMoveMemory(Number(data[0]) as Pointer, Int32Array.from(numbers), numbers.length * 4);
  oleaut32.SafeArrayUnaccessData(array);
  const held = new DataView(new ArrayBuffer(VARIANT));
  held.setUint16(0, ARRAY | I4, true);
  held.setBigUint64(8, BigInt(array), true);
  try {
    return use(ptr(held));
  } finally {
    oleaut32.SafeArrayDestroy(array);
  }
}