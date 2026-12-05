import * as Crypto from "expo-crypto";

// Hermes has no Web Crypto; @noble draws X-Wing and ML-DSA randomness from crypto.getRandomValues.
const holder = globalThis as { crypto?: Partial<Crypto> };
if (typeof holder.crypto?.getRandomValues !== "function") {
  holder.crypto = Object.assign(holder.crypto ?? {}, {
    getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
      if (array) Crypto.getRandomValues(array as unknown as Uint8Array);
      return array;
    },
  }) as Partial<Crypto>;
}
