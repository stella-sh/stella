#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const stripJsonc = (text) => {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next;
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (char === "/" && next === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else {
      out += char;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
};

const readConfig = (worker) =>
  JSON.parse(stripJsonc(fs.readFileSync(path.join(root, "workers", worker, "wrangler.jsonc"), "utf8")));

const envConfig = (config, env) => {
  if (!env) return config;
  const named = config.env?.[env];
  if (!named) throw new Error(`No "${env}" environment in this Wrangler config.`);
  return named;
};

const PRODUCTION_FORBIDDEN_VARS = [
  "STELLA_TEST_ACCOUNTS",
  "STELLA_LOCAL_DEV_ORIGINS",
  "PREVIEW_BACKEND_HOST_SUFFIX",
  "ENABLE_DEV_ACCEPTANCE_PROBES",
  "STELLA_PLAINTEXT_STORAGE",
];

const SHARED_ACROSS_ENVS = new Set(["r2:stella-canvas-shares"]);

const resourceIds = (config) => {
  const ids = new Map();
  for (const bucket of config.r2_buckets ?? []) ids.set(`r2:${bucket.bucket_name}`, bucket.binding);
  for (const db of config.d1_databases ?? []) ids.set(`d1:${db.database_id}`, db.binding);
  for (const kv of config.kv_namespaces ?? []) ids.set(`kv:${kv.id}`, kv.binding);
  for (const producer of config.queues?.producers ?? []) ids.set(`queue:${producer.queue}`, producer.binding);
  for (const consumer of config.queues?.consumers ?? []) {
    ids.set(`queue:${consumer.queue}`, "consumer");
    if (consumer.dead_letter_queue) ids.set(`queue:${consumer.dead_letter_queue}`, "dead letter");
  }
  return ids;
};

const HYBRID_PUBLIC_KEY_CHARS = Math.ceil((1377 * 4) / 3);

const CLOUDFLARE_TEXT_VAR_MAX_BYTES = 5120;

const jwksParts = (vars) =>
  Object.entries(vars)
    .filter(([name]) => name === "CAPABILITY_JWKS" || /^CAPABILITY_JWKS_[A-Z0-9_]+$/u.test(name))
    .sort(([left], [right]) => (left === "CAPABILITY_JWKS" ? -1 : right === "CAPABILITY_JWKS" ? 1 : left < right ? -1 : 1));

const parseJwks = (parts) => {
  const problems = [];
  const keys = [];
  if (!parts.some(([name]) => name === "CAPABILITY_JWKS")) problems.push("CAPABILITY_JWKS is missing.");
  for (const [name, raw] of parts) {
    if (typeof raw !== "string") {
      problems.push(`${name} is not a string.`);
      continue;
    }
    if (Buffer.byteLength(raw) > CLOUDFLARE_TEXT_VAR_MAX_BYTES) {
      problems.push(`${name} is ${Buffer.byteLength(raw)} bytes; Cloudflare refuses text vars over ${CLOUDFLARE_TEXT_VAR_MAX_BYTES}. Move keys into another CAPABILITY_JWKS_<NAME> var.`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { kids: [], hybridKids: [], enforced: [], problems: [...problems, `${name} is not valid JSON.`] };
    }
    if (!Array.isArray(parsed?.keys)) problems.push(`${name} has no "keys" array.`);
    else keys.push(...parsed.keys);
  }
  if (keys.length === 0) problems.push("CAPABILITY_JWKS has no keys, so every capability would be refused.");
  const hybridKids = [];
  const enforced = [];
  for (const key of keys) {
    const jwk = key?.jwk ?? {};
    const name = JSON.stringify(key?.kid);
    if (typeof key?.kid !== "string" || key.issuer !== "stella-cloud-builder") {
      problems.push(`CAPABILITY_JWKS key ${name} is not a key from stella-cloud-builder.`);
    } else if (jwk.kty === "AKP") {
      if (
        jwk.alg !== "ES256+ML-DSA-44" ||
        typeof jwk.pub !== "string" ||
        !/^[A-Za-z0-9_-]+$/u.test(jwk.pub) ||
        jwk.pub.length !== HYBRID_PUBLIC_KEY_CHARS
      ) {
        problems.push(`CAPABILITY_JWKS key ${name} is not an ES256+ML-DSA-44 public key.`);
      }
      if (key.staged !== undefined && typeof key.staged !== "boolean") {
        problems.push(`CAPABILITY_JWKS key ${name} has a non-boolean "staged".`);
      }
      hybridKids.push(key.kid);
      if (key.staged !== true) enforced.push(key.kid);
    } else if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
      problems.push(`CAPABILITY_JWKS key ${name} is neither a P-256 nor an ES256+ML-DSA-44 public key.`);
    }
    if ("d" in jwk || "priv" in jwk) problems.push(`CAPABILITY_JWKS key ${name} contains a private key.`);
  }
  const kids = keys.map((key) => key?.kid);
  if (new Set(kids).size !== kids.length) problems.push("CAPABILITY_JWKS and its CAPABILITY_JWKS_* parts list a kid twice.");
  return { kids, hybridKids, enforced, problems };
};

// Cloudflare never lets an applied storage tag change or be reused, so a wrong v19 in any environment can't be repaired.
const D1_REPLICA_READER_MIGRATION = { tag: "v19", new_sqlite_classes: ["D1ReplicaReader"] };

const d1ReplicaReaderProblems = (config) => {
  const { tag, new_sqlite_classes: [klass] } = D1_REPLICA_READER_MIGRATION;
  const exported = fs.readFileSync(path.join(root, "workers/cloud-builder/src/index.ts"), "utf8").includes(klass);
  return Object.entries({ dev: config, preview: config.previews, ...config.env }).flatMap(([name, target]) => {
    const migrations = target?.migrations ?? config.migrations ?? [];
    const tagged = migrations.filter((migration) => migration.tag === tag);
    const bound = target?.durable_objects?.bindings?.some((b) => b.name === "D1_REPLICA_READERS" && b.class_name === klass && !b.script_name);
    return [
      ...(tagged.length === 1 && isDeepStrictEqual(tagged[0], D1_REPLICA_READER_MIGRATION)
        ? []
        : [`${name}: migration ${tag} must appear once and be exactly ${JSON.stringify(D1_REPLICA_READER_MIGRATION)}; found ${JSON.stringify(tagged)}. Give any other class the next free tag.`]),
      ...(migrations.some((migration) => migration.tag !== tag && JSON.stringify(migration).includes(`"${klass}"`))
        ? [`${name}: only migration ${tag} may name ${klass}.`]
        : []),
      ...(bound && exported ? [] : [`${name}: keep the D1_REPLICA_READERS binding to ${klass}, and its export.`]),
    ];
  });
};

/** Helper histories and event shelves live in the small owner-stores Worker. Each environment's cloud builder must reach
 * its own one, and both must read and write the same bucket. */
const OWNER_STORES = [["HISTORY_STORES", "ThreadHistory"], ["SHELF_STORES", "EventShelf"], ["DRIVE_STORES", "DriveCatalog"]];
const ownerStoresProblems = () => {
  const builder = readConfig("cloud-builder");
  const stores = readConfig("owner-stores");
  const bucket = (target, name) => target?.r2_buckets?.find((b) => b.binding === name)?.bucket_name;
  return [["dev", builder, stores], ["preview", builder.previews, stores.env.preview], ...Object.keys(builder.env).map((name) => [name, builder.env[name], stores.env[name]])]
    .flatMap(([name, from, to]) => [
      ...OWNER_STORES.flatMap(([binding, klass]) => [
        ...(to && from.durable_objects.bindings.some((b) => b.name === binding && b.class_name === klass && b.script_name === to.name)
          ? [] : [`${name}: cloud-builder must bind ${binding} to ${klass} in ${to?.name ?? "its own owner-stores Worker"}.`]),
        ...(to?.durable_objects?.bindings?.some((b) => b.name === binding && b.class_name === klass && !b.script_name)
          ? [] : [`${name}: owner-stores must keep ${binding} and its class ${klass}. It holds user data.`]),
      ]),
      ...["CONVERSATION_ARCHIVE", "DRIVE"].flatMap((each) =>
        to && bucket(from, each) === bucket(to, each) ? [] : [`${name}: owner-stores and cloud-builder must share one ${each} bucket.`]),
      ...(to?.workers_dev === false && !to.routes ? [] : [`${name}: owner-stores must have no public address.`]),
    ])
    .concat(
      isDeepStrictEqual(stores.migrations, [{ tag: "v1", new_sqlite_classes: ["ThreadHistory", "EventShelf"] }, { tag: "v2", new_sqlite_classes: ["DriveCatalog"] }])
        ? [] : ["owner-stores: its migrations must stay exactly as they are. Give a new class the next free tag, and never delete one."],
    );
};

const check = (worker, env) => {
  const problems = [];
  const config = readConfig(worker);
  const target = envConfig(config, env);
  if (worker === "cloud-builder") {
    problems.push(...d1ReplicaReaderProblems(config));
    const migrations = target.migrations ?? config.migrations ?? [];
    const bindings = target.durable_objects?.bindings ?? [];
    const exports = fs.readFileSync(path.join(root, "workers/cloud-builder/src/index.ts"), "utf8");
    for (const [tag, klass, binding] of [
      ["v15", "ThreadHistory", "THREAD_HISTORIES"],
      ["v16", "EventShelf", "EVENT_SHELVES"],
      ["v17", "DriveCatalog", "DRIVE_CATALOGS"],
      ["v18", "ArchiveCatalog", "ARCHIVE_CATALOGS"],
    ]) {
      if (!migrations.some(m => m.tag === tag && m.new_sqlite_classes?.includes(klass)) ||
          migrations.some(m => m.deleted_classes?.includes(klass)) ||
          !bindings.some(b => b.name === binding && b.class_name === klass && !b.script_name) || !exports.includes(klass)) {
        problems.push(`Keep the ${tag} ${klass} reader, binding and class migration. Never delete this class to resolve a rollout conflict: it holds user data.`);
      }
    }
  }
  if (worker === "cloud-builder" || worker === "owner-stores") problems.push(...ownerStoresProblems());
  const production = env === "production" || (worker === "canvas-share" && !env);
  const vars = target.vars ?? {};

  if (production) {
    for (const name of PRODUCTION_FORBIDDEN_VARS) {
      if (name in vars) problems.push(`${name} is a dev/preview trust flag and must not be set in production.`);
    }
    for (const kv of target.kv_namespaces ?? []) {
      if (!/^[0-9a-f]{32}$/u.test(kv.id ?? "")) problems.push(`KV binding ${kv.binding} has a placeholder id "${kv.id}".`);
    }
    for (const db of target.d1_databases ?? []) {
      if (!/^[0-9a-f-]{36}$/u.test(db.database_id ?? "")) {
        problems.push(`D1 binding ${db.binding} has a placeholder id "${db.database_id}".`);
      }
    }
    if (env) {
      const devIds = resourceIds(config);
      for (const [id, binding] of resourceIds(target)) {
        if (devIds.has(id) && !SHARED_ACROSS_ENVS.has(id)) {
          problems.push(`Binding ${binding} uses ${id}, which the dev deployment also uses.`);
        }
      }
    }
  }

  if (worker === "model-gateway") {
    const jwks = parseJwks(jwksParts(vars));
    problems.push(...jwks.problems);
    if (jwks.enforced.length > 0) {
      const builder = readConfig("cloud-builder");
      const signers = [
        ["dev", builder.vars ?? {}],
        ["previews", builder.previews?.vars ?? {}],
        ...Object.entries(builder.env ?? {}).map(([name, section]) => [name, section.vars ?? {}]),
      ];
      for (const [name, signerVars] of signers) {
        const kid = signerVars.CAPABILITY_SIGNING_KID;
        if (jwks.kids.includes(kid) && !jwks.hybridKids.includes(kid) && !signerVars.CAPABILITY_HYBRID_SIGNING_KID) {
          problems.push(
            `CAPABILITY_JWKS retires ES256 for stella-cloud-builder (unstaged ${jwks.enforced.join(", ")}), but cloud-builder ${name} still signs ES256 with "${kid}".`,
          );
        }
      }
    }
    if (production) {
      if (jwks.kids.some((kid) => /preview|bn118/u.test(kid))) {
        problems.push("Production CAPABILITY_JWKS trusts a preview or acceptance signing key.");
      }
      const builderVars = envConfig(readConfig("cloud-builder"), "production").vars ?? {};
      const builderKid = builderVars.CAPABILITY_SIGNING_KID;
      const hybridKid = builderVars.CAPABILITY_HYBRID_SIGNING_KID;
      if (hybridKid !== undefined && !jwks.hybridKids.includes(hybridKid)) {
        problems.push(`Production CAPABILITY_JWKS lacks cloud-builder's hybrid signing key "${hybridKid}".`);
      }
      if (!jwks.kids.includes(builderKid) && !(hybridKid !== undefined && jwks.enforced.includes(hybridKid))) {
        problems.push(`Production CAPABILITY_JWKS lacks cloud-builder's production signing key "${builderKid}".`);
      }
    }
  }

  if (worker === "canvas-share" || (worker === "cloud-builder" && production)) {
    const share = readConfig("canvas-share");
    const shareHosts = (share.routes ?? []).map((route) => route.pattern);
    const builderVars = envConfig(readConfig("cloud-builder"), "production").vars ?? {};
    const shareHost = (() => {
      try {
        return new URL(builderVars.CANVAS_SHARE_BASE_URL).host;
      } catch {
        return null;
      }
    })();
    if (!shareHost || !shareHosts.includes(shareHost)) {
      problems.push(
        `cloud-builder production CANVAS_SHARE_BASE_URL (${builderVars.CANVAS_SHARE_BASE_URL}) is not a canvas-share route (${shareHosts.join(", ") || "none"}).`,
      );
    }
    if (worker === "canvas-share" && share.vars?.OWNER_SITE_URL !== builderVars.CANVAS_OWNER_SITE_URL) {
      problems.push(
        `canvas-share OWNER_SITE_URL (${share.vars?.OWNER_SITE_URL}) differs from cloud-builder production CANVAS_OWNER_SITE_URL (${builderVars.CANVAS_OWNER_SITE_URL}).`,
      );
    }
  }

  return problems;
};

const [worker, env] = process.argv.slice(2);
if (!["cloud-builder", "model-gateway", "owner-stores", "canvas-share"].includes(worker ?? "")) {
  console.error("Usage: node scripts/check-deploy-config.mjs <cloud-builder|model-gateway|owner-stores|canvas-share> [env]");
  process.exit(2);
}
const problems = check(worker, env);
if (problems.length > 0) {
  console.error(`[check-deploy-config] ${worker}${env ? ` (${env})` : ""} is not safe to deploy:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`[check-deploy-config] ${worker}${env ? ` (${env})` : ""} ok`);
