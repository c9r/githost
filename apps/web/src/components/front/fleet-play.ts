// Plays the fleet's scene. The creatures are elements, moved by transforms; the threads they hang
// from, their messages, main and the light on the water under it are painted on one 2D canvas behind
// them. Nothing is simulated: each frame is drawn from the time alone (see fleet-scene.ts).
import {
  GATHER,
  NARROW,
  WIDE,
  WIDE_FROM,
  build,
  falling,
  flight,
  on,
  swing,
  thread,
  upTo,
  type Agent,
  type Cubic,
  type Layout,
  type Pt,
} from "./fleet-scene";

const TAU = Math.PI * 2;
const clamp = (x: number, lo = 0, hi = 1): number =>
  Math.max(lo, Math.min(hi, x));
/** Slow to leave, quick across, slower still to arrive. */
const glide = (p: number): number => {
  const a = clamp(p) ** 1.8,
    b = (1 - clamp(p)) ** 2.2;
  return a / (a + b);
};
const ease = (p: number): number => clamp(p) ** 2 * (3 - 2 * clamp(p));
/** Out gently, a little too far, and back. */
const unfurl = (p: number): number => {
  const q = clamp(p) ** 1.5 * (1.5 - 0.5 * clamp(p)) - 1;
  return 1 + 2.1 * q ** 3 + 1.1 * q ** 2;
};
/** A hanging thing set swinging: what is left of the swing `s` seconds later. */
const settle = (s: number, hz: number, fade: number): number =>
  Math.exp(-s * fade) * Math.sin(TAU * hz * s);

type Light = "amber" | "cool" | "white" | "plum";
const RGB: Record<Light, string> = {
  amber: "255,186,92",
  cool: "143,227,255",
  white: "232,246,255",
  plum: "217,163,211",
};
/** A soft light, painted once and stretched wherever one is needed. */
function lamp(rgb: string): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d");
  if (g === null) return c;
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  for (let i = 0; i <= 12; i++) {
    const d = i / 12;
    r.addColorStop(
      d,
      `rgba(${rgb},${(Math.exp(-d * d * 5) * (1 - d ** 4)).toFixed(4)})`,
    );
  }
  g.fillStyle = r;
  g.fillRect(0, 0, 128, 128);
  return c;
}

/** Something that happens to one agent: a push, a dip, a flare of light. */
interface Nudge {
  at: number;
  push: number;
  dip: number;
  light: "amber" | "white";
  before: number;
}
interface Flight {
  at: number;
  takes: number;
  from: string;
  to: string;
  bow: number | undefined;
  say: HTMLElement | undefined;
}
interface Landing {
  at: number;
  hits: number;
  who: string;
  x: number;
  say: HTMLElement | undefined;
}
interface Birth {
  at: number;
  life: number;
}
interface Pose {
  x: number;
  y: number;
  size: number;
  turn: number;
  wide: number;
  tall: number;
  grown: number;
  amber: number;
  white: number;
  foot: number;
  light: number;
}
interface Scene {
  layout: Layout;
  agents: (Agent & { el: HTMLElement; body: SVGElement; seed: number })[];
  nudges: Map<string, Nudge[]>;
  flights: Flight[];
  landings: Landing[];
  births: Map<string, Birth>;
  starts: { at: number; by: string; say: HTMLElement }[];
}

