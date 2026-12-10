/**
 * Words `history.search` treats as saying the same thing, shared by the desktop's relevance layer
 * (history-additive.ts) and the cloud journal's ranker (transcript-rank.ts) so both expand a query
 * the same way. Each line is one group; every word in it stands in for the others, one hop only.
 *
 * Strong: interchangeable in nearly every sense. A word with other everyday senses (track, beat,
 * store, switch, break, name, block, open...) only ever joins a weak group, so it can rank a
 * message but never stands in for the word that was asked for.
 */
export const HISTORY_SYNONYMS_STRONG: readonly string[] = [
  "cursor pointer", "scroll scrolling", "recording recorded", "image picture", "soundtrack song music",
  "quota allowance", "simulator emulator", "brag gloat boast", "asleep sleeping", "idle inactive unused",
  "swap replace", "thumbnail preview", "approve grant allow", "halt stop", "retain keep",
  "omit exclude", "recreate repro reproduce", "branding brand", "error failure fault",
  "remove delete erase", "restart reboot", "choose select", "config configuration settings",
  "login signin authenticate", "directory folder", "latency lag", "enable activate",
  "disable deactivate", "compact compacted compaction compacting", "automatic automatically automate",
  "crash crashed crashing", "freeze froze frozen", "save persist", "restore recover",
  "deploy deployment", "display monitor",
];

/** Related but different: these rank a message, weakly, and never count as the word asked for. */
export const HISTORY_SYNONYMS_WEAK: readonly string[] = [
  "scroll viewport jump shift", "capture record recording video image screenshot picture",
  "hardware server machine physical", "footprint memory ram mb gb", "soundtrack music track beat",
  "quota usage limit available credit", "routing device select default pick",
  "branding name mention label", "recreate repro reproduce debug", "thumbnail preview image",
  "count omit exclude skip", "network connection connectivity", "permission authorize approve verify",
  "disk storage space", "prune pruning trim compact compress", "simulator sim emulate",
  "overnight asleep sleep night", "idle stale", "swap change switch", "obscure cover block hide",
  "reveal show open expand", "interrupt stop kill", "keep hold leave", "skip avoid",
  "displacement shift move", "start launch initiate", "latency delay", "freeze hang",
  "save store", "deploy publish", "screen display", "machine server",
];

/** Words too common to carry a query on their own. */
export const HISTORY_STOPWORDS: readonly string[] = (
  "a an the of in on at to from into out for with without by as and or " +
  "is was were be been being are it its that this those these i my me we our us you your " +
  "he she they them their what which who when where why how did do does had have has " +
  "can could would should will about there then than please find remember"
).split(" ");