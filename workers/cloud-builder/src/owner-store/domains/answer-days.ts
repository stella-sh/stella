import {
  ANSWER_ENGINES,
  formatAnswerEngines,
  parseAnswerEngines,
  type AnswerEngine,
} from "@stella/contracts/telemetry/answer-engine";
import { literal, object } from "../args.js";
import type { OwnerContext, OwnerDomain, OwnerPurgeMode } from "../registry.js";
import { mayCountUsage, usageCountsTurnedOffHooks } from "./preferences.js";

const EXPORT_JOB = "answerDays.export";
const EXPORT_DELAY_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const KEEP_HERE_DAYS = 7;
const KEEP_EXPORTED_DAYS = 90;

const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

type DayRow = { day: string; engines: string; updated_at: number };

const note = (ctx: OwnerContext, engine: AnswerEngine): { counted: boolean } => {
  if (!mayCountUsage(ctx.db)) return { counted: false };
  if (ctx.db.one("SELECT 1 AS present FROM owner_state WHERE id = 1 AND is_anonymous = 1")) return { counted: false };
  const day = utcDay(ctx.now);
  const held = parseAnswerEngines(
    ctx.db.one<{ engines: string }>("SELECT engines FROM answer_days WHERE day = ?", day)?.engines ?? "",
  );
  if (held.includes(engine)) return { counted: true };
  ctx.db.run(
    `INSERT INTO answer_days (day, engines, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (day) DO UPDATE SET
       engines = excluded.engines, updated_at = MAX(excluded.updated_at, updated_at + 1)`,
    day,
    formatAnswerEngines([...held, engine]),
    ctx.now,
  );
  if (!ctx.db.one("SELECT 1 AS present FROM owner_jobs WHERE id = ?", EXPORT_JOB)) {
    ctx.jobs.schedule(EXPORT_JOB, ctx.now + EXPORT_DELAY_MS, null, { id: EXPORT_JOB });
  }
  return { counted: true };
};

const exportDays = async (ctx: OwnerContext): Promise<void> => {
  const database = ctx.env.DB;
  if (!database) throw new Error("The DB binding is missing.");
  const rows = ctx.db.all<DayRow>("SELECT day, engines, updated_at FROM answer_days WHERE updated_at > exported_at");
  if (rows.length > 0) {
    await database.batch(
      rows.map((row) =>
        database
          .prepare(
            `INSERT INTO owner_answer_daily (owner_id, day, engines, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (owner_id, day) DO UPDATE SET engines = excluded.engines, updated_at = excluded.updated_at
             WHERE excluded.updated_at >= owner_answer_daily.updated_at`,
          )
          .bind(ctx.ownerId, row.day, row.engines, row.updated_at),
      ),
    );
    for (const row of rows) ctx.db.run("UPDATE answer_days SET exported_at = ? WHERE day = ?", row.updated_at, row.day);
  }
  ctx.db.run("DELETE FROM answer_days WHERE day < ?", utcDay(ctx.now - KEEP_HERE_DAYS * DAY_MS));
};

usageCountsTurnedOffHooks.push((ctx) => {
  ctx.jobs.cancel(EXPORT_JOB);
  ctx.db.run("DELETE FROM answer_days");
});

export const pruneAnswerDays = async (env: Pick<Cloudflare.Env, "DB">, now = Date.now()): Promise<void> => {
  await env.DB?.prepare("DELETE FROM owner_answer_daily WHERE day < ?")
    .bind(utcDay(now - KEEP_EXPORTED_DAYS * DAY_MS))
    .run();
};

export const answerDaysDomain = {
  name: "answerDays",
  migrations: [
    {
      id: "answerDays.1-init",
      statements: [
        `CREATE TABLE answer_days (
           day TEXT PRIMARY KEY,
           engines TEXT NOT NULL,
           updated_at INTEGER NOT NULL,
           exported_at INTEGER NOT NULL DEFAULT 0
         )`,
      ],
    },
  ],
  internal: {
    "answerDays.note": (ctx, args) =>
      note(ctx, object({ engine: literal(...ANSWER_ENGINES) })(args, "args").engine),
  },
  jobs: {
    [EXPORT_JOB]: { run: exportDays, maxAttempts: 20 },
  },
  purge: async (ctx: OwnerContext, mode: OwnerPurgeMode) => {
    ctx.jobs.cancel(EXPORT_JOB);
    ctx.db.run("DELETE FROM answer_days");
    if (mode === "delete") {
      await ctx.env.DB?.prepare("DELETE FROM owner_answer_daily WHERE owner_id = ?").bind(ctx.ownerId).run();
    }
    return { pending: false };
  },
} satisfies OwnerDomain;