function stage(
  root: HTMLElement,
  layout: Layout,
  name: "wide" | "narrow",
): Scene {
  const at = new Map(layout.agents.map((a) => [a.id, a]));
  const get = (id: string): Agent => {
    const a = at.get(id);
    if (a === undefined) throw new Error(`fleet: no agent ${id}`);
    return a;
  };
  const says = [...root.querySelectorAll<HTMLElement>(`[data-say="${name}"]`)];
  const say = (i: number) => says.find((s) => s.dataset.act === String(i));
  const s: Scene = {
    layout,
    agents: [],
    nudges: new Map(),
    flights: [],
    landings: [],
    births: new Map(),
    starts: [],
  };
  layout.agents.forEach((a, i) => {
    const el = root.querySelector<HTMLElement>(`[data-agent="${a.id}"]`),
      body = el?.querySelector("svg");
    if (el !== null && body != null)
      s.agents.push({ ...a, el, body, seed: (i * 0.618034) % 1 });
  });
  const nudge = (id: string, n: Nudge) =>
    s.nudges.set(id, [...(s.nudges.get(id) ?? []), n]);
  layout.acts.forEach((act, i) => {
    if (act.do === "message") {
      const a = get(act.from),
        b = get(act.to);
      const takes = act.takes ?? flight(Math.hypot(a.x - b.x, a.y - b.y));
      const side = act.bow === undefined ? 0 : Math.sign(b.x - a.x);
      s.flights.push({
        at: act.at,
        takes,
        from: a.id,
        to: b.id,
        bow: act.bow,
        say: say(i),
      });
      // the sender gathers itself and gives a little as it lets go; the receiver is moved by what arrives
      nudge(a.id, {
        at: act.at,
        push: side * 0.07,
        dip: -2,
        light: "amber",
        before: 0.55,
      });
      nudge(b.id, {
        at: act.at + takes * 0.93,
        push: -side * 0.17,
        dip: side === 0 ? 5 : 2.5,
        light: "amber",
        before: 0.1,
      });
    } else if (act.do === "land") {
      const a = get(act.who);
      s.landings.push({
        at: act.at,
        hits: act.at + GATHER + falling(a, layout.main),
        who: a.id,
        x: a.x,
        say: say(i),
      });
      nudge(a.id, {
        at: act.at + GATHER,
        push: 0.02,
        dip: -7,
        light: "white",
        before: GATHER,
      });
    } else {
      act.who.forEach((id, n) => {
        const t = act.at + n * 0.55;
        s.births.set(id, {
          at: t,
          life: (act.until + n * 0.3 - t + layout.loop) % layout.loop,
        });
        const by = get(id).by;
        if (by !== undefined)
          nudge(by, {
            at: t,
            push: n % 2 === 0 ? 0.04 : -0.04,
            dip: 4,
            light: "white",
            before: 0.6,
          });
      });
      const by = get(act.who[0] ?? "").by,
        label = say(i);
      if (by !== undefined && label !== undefined)
        s.starts.push({ at: act.at, by, say: label });
    }
  });
  return s;
}

