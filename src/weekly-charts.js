// SVG chart builders for the weekly email (see Weekly-Report.md).
//
// Pure functions: numbers in, SVG text out. src/png.js turns the SVG into a
// PNG (email apps will not show inline SVG). Every chart has a vertical axis
// with plain tick labels and a left-hand axis title. Fonts: the SVG names
// "Liberation Sans", which is the font bundled in src/vendor.

export const PAL = {
  ink: '#1c2b24', paper: '#f6f4ee', green: '#2f4b3c', ember: '#c1562f',
  brass: '#a68a4a', line: '#d8d2c2', muted: '#5b665f', grid: '#e8e3d6'
};
const FONT = "Liberation Sans, Arial, sans-serif";

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function fmtNum(n) {
  const v = Math.round(Number(n) || 0);
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Smallest "nice" top-of-axis for a value, with 3-5 even steps.
// Returns { max, step }.
export function niceAxis(v) {
  let best = null;
  for (let k = 0; k <= 6; k++) {
    [1, 2, 2.5, 3, 4, 5].forEach(function(m) {
      const step = m * Math.pow(10, k);
      if (step !== Math.floor(step)) return; // whole-number ticks only (these are counts)
      if ((m === 3 || m === 4) && k > 0) return; // 3s and 4s only for small counts; bigger axes use rounder steps
      [3, 4, 5].forEach(function(n) {
        if (step * n >= v) {
          const cand = [step * n, -n, step];
          if (!best || cand[0] < best[0] || (cand[0] === best[0] && cand[1] < best[1])) best = cand;
        }
      });
    });
  }
  if (!best) return { max: 5, step: 1 };
  return { max: best[0], step: best[2] };
}

function frame(w, h, axis, ylabel) {
  const ml = 56, mr = 12, mt = 14, mb = 28;
  const pw = w - ml - mr, ph = h - mt - mb;
  const out = [];
  for (let t = 0; t <= axis.max + 1e-9; t += axis.step) {
    const y = mt + ph - ph * t / axis.max;
    out.push('<line x1="' + ml + '" y1="' + y.toFixed(1) + '" x2="' + (w - mr) + '" y2="' + y.toFixed(1) +
      '" stroke="' + (t ? PAL.grid : PAL.line) + '" stroke-width="1"/>');
    out.push('<text x="' + (ml - 8) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="' + PAL.muted + '">' + fmtNum(t) + '</text>');
  }
  const cy = (mt + ph / 2).toFixed(1);
  out.push('<text x="11" y="' + cy + '" transform="rotate(-90 11 ' + cy + ')" text-anchor="middle" font-size="11" fill="' + PAL.muted + '">' + esc(ylabel) + '</text>');
  return { svg: out.join(''), ml: ml, mt: mt, pw: pw, ph: ph };
}

function open(w, h, title) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h +
    '" role="img" aria-label="' + esc(title) + '" font-family="' + FONT + '"><rect width="' + w + '" height="' + h + '" fill="#ffffff"/>';
}

function roundedBar(x, y, w, h, fill) {
  if (h <= 0) return '';
  const r = Math.min(4, h, w / 2);
  return '<path d="M' + x + ',' + (y + h) + ' V' + (y + r) + ' Q' + x + ',' + y + ' ' + (x + r) + ',' + y + ' H' + (x + w - r) +
    ' Q' + (x + w) + ',' + y + ' ' + (x + w) + ',' + (y + r) + ' V' + (y + h) + ' Z" fill="' + fill + '"/>';
}

// Vertical bars with an optional "same day last week" tick on each bar.
// opts: { values, labels, ylabel, prior (array|null), highlight (index|null),
//         w, h, title, ymax }
// A null value draws no bar and no number (a day with no data).
export function barChart(opts) {
  const w = opts.w || 644, h = opts.h || 210;
  const vals = opts.values;
  const prior = opts.prior || null;
  const all = vals.concat(prior || []).filter(function(v) { return typeof v === 'number'; });
  const axis = niceAxis(Math.max.apply(null, all.concat([1])));
  if (opts.ymax && opts.ymax > axis.max) { axis.max = opts.ymax; }
  const f = frame(w, h, axis, opts.ylabel || '');
  const o = [open(w, h, opts.title || 'chart'), f.svg];
  const n = vals.length;
  const slot = f.pw / n;
  const bw = Math.min(34, slot * 0.56);
  vals.forEach(function(v, i) {
    const x = f.ml + slot * i + (slot - bw) / 2;
    const hl = opts.highlight === i;
    if (typeof v === 'number') {
      const bh = f.ph * v / axis.max;
      const y = f.mt + f.ph - bh;
      o.push(roundedBar(+x.toFixed(1), +y.toFixed(1), +bw.toFixed(1), +bh.toFixed(1), PAL.green));
      o.push('<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (y - 5).toFixed(1) + '" text-anchor="middle" font-size="11" font-weight="' + (hl ? 700 : 400) + '" fill="' + PAL.ink + '">' + fmtNum(v) + '</text>');
    }
    o.push('<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (h - 9) + '" text-anchor="middle" font-size="11" font-weight="' + (hl ? 700 : 400) + '" fill="' + PAL.muted + '">' + esc(opts.labels[i]) + '</text>');
    if (prior && typeof prior[i] === 'number') {
      const py = f.mt + f.ph - f.ph * prior[i] / axis.max;
      o.push('<line x1="' + (x - 5).toFixed(1) + '" y1="' + py.toFixed(1) + '" x2="' + (x + bw + 5).toFixed(1) + '" y2="' + py.toFixed(1) +
        '" stroke="' + PAL.brass + '" stroke-width="3" stroke-linecap="round"/>');
    }
  });
  o.push('</svg>');
  return o.join('');
}

// A line over time with a dot and number at each point.
// opts: { values, labels, ylabel, w, h, title }
export function lineChart(opts) {
  const w = opts.w || 644, h = opts.h || 200;
  const vals = opts.values;
  const axis = niceAxis(Math.max.apply(null, vals.concat([1])));
  const f = frame(w, h, axis, opts.ylabel || '');
  const o = [open(w, h, opts.title || 'trend'), f.svg];
  const n = vals.length;
  const pts = vals.map(function(v, i) {
    const x = n > 1 ? f.ml + f.pw * (i + 0.5) / n : f.ml + f.pw / 2;
    return { x: x, y: f.mt + f.ph - f.ph * v / axis.max, v: v };
  });
  if (n > 1) {
    o.push('<polyline fill="none" stroke="' + PAL.green + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="' +
      pts.map(function(p) { return p.x.toFixed(1) + ',' + p.y.toFixed(1); }).join(' ') + '"/>');
  }
  pts.forEach(function(p, i) {
    o.push('<circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="4.5" fill="' + PAL.green + '" stroke="#ffffff" stroke-width="2"/>');
    o.push('<text x="' + p.x.toFixed(1) + '" y="' + (p.y - 10).toFixed(1) + '" text-anchor="middle" font-size="11" font-weight="' + (i === n - 1 ? 700 : 400) + '" fill="' + PAL.ink + '">' + fmtNum(p.v) + '</text>');
    o.push('<text x="' + p.x.toFixed(1) + '" y="' + (h - 9) + '" text-anchor="middle" font-size="11" fill="' + PAL.muted + '">' + esc(opts.labels[i]) + '</text>');
  });
  o.push('</svg>');
  return o.join('');
}
