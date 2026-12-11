// Every removed guide and /fix page is rewritten here (next.config.ts) and answers 410 Gone.
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width, initial-scale=1"><title>This page was removed · Stella</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1.5rem;line-height:1.5"><h1 style="font-size:1.5rem">This page was removed</h1><p>See <a href="/how">all the how-to guides</a> or go to <a href="/">stella.sh</a>.</p></body></html>`;

const gone = () =>
  new Response(PAGE, {
    status: 410,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Robots-Tag": "noindex",
    },
  });

export const GET = gone;
