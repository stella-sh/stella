import { Buffer } from "node:buffer";
import { ownerKekFor, ownerKeks } from "../secret-rotation.js";

const uint = (n: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
};
const field = (s: string | Uint8Array) => {
  const bytes = typeof s === "string" ? Buffer.from(s) : s;
  return Buffer.concat([uint(bytes.length), bytes]);
};

// OpenSSH's unencrypted openssh-key-v1 format for a single Ed25519 key.
// The host and the task get independent keypairs. Only the task public key
// is installed as an authorized key; it never needs a provider account key.
const pair = async () => {
  const key = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", key.privateKey);
  if (jwk instanceof ArrayBuffer || !jwk.x || !jwk.d) throw new Error("Missing Ed25519 key material");
  const pub = Buffer.from(jwk.x, "base64url"),
    seed = Buffer.from(jwk.d, "base64url");
  const type = field("ssh-ed25519");
  const publicBlob = Buffer.concat([type, field(pub)]);
  const check = crypto.getRandomValues(new Uint8Array(4));
  const secret = Buffer.concat([check, check, type, field(pub), field(Buffer.concat([seed, pub])), field("")]);
  const padded = Buffer.concat([secret, Uint8Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, i) => i + 1)]);
  const binary = Buffer.concat([
    Buffer.from("openssh-key-v1\0"),
    field("none"),
    field("none"),
    field(""),
    uint(1),
    field(publicBlob),
    field(padded),
  ]);
  return {
    publicKey: "ssh-ed25519 " + publicBlob.toString("base64"),
    privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${binary
      .toString("base64")
      .match(/.{1,70}/g)!
      .join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
  };
};

const kek = async (env: Cloudflare.Env, tag: string) => {
  const keys = ownerKeks(env),
    raw = keys && ownerKekFor(keys, tag);
  if (!raw) throw new Error("GPU key encryption is unavailable.");
  return crypto.subtle.importKey("raw", Buffer.from(raw, "base64"), "AES-GCM", false, ["encrypt", "decrypt"]);
};
type Identity = {
  owner: string;
  ownerGeneration: string;
  conversationId: string;
  threadId: string;
  id: string;
  attempt: string;
};
const binding = (l: Identity) =>
  new TextEncoder().encode(
    JSON.stringify(["gpu-ssh", l.owner, l.ownerGeneration, l.conversationId, l.threadId, l.id, l.attempt]),
  );

export async function newKeys(env: Cloudflare.Env, l: Identity) {
  const tag = ownerKeks(env)?.current;
  if (!tag) throw new Error("GPU key encryption is unavailable.");
  const [client, host, key] = await Promise.all([pair(), pair(), kek(env, tag)]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: binding(l) },
    key,
    new TextEncoder().encode(client.privateKey),
  );
  return {
    sealed: [tag, Buffer.from(iv).toString("base64"), Buffer.from(ciphertext).toString("base64")].join("."),
    publicKey: client.publicKey,
    hostKey: host.publicKey,
    hostSecret: host.privateKey,
  };
}

export async function openKey(env: Cloudflare.Env, l: Identity, sealed: string) {
  const [tag, iv, ciphertext] = sealed.split(".");
  const key = await kek(env, tag);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: Buffer.from(iv, "base64"), additionalData: binding(l) },
    key,
    Buffer.from(ciphertext, "base64"),
  );
  return new TextDecoder().decode(plaintext);
}
