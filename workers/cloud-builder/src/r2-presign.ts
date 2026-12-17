import {
  copyR2ProxyObject,
  presignR2ProxyUrl,
  R2CopyPreconditionError,
  r2ProxySigner,
  type R2ProxySigner,
} from "./r2-proxy.js";

export { R2CopyPreconditionError };

export type R2S3Signer = {
  kind?: "s3";
  accessKeyId: string;
  secretAccessKey: string;
  endpoint: string;
  bucket: string;
};

export type R2Signer = R2S3Signer | R2ProxySigner;

export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
export const EMPTY_PAYLOAD_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
/** SigV4 refuses presigned lifetimes past seven days. */
const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;
const REGION = "auto";
const SERVICE = "s3";

const encoder = new TextEncoder();

const HEX_BYTES = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0"),
);

const hex = (bytes: ArrayBuffer): string => {
  const view = new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < view.length; i += 1) out += HEX_BYTES[view[i]!]!;
  return out;
};

const sha256Hex = async (value: string): Promise<string> =>
  hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));

const hmac = async (
  key: ArrayBuffer | Uint8Array,
  data: string,
): Promise<ArrayBuffer> => {
  const imported = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return await crypto.subtle.sign("HMAC", imported, encoder.encode(data));
};

const MAX_SIGNING_KEY_CACHE = 16;
const signingCryptoKeyCache = new Map<string, Promise<CryptoKey>>();

const cachedSigningCryptoKey = (
  secretAccessKey: string,
  dateStamp: string,
): Promise<CryptoKey> => {
  const cacheKey = `${dateStamp}\0${secretAccessKey}`;
  const hit = signingCryptoKeyCache.get(cacheKey);
  if (hit) return hit;
  const promise = (async () => {
    const raw = await signingKey(secretAccessKey, dateStamp);
    return await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
  })().catch((error) => {
    signingCryptoKeyCache.delete(cacheKey);
    throw error;
  });
  if (signingCryptoKeyCache.size >= MAX_SIGNING_KEY_CACHE) {
    const oldest = signingCryptoKeyCache.keys().next().value;
    if (oldest !== undefined) signingCryptoKeyCache.delete(oldest);
  }
  signingCryptoKeyCache.set(cacheKey, promise);
  return promise;
};

/** RFC 3986 encoding, as SigV4 canonicalization wants it. */
const encodeRfc3986 = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const unsafeR2PathProjection = (value: string): string => {
  let projection = value;
  for (let depth = 0; depth <= value.length; depth += 1) {
    const decoded = projection.replace(
      /%(25|2e|2f|5c)/giu,
      (_escape, code: string) => String.fromCharCode(Number.parseInt(code, 16)),
    );
    if (decoded === projection) return projection;
    projection = decoded;
  }
  return projection;
};

const encodeR2PathSegment = (value: string, label: string): string => {
  const unsafeProjection = unsafeR2PathProjection(value);
  if (
    !value ||
    unsafeProjection === "." ||
    unsafeProjection === ".." ||
    unsafeProjection.includes("/") ||
    unsafeProjection.includes("\\")
  ) {
    throw new Error(`R2 ${label} contains an unsafe path segment.`);
  }
  try {
    return encodeRfc3986(value);
  } catch {
    throw new Error(`R2 ${label} is not valid Unicode.`);
  }
};

const MAX_ENDPOINT_CACHE = 32;
const validatedEndpointCache = new Map<
  string,
  { origin: string; encodedBucket: string }
>();

const validatedEndpointAndBucket = (
  endpointRaw: string,
  bucket: string,
): { origin: string; encodedBucket: string } => {
  const cacheKey = `${endpointRaw}\0${bucket}`;
  const hit = validatedEndpointCache.get(cacheKey);
  if (hit) return hit;
  let endpoint: URL;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    throw new Error("R2 endpoint is not a valid URL.");
  }
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== "/" ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("R2 endpoint must be an exact HTTPS origin.");
  }
  const encodedBucket = encodeR2PathSegment(bucket, "bucket");
  const entry = { origin: endpoint.origin, encodedBucket };
  if (validatedEndpointCache.size >= MAX_ENDPOINT_CACHE) {
    const oldest = validatedEndpointCache.keys().next().value;
    if (oldest !== undefined) validatedEndpointCache.delete(oldest);
  }
  validatedEndpointCache.set(cacheKey, entry);
  return entry;
};

