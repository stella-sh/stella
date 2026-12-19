import { waitUntil } from "cloudflare:workers";
import { nullAfter, sleep } from "@stella/node-shared/shared/effect-timers.js";
import { log } from "./build-session/shared/keys.js";

const OVERLOADED = "D1 DB is overloaded. Requests queued for too long.";
const GIVE_UP_AFTER_MS = 20_000;
const RETRY_WAITS_MS = [1_500, 3_000, 4_500, 6_000, 6_000] as const;
const READ_ONLY = /^\s*select\b/iu;

const refusedInQueue = (error: unknown): boolean => error instanceof Error && error.message.includes(OVERLOADED);

/** Better Auth inserts to find out whether a row exists, so a broken constraint is an answer, not a failure. */
const isAnswer = (error: unknown): boolean => error instanceof Error && /constraint/iu.test(error.message);

type Ask = <T>(readOnly: boolean, run: () => Promise<T>) => Promise<T>;

class PatientStatement {
  constructor(
    readonly native: D1PreparedStatement,
    readonly readOnly: boolean,
    readonly ask: Ask,
  ) {}
  bind(...values: unknown[]): PatientStatement {
    return new PatientStatement(this.native.bind(...values), this.readOnly, this.ask);
  }
  async first(column?: string): Promise<unknown> {
    return await this.ask(this.readOnly, () => (column === undefined ? this.native.first() : this.native.first(column)));
  }
  async run(): Promise<D1Result> {
    return await this.ask(this.readOnly, () => this.native.run());
  }
  async all(): Promise<D1Result> {
    return await this.ask(this.readOnly, () => this.native.all());
  }
  async raw(options?: { columnNames?: boolean }): Promise<unknown> {
    return await this.ask(this.readOnly, () => this.native.raw(options as { columnNames: true }));
  }
}

class PatientDatabase {
  readonly #db: D1Database;
  readonly #ask: Ask;
  constructor(db: D1Database, giveUpAfterMs: number, onFailed: () => void) {
    this.#db = db;
    const startedAt = Date.now();
    this.#ask = async (readOnly, run) => {
      for (let refused = 0; ; refused += 1) {
        try {
          const result = await run();
          if (refused > 0) log("info", "d1_overload_outlasted", { refused, ms: Date.now() - startedAt });
          return result;
        } catch (error) {
          const left = giveUpAfterMs - (Date.now() - startedAt);
          const base = RETRY_WAITS_MS[refused];
          if (!readOnly || !refusedInQueue(error) || base === undefined || left <= 0) {
            if (!isAnswer(error)) onFailed();
            throw error;
          }
          await sleep(Math.min(left, base * (0.75 + Math.random() / 2)));
        }
      }
    };
  }
  prepare(sql: string): PatientStatement {
    return new PatientStatement(this.#db.prepare(sql), READ_ONLY.test(sql), this.#ask);
  }
  async batch(statements: PatientStatement[]): Promise<D1Result[]> {
    const readOnly = statements.every((statement) => statement.readOnly);
    return await this.#ask(readOnly, () => this.#db.batch(statements.map((statement) => statement.native)));
  }
  async exec(sql: string): Promise<D1ExecResult> {
    return await this.#ask(false, () => this.#db.exec(sql));
  }
  withSession(constraint?: string): D1DatabaseSession {
    return this.#db.withSession(constraint);
  }
}

/**
 * Runs D1 work that gives the same result however often it runs (reads, upserts, guarded updates) again while D1
 * says it is overloaded, for up to `giveUpAfterMs`. Whether a refused statement ran doesn't matter for such work.
 */
export const retryIdempotentD1 = async <T>(run: () => Promise<T>, giveUpAfterMs = GIVE_UP_AFTER_MS): Promise<T> => {
  const startedAt = Date.now();
  for (let refused = 0; ; refused += 1) {
    try {
      const result = await run();
      if (refused > 0) log("info", "d1_overload_outlasted", { refused, ms: Date.now() - startedAt, idempotent: true });
      return result;
    } catch (error) {
      const left = giveUpAfterMs - (Date.now() - startedAt);
      const base = RETRY_WAITS_MS[Math.min(refused, RETRY_WAITS_MS.length - 1)]!;
      if (!(error instanceof Error && error.message.includes("D1 DB is overloaded")) || left <= 0) throw error;
      await sleep(Math.min(left, base * (0.75 + Math.random() / 2)));
    }
  }
};

/**
 * D1 for one request, whose SELECTs are asked again while D1 refuses them for having queued too long: once an
 * hour Cloudflare has held every query to a database for tens of seconds, then refused new ones until it let go.
 */
export const patientD1 = (
  db: D1Database,
  giveUpAfterMs = GIVE_UP_AFTER_MS,
  onFailed: () => void = () => undefined,
): D1Database => new PatientDatabase(db, giveUpAfterMs, onFailed) as unknown as D1Database;
const KNOWN_ANSWERS_AFTER_MS = 1_000;
const KNOWN_FOR_MS = 60 * 60_000;
const FOLLOW_EVERY_MS = 250;

/**
 * One value for every caller in this isolate, never anything tied to an account. One caller reads at a time;
 * the others take its result, or the last value (under an hour old) when the read is slow. They watch for the value
 * and never await the reader's promise, which dies with the request that made it.
 */
export class SharedRead<T> {
  #known: { at: number; value: T } | null = null;
  #readingUntil = 0;
  constructor(readonly freshMs: number) {}

  forget(): void {
    this.#known = null;
  }

  #knownWithin(ms: number): { value: T } | null {
    return this.#known && Date.now() - this.#known.at < ms ? this.#known : null;
  }

  async read(load: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    for (;;) {
      const fresh = this.#knownWithin(this.freshMs);
      if (fresh) return fresh.value;
      if (Date.now() >= this.#readingUntil) return await this.#lead(load);
      const known = this.#knownWithin(KNOWN_FOR_MS);
      if (known) return known.value;
      if (Date.now() - startedAt >= GIVE_UP_AFTER_MS) throw new Error("The shared D1 read did not finish.");
      await sleep(FOLLOW_EVERY_MS);
    }
  }

  async #lead(load: () => Promise<T>): Promise<T> {
    const until = Date.now() + GIVE_UP_AFTER_MS;
    this.#readingUntil = until;
    const loading = (async () => {
      try {
        const value = await load();
        this.#known = { at: Date.now(), value };
        return value;
      } finally {
        if (this.#readingUntil === until) this.#readingUntil = 0;
      }
    })();
    waitUntil(loading.catch(() => undefined));
    const known = this.#knownWithin(KNOWN_FOR_MS);
    if (!known) return await loading;
    return (await nullAfter(loading, KNOWN_ANSWERS_AFTER_MS).catch(() => null)) ?? known.value;
  }
}