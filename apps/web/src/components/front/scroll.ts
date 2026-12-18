// The page's pictures move as the reader scrolls: each tells its moment from where it comes into view
// to where it sits just above the middle, and back again the other way. The moments are the pictures' own CSS
// animations, written paused; this sets how far along they are. One that loops for good (a creature's
// sway) isn't a moment, and is left to run.

interface Scene {
  el: HTMLElement;
  moves: Animation[];
  /** How long its moment is, in ms, and the scroll positions it starts and ends at. */
  length: number;
  from: number;
  to: number;
  at: number;
}

/** How quickly a picture catches up with the scroll, in ms: enough that a wheel's steps run together. */
const EASE = 90;

/** Ties each picture to the scroll. Returns how to stop and start it; stopped, every picture is whole. */
export function follow(els: Iterable<HTMLElement>): (paused: boolean) => void {
  const scenes = [...els].map((el): Scene => ({
    el,
    moves: [],
    length: 0,
    from: 0,
    to: 1,
    at: -1,
  }));
  let paused = false,
    raf = 0,
    last = 0;

  const set = (s: Scene, at: number) => {
    s.at = at;
    for (const m of s.moves) m.currentTime = at * s.length;
  };
  const want = (s: Scene) =>
    paused ? 1 : Math.max(0, Math.min(1, (scrollY - s.from) / (s.to - s.from)));

  const frame = (now: number) => {
    const step = 1 - Math.exp(-Math.min(now - last, 100) / EASE);
    last = now;
    raf = 0;
    let more = false;
    for (const s of scenes) {
      const to = want(s);
      if (s.at === to) continue;
      const next = s.at + (to - s.at) * step;
      const there = Math.abs(to - next) < 0.001;
      set(s, there ? to : next);
      more ||= !there;
    }
    if (more) raf = requestAnimationFrame(frame);
  };
  const go = () => {
    if (raf !== 0) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  };

  const measure = () => {
    const most = document.documentElement.scrollHeight - innerHeight;
    for (const s of scenes) {
      s.moves = s.el
        .getAnimations({ subtree: true })
        .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime));
      s.length = Math.max(
        0,
        ...s.moves.map((a) => Number(a.effect?.getComputedTiming().endTime)),
      );
      const box = s.el.getBoundingClientRect(),
        top = box.top + scrollY;
      // It starts near the bottom of the window, or with the page for one already in view, and ends just above the middle.
      // One that takes up most of the window ends as its foot comes in, while the words over it are still there.
      s.from = top - Math.min(top, innerHeight * 0.8);
      const rest =
        box.height > innerHeight * 0.6
          ? Math.max(innerHeight * 0.1, innerHeight - box.height)
          : innerHeight * 0.45 - box.height / 2;
      s.to = Math.min(
        most,
        Math.max(s.from + 200, top - Math.max(innerHeight * 0.1, rest)),
      );
      set(s, want(s));
    }
  };

  measure();
  new ResizeObserver(measure).observe(document.body);
  addEventListener("resize", measure);
  addEventListener("scroll", go, { passive: true });
  return (p) => {
    paused = p;
    go();
  };
}
