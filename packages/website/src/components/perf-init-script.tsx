const PERF_INIT_SCRIPT = `
(() => {
  try {
    var html = document.documentElement;
    var n = navigator;
    var cores = typeof n.hardwareConcurrency === 'number' ? n.hardwareConcurrency : 0;
    var mem = typeof n.deviceMemory === 'number' ? n.deviceMemory : 0;
    var reduce = false;
    try {
      reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (e) {}
    var lowPower = reduce ||
      (cores > 0 && cores <= 4) ||
      (mem > 0 && mem <= 4);
    if (lowPower) html.setAttribute('data-low-power', 'true');
  } catch (e) {}
})();
`;

export function PerfInitScript() {
  return (
    <script
      dangerouslySetInnerHTML={{ __html: PERF_INIT_SCRIPT }}
    />
  );
}
