export const IMAGE_REF_PREFIX = "stella-r2-image:";

export const isImageRef = (data: unknown): data is string =>
  typeof data === "string" && data.startsWith(IMAGE_REF_PREFIX);

export const imageRef = (key: string): string => `${IMAGE_REF_PREFIX}${key}`;

export const imageRefKey = (data: string): string => data.slice(IMAGE_REF_PREFIX.length);