export const r2ObjectUrl = (
  signer: Pick<R2S3Signer, "endpoint" | "bucket">,
  key: string,
): URL => {
  const { origin, encodedBucket } = validatedEndpointAndBucket(
    signer.endpoint,
    signer.bucket,
  );
  const encodedKey = key
    .split("/")
    .map((segment) => encodeR2PathSegment(segment, "key"))
    .join("/");
  const expectedPathname = `/${encodedBucket}/${encodedKey}`;
  const url = new URL(origin);
  url.pathname = expectedPathname;
  if (
    url.origin !== origin ||
    url.pathname !== expectedPathname ||
    url.search ||
    url.hash
  ) {
    throw new Error("R2 object path did not survive canonical construction.");
  }
  return url;
};

const amzDateOf = (now: number): string =>
  new Date(now)
    .toISOString()
    .replace(/[:-]|\.\d{3}/g, "")
    .replace(/Z$/, "Z");

const signingKey = async (
  secretAccessKey: string,
  dateStamp: string,
): Promise<ArrayBuffer> => {
  const kDate = await hmac(encoder.encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmac(kDate, REGION);
  const kService = await hmac(kRegion, SERVICE);
  return await hmac(kService, "aws4_request");
};

const signature = async (
  signer: R2S3Signer,
  amzDate: string,
  canonicalRequest: string,
): Promise<{ scope: string; signature: string }> => {
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const [payloadDigest, cryptoKey] = await Promise.all([
    sha256Hex(canonicalRequest),
    cachedSigningCryptoKey(signer.secretAccessKey, dateStamp),
  ]);
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    payloadDigest,
  ].join("\n");
  return {
    scope,
    signature: hex(
      await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(stringToSign)),
    ),
  };
};

/** A bucket operation, never a presigned client URL. The parameter order and
 * RFC 3986 escapes are part of the SigV4 canonical request. */
export const signR2MultipartList = (signer: R2S3Signer, prefix: string) => {
  const { origin, encodedBucket } = validatedEndpointAndBucket(signer.endpoint, signer.bucket);
  const url = new URL(`${origin}/${encodedBucket}`);
  url.search = `encoding-type=url&max-uploads=25&prefix=${encodeRfc3986(prefix)}&uploads=`;
  return signRequest(signer, url, { method: "GET", payloadHash: EMPTY_PAYLOAD_SHA256 });
};

type SignedRequest = {
  method: "PUT" | "DELETE" | "GET" | "HEAD";
  payloadHash: string;
  headers?: Record<string, string>;
  now?: number;
};

export const signR2Request = (signer: R2S3Signer, args: SignedRequest & { key: string | { listUploadsUnder: string } }) => {
  if (typeof args.key === "string") return signRequest(signer, r2ObjectUrl(signer, args.key), args);
  if (args.method !== "GET" || !args.key.listUploadsUnder) throw new Error("Invalid R2 upload listing.");
  const { origin, encodedBucket } = validatedEndpointAndBucket(signer.endpoint, signer.bucket);
  const url = new URL(`/${encodedBucket}`, origin);
  // Workspace cleanup expects the non-percent-encoded response; Drive decodes it explicitly.
  url.search = `max-uploads=32&prefix=${encodeRfc3986(args.key.listUploadsUnder)}&uploads=`;
  return signRequest(signer, url, args);
};

const signRequest = async (
  signer: R2S3Signer,
  url: URL,
  args: SignedRequest,
): Promise<{ url: string; headers: Record<string, string> }> => {
  const amzDate = amzDateOf(args.now ?? Date.now());
  const signed: Record<string, string> = {
    host: url.host,
    "x-amz-content-sha256": args.payloadHash,
    "x-amz-date": amzDate,
  };
  for (const [name, value] of Object.entries(args.headers ?? {})) {
    signed[name.toLowerCase()] = value;
  }
  const names = Object.keys(signed).sort();
  const canonicalHeaders =
    names.map((name) => `${name}:${signed[name]!.trim()}`).join("\n") + "\n";
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    args.method,
    url.pathname,
    url.search.slice(1),
    canonicalHeaders,
    signedHeaders,
    args.payloadHash,
  ].join("\n");
  const result = await signature(signer, amzDate, canonicalRequest);
  return {
    url: url.toString(),
    headers: {
      ...signed,
      authorization: `AWS4-HMAC-SHA256 Credential=${signer.accessKeyId}/${result.scope}, SignedHeaders=${signedHeaders}, Signature=${result.signature}`,
    },
  };
};

