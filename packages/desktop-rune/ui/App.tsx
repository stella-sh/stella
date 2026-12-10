import "./features/cloud/launch-transcript-prefetch";
import "./features/cloud/request-timeout-text";
import { Root as StellaRoot } from "./app/Root";
import { lazyScreen } from "./kit/lazy";

const Gallery = lazyScreen(
  () => import("./gallery/Gallery"),
  (module) => module.Gallery,
);

export function initialState() {
  return { error: null, swaps: 0, lastSwapMs: null };
}

export function Root() {
  if (process.env.STELLA_RUNE_GALLERY) {
    return (
      <window id="main">
        <Gallery />
      </window>
    );
  }
  return <StellaRoot />;
}
