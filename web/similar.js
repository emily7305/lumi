"use strict";
/* Finds pictures that are nearly the same: resized, saved again, lightly cropped, or almost identical shots.
   It compares the pictures themselves, on this PC, without a model. A mirrored or heavily cropped copy isn't matched. */
window.similarPics = (() => {
  const N = 64, P = 24;      // the size a picture is read at, and the size two pictures are compared at
  const LIGHT = 0.86, DETAIL = 0.62, SPOT = 0.75, HUE = 20, TINT = 60;   // how alike the light, the outlines, the worst spot and the colours must be

  /** A picture's fingerprint from RGBA pixels, N x N. */
  function fromPixels(px) {
    const g = new Float32Array(N * N), c = new Float32Array(2 * N * N);
    for (let i = 0; i < N * N; i++) {
      const r = px[i * 4], v = px[i * 4 + 1], b = px[i * 4 + 2], y = 0.299 * r + 0.587 * v + 0.114 * b;
      g[i] = y; c[i * 2] = r - y; c[i * 2 + 1] = b - y;
    }
    const p = { g, c };
    p.starts = STARTS.map(s => view(p, cut(s, 1)));   // worked out once, so ruling out unlike pairs is quick
    return p;
  }
  async function read(url) {
    const img = new Image(); img.src = url; await img.decode();
    let w = N * 4, src = img;
    for (; w >= N; w /= 2) {   // halve in steps, so fine texture averages out instead of flickering
      const cv = document.createElement('canvas'); cv.width = cv.height = w;
      const x = cv.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, w, w); x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, w, w); src = cv;
    }
    return fromPixels(src.getContext('2d').getImageData(0, 0, N, N).data);
  }
  // The part of a picture between l..r and t..b (0 to 1), read at P x P.
  function part(a, n, k, l, t, r, b) {
    const o = new Float32Array(P * P);
    for (let y = 0; y < P; y++) {
      const v = Math.max(0, Math.min(N - 1.001, (t + (b - t) * (y + .5) / P) * N - .5)), y0 = v | 0, fy = v - y0;
      for (let x = 0; x < P; x++) {
        const u = Math.max(0, Math.min(N - 1.001, (l + (r - l) * (x + .5) / P) * N - .5)), x0 = u | 0, fx = u - x0, i = (y0 * N + x0) * n + k, j = i + N * n;
        o[y * P + x] = (a[i] * (1 - fx) + a[i + n] * fx) * (1 - fy) + (a[j] * (1 - fx) + a[j + n] * fx) * fy;
      }
    }
    return o;
  }
  function detail(a) {   // what stands out from its surroundings: the outlines
    const o = new Float32Array(P * P);
    for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
      let s = 0, n = 0;
      for (let j = Math.max(0, y - 2); j <= Math.min(P - 1, y + 2); j++) for (let i = Math.max(0, x - 2); i <= Math.min(P - 1, x + 2); i++) { s += a[j * P + i]; n++; }
      o[y * P + x] = a[y * P + x] - s / n;
    }
    return o;
  }
  function centred(a, floor) {
    const n = a.length; let m = 0, s = 0;
    for (let i = 0; i < n; i++) m += a[i] / n;
    const v = a.map(e => e - m); for (let i = 0; i < n; i++) s += v[i] * v[i];
    return { v, s, e: floor * floor * n };   // e: nearly flat pictures, where noise must not count as a pattern
  }
  function match(a, b) {   // 1 = the same pattern, 0 = unrelated
    let ab = 0; for (let i = 0; i < a.v.length; i++) ab += a.v[i] * b.v[i];
    return (ab + a.e) / Math.sqrt((a.s + a.e) * (b.s + a.e));
  }
  const view = (p, w) => { const x = part(p.g, 1, 0, ...w); return { light: centred(x, 2), edge: centred(detail(x), 1) }; };
  function worst(a, b) {   // both brought to the same brightness and contrast, then compared in 5 x 5 overlapping spots
    const n = a.length, fit = v => { let m = 0, s = 0; for (const e of v) m += e / n; for (const e of v) s += (e - m) ** 2 / n; s = Math.sqrt(s) + 4; return v.map(e => (e - m) / s); };
    const x = fit(a), y = fit(b); let top = 0;
    for (let j = 0; j + 8 <= P; j += 4) for (let i = 0; i + 8 <= P; i += 4) {
      let s = 0; for (let v = j; v < j + 8; v++) for (let u = i; u < i + 8; u++) s += (x[v * P + u] - y[v * P + u]) ** 2;
      top = Math.max(top, Math.sqrt(s / 64));
    }
    return top;
  }
  // s = how far each side is cut: above 0 cuts picture a, below 0 cuts picture b.
  const cut = (s, d) => { const f = v => Math.max(0, d * v); return [f(s[0]), f(s[1]), 1 - f(s[2]), 1 - f(s[3])]; };
  const score = (s, x, y) => { const light = match(x.light, y.light), edge = match(x.edge, y.edge); return { s, light, edge, sum: light + edge }; };
  const at = (a, b, s) => score(s, view(a, cut(s, 1)), view(b, cut(s, -1)));
  const MOVES = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1], [1, 0, -1, 0], [0, 1, 0, -1]];
  const STARTS = [[0, 0, 0, 0], ...[.08, -.08, .16, -.16].map(k => [k, k, k, k]), ...MOVES.slice(0, 4).flatMap(m => [.15, -.15].map(d => m.map(v => v * d)))];
  const MIRROR = STARTS.map(s => STARTS.findIndex(o => o.every((v, i) => v === -s[i] || !v && !s[i])));   // cutting b by s is cutting a by -s
  const NEAR = .55;   // below this before lining up, two pictures are never the same
  /** How alike two pictures are, after lining them up. */
  function compare(a, b) {
    // Try both whole, then one a bit smaller, then one side cut off; refine the two most promising.
    const seen = STARTS.map((s, i) => score(s, a.starts[i], b.starts[MIRROR[i]])).sort((p, q) => q.sum - p.sum);
    let best = seen[0];
    if (best.sum > NEAR) for (let r0 of seen.slice(0, 2)) {
      search: for (const step of [.08, .04, .02]) for (let round = 0, better = true; better && round < 4; round++) {
        better = false;
        for (const m of MOVES) for (const d of [step, -step]) {
          const s = r0.s.map((v, i) => v + m[i] * d); if (s.some(v => Math.abs(v) > .25)) continue;
          const r = at(a, b, s); if (r.sum > r0.sum + .001) { r0 = r; better = true; }
        }
        if (step === .08 && !better && r0.sum < 1.1) break search;   // still nothing alike after the big steps
      }
      if (r0.sum > best.sum) best = r0;
      if (best.sum > 1.8) break;
    }
    // The spot that differs most: a raised arm changes little of the whole picture, but all of one spot.
    const x = part(a.g, 1, 0, ...cut(best.s, 1)), y = part(b.g, 1, 0, ...cut(best.s, -1)), spot = worst(x, y);
    let tint = 0, hue = 0;
    for (const k of [0, 1]) {
      const u = part(a.c, 2, k, ...cut(best.s, 1)), v = part(b.c, 2, k, ...cut(best.s, -1)); let d = 0;
      for (let i = 0; i < u.length; i++) d += (u[i] - v[i]) / u.length;
      for (let i = 0; i < u.length; i++) hue += Math.abs(u[i] - v[i] - d) / u.length;
      tint += Math.abs(d);
    }
    return { near: seen[0].sum, light: best.light, edge: best.edge, spot, hue, tint, same: best.light >= LIGHT && best.edge >= DETAIL && spot <= SPOT && hue <= HUE && tint <= TINT };
  }
  /** Groups of alike files. `order` lists the files from best to worst: each group starts with its best one, and
   *  the others are alike to that one. No two first ones are ever alike. */
  function groups(order, alike) {
    const left = [...order], out = [];
    while (left.length) {
      const lead = left.shift(), g = [lead];
      for (let i = 0; i < left.length;) alike(lead, left[i]) ? g.push(left.splice(i, 1)[0]) : i++;
      if (g.length > 1) out.push(g);
    }
    return out;
  }
  return { read, fromPixels, compare, groups };
})();