export const presignR2Url = async (
  signer: R2Signer,
  args: {
    method: "GET" | "PUT";
    key: string;
    expiresInSeconds: number;
    now?: number;
    contentDisposition?: string;
  },
): Promise<string> => {
  if (
    !Number.isSafeInteger(args.expiresInSeconds) ||
    args.expiresInSeconds < 1 ||
    args.expiresInSeconds > MAX_PRESIGN_SECONDS
  ) {
    throw new Error("Presigned R2 URL lifetime is out of range.");
  }
  if (signer.kind === "proxy") return await presignR2ProxyUrl(signer, args);
  const url = r2ObjectUrl(signer, args.key);
  const amzDate = amzDateOf(args.now ?? Date.now());
  const scope = `${amzDate.slice(0, 8)}/${REGION}/${SERVICE}/aws4_request`;
  const query: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Content-Sha256", UNSIGNED_PAYLOAD],
    ["X-Amz-Credential", `${signer.accessKeyId}/${scope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(args.expiresInSeconds)],
    ["X-Amz-SignedHeaders", "host"],
    ...(args.contentDisposition !== undefined
      ? ([["response-content-disposition", args.contentDisposition]] as Array<[string, string]>)
      : []),
  ];
  const canonicalQuery = query
    .map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
    .sort()
    .join("&");
  const canonicalRequest = [
    args.method,
    url.pathname,
    canonicalQuery,
    `host:${url.host}\n`,
    "host",
    UNSIGNED_PAYLOAD,
  ].join("\n");
  const result = await signature(signer, amzDate, canonicalRequest);
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${result.signature}`;
};

export const r2Signer = (
  env: Pick<Cloudflare.Env, "R2_ACCESS_KEY_ID" | "R2_SECRET_ACCESS_KEY" | "R2_S3_ENDPOINT">,
  bucket: string | undefined,
): R2Signer | null => {
  if (!env.R2_ACCESS_KEY_ID?.trim() || !env.R2_SECRET_ACCESS_KEY?.trim()) return r2ProxySigner(env, bucket);
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const endpoint = env.R2_S3_ENDPOINT?.trim();
  const name = bucket?.trim();
  if (!accessKeyId || !secretAccessKey || !endpoint || !name) return null;
  if (endpoint.includes("PENDING_")) return null;
  return { accessKeyId, secretAccessKey, endpoint, bucket: name };
};

export const copyR2Object = async (
  signer: R2Signer,
  args: {
    from: string;
    to: string;
    ifSourceEtagMatches?: string;
    contentType?: string;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
): Promise<void> => {
  if (signer.kind === "proxy") return await copyR2ProxyObject(signer, args);
  const source = r2ObjectUrl(signer, args.from).pathname;
  const headers: Record<string, string> = {
    "x-amz-copy-source": source,
    "x-amz-metadata-directive": args.contentType !== undefined ? "REPLACE" : "COPY",
    ...(args.contentType !== undefined ? { "content-type": args.contentType } : {}),
    ...(args.ifSourceEtagMatches ? { "x-amz-copy-source-if-match": args.ifSourceEtagMatches } : {}),
  };
  const signed = await signR2Request(signer, {
    method: "PUT",
    key: args.to,
    payloadHash: EMPTY_PAYLOAD_SHA256,
    headers,
  });
  const response = await (args.fetchImpl ?? fetch)(signed.url, {
    method: "PUT",
    headers: signed.headers,
    signal: args.signal ?? AbortSignal.timeout(60_000),
  });
  const text = await response.text().catch(() => "");
  if (response.status === 412 && args.ifSourceEtagMatches) {
    throw new R2CopyPreconditionError();
  }
  // S3 can answer a copy 200 and still report a failure in the body.
  if (!response.ok || !text.includes("CopyObjectResult")) {
    throw new Error(`R2 copy failed (${response.status}).`);
  }
};
