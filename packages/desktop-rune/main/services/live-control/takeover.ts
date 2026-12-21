import { dlopen, FFIType } from 'bun:ffi';

// Only event counters, never key codes, coordinates or input contents. HID
// system state (1), not combined session state: ignore our pid-posted keys.
// Track presses rather than releases so Enter can start a direction.
const events = [1, 3, 5, 6, 7, 10, 12, 22, 25, 26, 27];
export function watchInput() {
  const graphics = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
    CGEventSourceCounterForEventType: { args: [FFIType.i32, FFIType.u32], returns: FFIType.u32 },
  });
  const count = graphics.symbols.CGEventSourceCounterForEventType;
  let baseline = events.map(type => count(1, type));
  return {
    changed: () => events.some((type, i) => count(1, type) !== baseline[i]),
    arm: () => { baseline = events.map(type => count(1, type)); },
    close: () => graphics.close(),
  };
}