export function play(root: HTMLElement): void {
  const canvas = root.querySelector("canvas"),
    button = root.querySelector("button");
  const g = canvas?.getContext("2d");
  if (canvas === null || g == null || button === null) return;
  const lamps = {
    amber: lamp(RGB.amber),
    cool: lamp(RGB.cool),
    white: lamp(RGB.white),
    plum: lamp(RGB.plum),
  };
  const scenes = {
    wide: stage(root, WIDE, "wide"),
    narrow: stage(root, NARROW, "narrow"),
  };
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let scene = scenes.wide,
    W = 0,
    H = 0,
    sx = 1,
    sy = 1,
    k = 1,
    t = 0;

  const X = (x: number): number => W / 2 + (x - scene.layout.w / 2) * sx;
  const Y = (y: number): number => y * sy;
  /** Seconds since `at`, around the loop. */
  const since = (at: number): number => {
    const L = scene.layout.loop;
    return (((t - at) % L) + L) % L;
  };
  const glow = (
    c: Light,
    x: number,
    y: number,
    rx: number,
    ry: number,
    alpha: number,
  ): void => {
    if (alpha < 0.004) return;
    g.globalAlpha = Math.min(1, alpha);
    g.drawImage(lamps[c], x - rx, y - ry, rx * 2, ry * 2);
  };
  const trace = ([a, b, c, d]: Cubic): void => {
    g.beginPath();
    g.moveTo(a[0], a[1]);
    g.bezierCurveTo(b[0], b[1], c[0], c[1], d[0], d[1]);
    g.stroke();
  };

  const size = (): void => {
    const box = root.getBoundingClientRect();
    W = box.width;
    H = box.height;
    const wide = W >= WIDE_FROM,
      next = wide ? scenes.wide : scenes.narrow;
    if (next !== scene || t === 0)
      t = reduce.matches ? next.layout.still : next.layout.from;
    scene = next;
    const { w, h } = scene.layout;
    sx = wide ? Math.min(W / w, 1.2) : W / w;
    sy = H / h;
    k = wide
      ? clamp(Math.min(W / w, H / h), 0.62, 1.1)
      : clamp(W / w, 0.86, 1.25);
    const dpr = Math.min(devicePixelRatio > 0 ? devicePixelRatio : 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    root.style.setProperty("--k", k.toFixed(4));
  };

  /** A point down an agent's middle: its light, or as far below where it hangs as `down`. */
  const heart = (p: Pose, down = p.light): Pt => [
    p.x - Math.sin(p.turn) * p.size * down,
    p.y + Math.cos(p.turn) * p.size * down,
  ];
  /** Where everyone is. Parents come before the agents they started. */
  const pose = (): {
    poses: Map<string, Pose>;
    threads: Map<string, Cubic>;
  } => {
    const L = scene.layout.loop,
      poses = new Map<string, Pose>(),
      threads = new Map<string, Cubic>();
    const wave = (turns: number, seed: number) =>
      Math.sin(TAU * ((turns * t) / L + seed));
    for (const a of scene.agents) {
      const size = a.size * k;
      let push = 0,
        dip = 0,
        amber = 0,
        white = 0,
        swell = 0;
      for (const n of scene.nudges.get(a.id) ?? []) {
        const s = since(n.at),
          lead = L - s;
        let light = 0;
        if (s < 6) {
          push += n.push * settle(s, 0.42, 0.85) * 1.5;
          dip += n.dip * settle(s, 0.7, 1.5) * 1.7;
          swell += 0.045 * Math.exp(-s * 3.2) * Math.cos(TAU * 1.1 * s);
          light = Math.exp(-s * 1.5);
        } else if (lead < n.before) {
          light = ease(1 - lead / n.before);
          swell += 0.045 * light;
        }
        if (n.light === "amber") amber = Math.max(amber, light);
        else white = Math.max(white, light);
      }
      const slow = 4 + Math.floor(a.seed * 3),
        by = a.by === undefined ? undefined : poses.get(a.by);
      let x = X(a.x) + wave(slow, a.seed) * 2.4 * k - push * size * 0.12;
      let y = Y(a.y) + (wave(slow + 2, a.seed * 3.7) * 2.6 + dip) * k;
      let grown = 1;
      if (by !== undefined) {
        const birth = scene.births.get(a.id);
        if (birth !== undefined) {
          const s = since(birth.at);
          grown =
            s < birth.life ? unfurl(s / 2.8) : 1 - ease((s - birth.life) / 1.5);
        }
        const foot = heart(by, by.foot - 0.03);
        let line = thread(foot, [x, y]);
        if (grown !== 1) {
          [x, y] = on(line, grown);
          line = upTo(line, grown);
        }
        threads.set(a.id, line);
      }
      const breath = wave(Math.round(L / 3), a.seed * 5.1) * 0.014,
        full = 0.2 + 0.8 * clamp(grown, 0, 1.1);
      poses.set(a.id, {
        x,
        y,
        size: size * full,
        turn: wave(slow + 1, a.seed * 2.3) * 0.05 + push + (1 - grown) * 0.5,
        wide: full * (1 + breath + swell),
        tall: full * (1 - breath + swell * 0.4),
        grown,
        amber: amber * grown,
        white: white * grown,
        foot: build(a.id).foot,
        light: build(a.id).light,
      });
    }
    return { poses, threads };
  };

  /** How far the water is moved at `x`, by work that landed lately. */
  function swell(x: number, marks: { x: number; s: number }[]): number {
    let y = 0;
    for (const m of marks) {
      const front = (Math.abs(x - m.x) - 105 * m.s) / 58;
      if (Math.abs(front) < 3.2)
        y +=
          4.6 *
          Math.exp(-m.s * 0.95 - front * front * 0.5) *
          Math.min(1, m.s * 7) *
          Math.cos(front * 3.4);
    }
    return y;
  }

  const paint = (): void => {
    const { layout } = scene,
      L = layout.loop,
      main = Y(layout.main);
    const { poses, threads } = pose();
    const who = (id: string): Pose => {
      const p = poses.get(id);
      if (p === undefined) throw new Error(`fleet: no agent ${id}`);
      return p;
    };
    g.globalAlpha = 1;
    g.clearRect(0, 0, W, H);
    g.lineCap = "round";
    g.globalCompositeOperation = "source-over";

    // The threads: who started whom. Each comes out of its agent's glass, so it starts faint.
    for (const a of scene.agents) {
      const line = threads.get(a.id),
        by = a.by === undefined ? undefined : poses.get(a.by);
      if (line === undefined || by === undefined) continue;
      const first = by === poses.get(scene.agents[0]?.id ?? "");
      const ink = g.createLinearGradient(0, line[0][1], 0, line[3][1] + 1);
      const c = first ? "255,222,184" : "222,214,206",
        top = first ? 0.62 : 0.5;
      ink.addColorStop(0, `rgba(${c},0.12)`);
      ink.addColorStop(0.1, `rgba(${c},${top})`);
      ink.addColorStop(1, `rgba(${c},${top * 0.78})`);
      g.strokeStyle = ink;
      g.globalAlpha = 0.1;
      g.lineWidth = (first ? 6 : 4.5) * k;
      trace(line);
      g.globalAlpha = 1;
      g.lineWidth = (first ? 1.7 : 1.15) * Math.max(k, 0.9);
      trace(line);
    }

    g.globalCompositeOperation = "lighter";

    // Motes in the dark, and the light each agent sheds around it and on the water.
    for (let i = 0; i < (W < WIDE_FROM ? 16 : 38); i++) {
      const a = (i * 0.754878) % 1,
        b = (i * 0.56984) % 1,
        n = 1 + (i % 3);
      const x = a * W + Math.sin(TAU * ((n * t) / L + b)) * 26,
        y = b * main * 0.97 + Math.cos(TAU * ((n * t) / L + a)) * 18;
      const r = 1.6 + ((i * 7) % 5) * 0.7;
      glow(
        "cool",
        x,
        y,
        r,
        r,
        0.16 + 0.14 * Math.sin(TAU * (((n + 2) * t) / L + a)),
      );
    }
    for (const a of scene.agents) {
      const p = who(a.id),
        [x, y] = heart(p),
        r = a.size * k * 0.5 + 30 * k;
      glow("cool", x, y, r * 0.86, r * 0.86, 0.17 * p.grown);
      glow(
        "amber",
        x,
        y,
        r * (0.7 + 0.35 * p.amber),
        r * (0.7 + 0.35 * p.amber),
        0.55 * p.amber,
      );
      glow(
        "white",
        x,
        y,
        r * (0.5 + 0.3 * p.white),
        r * (0.5 + 0.3 * p.white),
        0.62 * p.white,
      );
      const near = 0.45 + 0.55 * clamp(y / main);
      for (let j = 0; j < 8; j++) {
        const q = j / 8,
          dy = main + 9 * k + q * (H - main) * 0.82;
        const off =
          Math.sin(TAU * ((7 + (j % 3)) * (t / L) + j * 0.37 + a.seed)) *
          (1 + j * 0.7);
        const w =
          r *
          (0.34 + 0.1 * Math.sin(TAU * (5 * (t / L) + j * 0.29 + a.seed * 2))) *
          (1 - q * 0.45);
        const lit = (1 - q) ** 1.5 * near * p.grown;
        glow("cool", x + off, dy, w, 3.4 * k, lit * (0.2 + 0.34 * p.white));
        if (p.amber > 0.03)
          glow("amber", x + off, dy, w, 3.4 * k, lit * 0.46 * p.amber);
      }
    }

    // Main: one line of light across the water, moved by what lands on it.
    const drift = (l: Landing, s: number): number =>
      X(l.x) - layout.drift * s * sx;
    const marks = scene.landings
      .map((l) => ({ l, s: since(l.hits) }))
      .filter((m) => m.s < 5)
      .map((m) => ({ x: drift(m.l, m.s), s: m.s }));
    const shore = g.createLinearGradient(0, 0, W, 0);
    for (const [d, o] of [
      [0, 0],
      [0.1, 0.75],
      [0.5, 1],
      [0.9, 0.75],
      [1, 0],
    ] as Pt[])
      shore.addColorStop(d, `rgba(196,228,244,${o})`);
    g.strokeStyle = shore;
    g.lineJoin = "round";
    g.beginPath();
    for (let x = 0; x <= W + 6; x += 6) g.lineTo(x, main + swell(x, marks));
    for (const [w, o] of [
      [9, 0.05],
      [3.5, 0.12],
      [1.3, 0.7],
    ] as Pt[]) {
      g.lineWidth = w;
      g.globalAlpha = o;
      g.stroke();
    }

    // The commits on it, carried off to the left, the oldest faintest.
    for (const l of scene.landings) {
      for (
        let s = since(l.hits), x = drift(l, s);
        x > -20;
        s += L, x = drift(l, s)
      ) {
        const edge = clamp(x / (W * 0.1)) * clamp((W - x) / (W * 0.06)),
          y = main + swell(x, marks);
        const pop = 1 - Math.exp(-s * 6) * Math.cos(s * 9),
          fresh = Math.exp(-s * 1.1),
          old = 0.5 + 0.5 * Math.exp(-s / 16);
        const r = 4.3 * Math.max(k, 0.85) * pop;
        glow(
          "plum",
          x,
          y,
          r * (3.4 + 4 * fresh),
          r * (3.4 + 4 * fresh),
          (0.34 * old + 0.5 * fresh) * edge,
        );
        glow("plum", x, main + 15 * k, r * 1.5, 11 * k, 0.3 * old * edge);
        g.globalCompositeOperation = "source-over";
        g.globalAlpha = edge * (0.55 + 0.45 * old);
        g.fillStyle = "#d9a3d3";
        g.beginPath();
        g.arc(x, y, Math.max(0, r), 0, TAU);
        g.fill();
        g.globalAlpha = edge * Math.max(fresh, 0.28 * old);
        g.fillStyle = "#fff6fd";
        g.beginPath();
        g.arc(x, y, Math.max(0, r * (0.42 + 0.5 * fresh)), 0, TAU);
        g.fill();
        g.globalCompositeOperation = "lighter";
        if (l.say !== undefined && s < L) {
          l.say.style.opacity = (
            ease((s - 0.12) / 0.35) *
            (1 - ease((s - 3) / 0.9))
          ).toFixed(3);
          l.say.style.transform = `translate(${x.toFixed(1)}px,${(main + 13 + 5 * Math.exp(-s * 4)).toFixed(1)}px) translateX(-50%)`;
        }
      }
    }

    // Work falling, and the rings it leaves.
    for (const l of scene.landings) {
      const p = who(l.who),
        fall = since(l.at + GATHER),
        takes = l.hits - l.at - GATHER,
        s = since(l.hits);
      if (fall < takes) {
        const q = fall / takes,
          [fx, fy] = heart(p, p.foot - 0.06),
          x = fx + (X(l.x) - fx) * ease(q * 1.4);
        const way = main - fy,
          y = fy + way * q ** 2.1,
          long = Math.min(way * 2.1 * q ** 1.1 * 0.13, 46 * k),
          near = clamp(1 - (main - y) / (120 * k));
        const tail = g.createLinearGradient(0, y - long, 0, y);
        tail.addColorStop(0, "rgba(232,246,255,0)");
        tail.addColorStop(1, "rgba(232,246,255,.9)");
        g.strokeStyle = tail;
        g.globalAlpha = 1;
        g.lineWidth = 2.4 * k;
        g.beginPath();
        g.moveTo(x, y - long);
        g.lineTo(x, y);
        g.stroke();
        glow("white", x, y, 17 * k, 17 * k, 0.75);
        glow("white", x, y, 4.6 * k, 4.6 * k + long * 0.08, 1);
        // its reflection comes up to meet it
        glow("white", x, main + (main - y) * 0.7, 6 * k, 11 * k, 0.55 * near);
      }
      if (s < 4.6) {
        const x = drift(l, s);
        glow(
          "white",
          x,
          main,
          (30 + 130 * s) * k,
          (16 + 10 * s) * k,
          0.95 * Math.exp(-s * 4.6),
        );
        g.strokeStyle = "rgb(206,234,248)";
        for (const late of [0, 0.3, 0.68]) {
          const q = (s - late) / 3.6;
          if (q <= 0 || q >= 1) continue;
          const r = (6 + 128 * (1 - (1 - q) ** 2.1)) * k,
            o = 0.72 * (1 - q) ** 1.7 * (1 - late * 0.5);
          g.lineWidth = 0.5 + 1.1 * (1 - q);
          g.globalAlpha = o;
          g.beginPath();
          g.ellipse(x, main, r, r * 0.17, 0, 0, Math.PI);
          g.stroke();
          g.globalAlpha = o * 0.3;
          g.beginPath();
          g.ellipse(x, main, r, r * 0.17, 0, Math.PI, TAU);
          g.stroke();
        }
        // a few drops thrown up
        for (const [v, up] of [
          [-26, 92],
          [9, 122],
          [31, 78],
        ] as Pt[]) {
          const y = -up * s + 190 * s * s;
          if (y < 0)
            glow("white", x + v * s * k, main + y * k, 3 * k, 3 * k, 0.9);
        }
      }
    }

    // Messages: a light that leaves one agent and reaches another, and its path, cooling behind it.
    for (const f of scene.flights) {
      const s = since(f.at),
        p = s / f.takes;
      if (s > f.takes + 4) {
        if (f.say !== undefined) f.say.style.opacity = "0";
        continue;
      }
      let way: Cubic,
        back = false;
      if (f.bow === undefined) {
        back =
          threads.get(f.from) !== undefined &&
          scene.agents.find((a) => a.id === f.from)?.by === f.to;
        const line = threads.get(back ? f.from : f.to);
        if (line === undefined) continue;
        way = line;
      } else way = swing(heart(who(f.from)), heart(who(f.to)), f.bow * sy);
      const at = (q: number): Pt => on(way, back ? 1 - glide(q) : glide(q));
      const N = W < WIDE_FROM ? 48 : 76,
        end = Math.min(1, p);
      let a = at(0);
      g.lineCap = "butt";
      for (let i = 1; i <= N; i++) {
        const q = (end * i) / N,
          b = at(q),
          ago = (p - q) * f.takes;
        const hot = Math.exp(-ago / 0.17),
          warm = Math.exp(-ago / 1.25);
        const o = 0.85 * hot + 0.4 * warm * (1 - clamp((ago - 2.6) / 1.4));
        if (o > 0.012) {
          g.beginPath();
          g.moveTo(a[0], a[1]);
          g.lineTo(b[0], b[1]);
          g.strokeStyle = "rgb(255,176,84)";
          g.globalAlpha = o * 0.16;
          g.lineWidth = (4 + 7 * hot) * k;
          g.stroke();
          g.strokeStyle = `rgb(255,${Math.round(190 + 42 * hot)},${Math.round(108 + 84 * hot)})`;
          g.globalAlpha = o;
          g.lineWidth = (1.15 + 2 * hot) * Math.max(k, 0.85);
          g.stroke();
        }
        a = b;
      }
      g.lineCap = "round";
      const here = at(p),
        shown = ease(s / 0.25) * (1 - ease((p - 0.96) / 0.1));
      glow("amber", here[0], here[1], 30 * k, 30 * k, 0.62 * shown);
      glow("white", here[0], here[1], 7 * k, 7 * k, shown);
      const over = main - here[1];
      if (over > 0)
        glow(
          "amber",
          here[0],
          main + Math.min(over * 0.45, (H - main) * 0.7),
          26 * k,
          7 * k,
          0.4 * shown * clamp(1 - over / (260 * k)),
        );
      if (f.say !== undefined) {
        f.say.style.opacity = (
          ease((p - 0.06) / 0.16) *
          (1 - ease((p - 0.58) / 0.16))
        ).toFixed(3); // gone before it reaches a name
        const under = (f.bow ?? 0) > 0;
        f.say.style.transform = `translate(${here[0].toFixed(1)}px,${(here[1] + (under ? 10 : -10)).toFixed(1)}px) translate(-50%,${under ? 0 : -100}%)`;
      }
    }

    for (const b of scene.starts) {
      const s = since(b.at),
        p = who(b.by);
      b.say.style.opacity = (
        ease((s - 0.3) / 0.5) *
        (1 - ease((s - 3.6) / 0.9))
      ).toFixed(3);
      b.say.style.transform = `translate(${(p.x + p.size * build(b.by).half + 10).toFixed(1)}px,${(p.y + p.size * p.foot * 0.5 + 10).toFixed(1)}px)`;
    }
    g.globalAlpha = 1;

    for (const a of scene.agents) {
      const p = who(a.id);
      a.el.style.transform = `translate3d(${p.x.toFixed(2)}px,${p.y.toFixed(2)}px,0)`;
      a.el.style.opacity = p.grown >= 1 ? "1" : clamp(p.grown * 1.6).toFixed(3);
      a.body.style.transform = `rotate(${p.turn.toFixed(4)}rad) scale(${p.wide.toFixed(4)},${p.tall.toFixed(4)})`;
    }
  };

  let seen = false,
    paused = false,
    frame = 0,
    last = 0;
  const tick = (now: number): void => {
    frame = 0;
    if (!seen || paused || reduce.matches || document.hidden) return;
    t =
      (t + (last === 0 ? 0 : Math.min(now - last, 60) / 1000)) %
      scene.layout.loop;
    last = now;
    paint();
    frame = requestAnimationFrame(tick);
  };
  const go = (): void => {
    if (frame !== 0) return;
    last = 0;
    frame = requestAnimationFrame(tick);
  };

  size();
  root.classList.add("live");
  paint();
  new ResizeObserver(() => {
    size();
    paint();
  }).observe(root);
  new IntersectionObserver((es) => {
    seen = es.at(-1)?.isIntersecting === true;
    go();
  }).observe(root);
  document.addEventListener("visibilitychange", go);
  // Reduced motion: the finished picture, and nothing to pause.
  const still = (): void => {
    button.hidden = reduce.matches;
    if (reduce.matches) {
      t = scene.layout.still;
      paint();
    } else go();
  };
  reduce.addEventListener("change", still);
  still();
  button.addEventListener("click", () => {
    paused = !paused;
    button.setAttribute(
      "aria-label",
      paused ? "Play the animation" : "Pause the animation",
    );
    button.classList.toggle("paused", paused);
    go();
  });
}
