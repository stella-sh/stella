import { CONVERSATION_IMAGES_ROOT } from "@stella/contracts/conversation-image-ref";
import { sha256Hex } from "./hash.js";

const MAX_OWNER_PREFIX_CACHE = 256;
const ownerPrefixCache = new Map<string, Promise<string>>();

export const ownerConversationImagesPrefix = (ownerId: string): Promise<string> => {
  const hit = ownerPrefixCache.get(ownerId);
  if (hit) return hit;
  const promise = sha256Hex(ownerId)
    .then((hash) => `${CONVERSATION_IMAGES_ROOT}${hash}/`)
    .catch((error) => {
      ownerPrefixCache.delete(ownerId);
      throw error;
    });
  if (ownerPrefixCache.size >= MAX_OWNER_PREFIX_CACHE) {
    const oldest = ownerPrefixCache.keys().next().value;
    if (oldest !== undefined) ownerPrefixCache.delete(oldest);
  }
  ownerPrefixCache.set(ownerId, promise);
  return promise;
};
