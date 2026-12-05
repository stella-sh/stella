import { appProcs, readRun, sampleMemory } from "./lib";
const name = process.argv[2]!;
const s = sampleMemory(readRun(name).pids.engine!, "now");
console.log(JSON.stringify({ total: s.total, byRole: Object.fromEntries(Object.entries(s.byRole).map(([k, v]) => [k, { total: v.total, n: v.n, anon: v.anon, file: v.file, privDirty: v.privDirty }])), procs: s.procs.map((p) => [p.pid, p.role, Math.round(p.mem?.total ?? 0), p.cmd.slice(0, 110)]) }, null, 1));
