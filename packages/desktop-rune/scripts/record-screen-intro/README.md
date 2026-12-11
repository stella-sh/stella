# Record screen's first-use clip

`public/record-screen-intro.mp4` (and its reduced-motion still `public/record-screen-intro.jpg`) plays in the dialog the first time someone chooses Record screen (`ui/features/show-stella/ShowStellaIntroDialog.tsx`). It's motion graphics drawn from code, with no screen recording: `film.html` draws every frame as a pure function of time (10 s loop, 1280x720, 60 fps). The clip has no words, so it works in every language; the dialog's text carries the copy.

Re-render after changing `film.html` (needs Chrome with remote debugging, Python with numpy and Pillow, and swarm-render or ffmpeg):

```sh
cd packages/desktop-rune/scripts/record-screen-intro
node render.mjs --cdp "$(swarm-browser cdp)" --out ../../public/record-screen-intro.mp4
node render.mjs --cdp "$(swarm-browser cdp)" --still 3.6 --out /tmp/still.jpg && ffmpeg -y -i /tmp/still.jpg -q:v 4 ../../public/record-screen-intro.jpg
```

The dialog insets the clip with a 14pt corner; the recording edge in the film (`border`, 40px at 1280 wide) is drawn to match. Keep the clip around 1.5 MB: it ships in every app bundle.