/* TimingPad — iPad 無邊際手寫筆記＋可編輯時序圖（PWA）
 *
 * 筆記檔（.timingpad.json）：
 *   { app:'TimingPad', version:2, title, strokes:[...], items:[...] }
 *   stroke：{ t:'pen'|'mono'|'hl', c:顏色, w:粗細, pr:1 表示依 Pencil 壓力變粗細, p:[x, y, 壓力, ...] }（頁面座標）
 *   item  ：{ id, type:'timing', x, y, doc }（時序圖卡片左上角的頁面座標）
 *           { id, type:'mindmap', x, y, doc }（心智圖卡片；doc 見「心智圖」一節）
 *
 * 時序圖 doc：
 *   { title, cycles, sub, slotW, axis: 2, signals:[...] }
 *   cycles：時間格數，刻度標在格線上（0、1、2…），一格就是最小的一步，時脈預設週期 2 格（參考 TimeGen）；
 *   sub：轉態可以對齊到一格的幾分之一（1、2、4），預設 1；slotW：每個細分格的寬度（px），
 *           同時決定時序圖放在筆記上的大小；
 *   axis：2 表示已經是上面這種時間軸。沒有這個欄位的是舊版（一格 = 一個時脈週期，再細分成 sub 份），
 *           讀進來時把每個細分格升級成一格，時脈的週期與位移乘上 sub，畫出來的波形不變
 *   signal：
 *     clock { period, duty(%), offset, arrow }   period 與 offset 以「格」為單位
 *     bit   { v: ['0'|'1'|'z'|'x', ...] }        長度 = cycles * sub
 *     bit、bus 可以有 delay（單位：格，0～0.9）：所有轉態畫在格線右邊這麼多，
 *           表示時脈邊緣之後過一小段時間訊號才變；資料仍然對齊格線
 *     bus   { segs: [{ s, e, k:'v'|'z'|'x', v }] } 以細分格為單位、首尾相接蓋滿整條
 */
'use strict';
(() => {
  // ---------- 常數 ----------
  const APP_VERSION = '0.22.0';
  const NB_KEY = 'timingpad.notebook.v2';
  const UI_KEY = 'timingpad.ui.v2';
  const OLD_DOC_KEY = 'timingpad.doc.v1';
  const OLD_SKETCH_KEY = 'timingpad.sketch.v1';
  const ROW_H = 44;
  const NAME_W = 132;
  const RULER_H = 28;
  const CARD_PAD = 16;       // 時序圖卡片（匯出圖）的外邊距
  const CARD_TITLE_H = 30;   // 有標題時，標題列的高度
  const MIN_SW = 4;
  const MAX_SW = 96;
  const MAX_CYCLES = 2048;
  const DEFAULT_SW = 22;
  const MAX_HISTORY = 200;
  const INK = '#1d2b3a';
  const COLORS = ['#1d2b3a', '#c0392b', '#1f6feb', '#1a7f37', '#9a6700', '#8250df'];
  // 筆盒的預設顏色（排法照無邊記：黃、黑、紅、藍、綠，最後一格是自選色）
  const SK_COLORS = ['#f5c400', '#1d2b3a', '#d93025', '#1f6feb', '#1a7f37'];
  const HEX = /^#[0-9a-f]{6}$/i;
  // 筆、單線筆的五種粗細（再點一下筆可以選）：每一級約 1.5 倍。
  // 0.15 以前是 1、1.5、3、6、10，中間兩級差 2 倍，相鄰兩級寫出來粗細差太多
  const SK_SIZES = [1, 1.5, 2.2, 3.3, 5];
  const HL_SIZES = [6, 9, 13, 19, 28];      // 螢光筆的五種粗細
  const ERASE_SIZES = [3, 6, 10, 16, 26];   // 橡皮擦的五種半徑（螢幕像素）
  // 便利貼的顏色（照無邊記：黃、綠、藍、粉紅、紫、橘）
  const STICKY_COLORS = ['#fbe38e', '#bfe8b0', '#b9dcfb', '#fac4d6', '#d9c8f5', '#fcd1a4'];
  const SK_MIN_K = 0.15;
  const SK_MAX_K = 5;
  const FONT = "-apple-system, 'Segoe UI', 'Noto Sans TC', 'Microsoft JhengHei', sans-serif";
  const MONO = "ui-monospace, Menlo, Consolas, 'Courier New', monospace";
  const BIT_VALUES = ['0', '1', 'z', 'x'];
  const TYPE_LABEL = { clock: 'CLK', bit: 'SIG', bus: 'BUS' };

  const $ = (sel) => document.querySelector(sel);
  // 筆記
  const stage = $('#stage');
  const canvas = $('#sketchCanvas');
  const sctx = canvas.getContext('2d');
  // 墨水層：正在寫的那一筆
  const inkLayer = $('#inkLayer');
  const ink = $('#inkCanvas');
  const ictx = ink.getContext('2d');
  const tip = $('#tipCanvas');
  const tctx = tip.getContext('2d');
  const diagEl = $('#diag');
  const hintEl = $('#hint');
  const zoomBtn = $('#zoomBtn');
  // 編輯器
  const board = $('#board');
  const ruler = $('#ruler');
  const wave = $('#wave');
  const names = $('#names');
  const edHintEl = $('#edHint');
  // 共用
  const fileInput = $('#fileInput');
  const mergeInput = $('#mergeInput');
  const dlg = $('#dlg');
  const dlgTitle = $('#dlgTitle');
  const dlgBody = $('#dlgBody');
  const dlgActions = $('#dlgActions');

  const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const TOUCH = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches;

  // ---------- 小工具 ----------
  const uid = () => Math.random().toString(36).slice(2, 9);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const num = (v, lo, hi, dflt) => {
    if (v === '' || v == null) return dflt;
    const n = Number(v);
    return Number.isFinite(n) ? clamp(n, lo, hi) : dflt;
  };
  const int = (v, lo, hi, dflt) => Math.round(num(v, lo, hi, dflt));
  const r1 = (n) => Math.round(n * 10) / 10;
  const r2 = (n) => Math.round(n * 100) / 100;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const deepCopy = (o) => JSON.parse(JSON.stringify(o));
  // 用 SVG 畫成卡片、點了開編輯器的項目：時序圖與心智圖
  const isVis = (it) => it.type === 'timing' || it.type === 'mindmap';

  function distToSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  }

  // =====================================================================
  //  時序圖資料
  // =====================================================================
  function sampleDoc() {
    const cycles = 32;
    const sub = 1;
    const n = cycles * sub;
    const sdiBits = [1, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 1, 1];
    const sdoBits = [0, 1, 1, 0, 1, 0, 0, 1];
    const fill = (f) => Array.from({ length: n }, (_, i) => f(i));
    return {
      title: 'SPI 範例',
      cycles,
      sub,
      slotW: DEFAULT_SW,
      axis: 2,
      signals: [
        { id: uid(), type: 'bit', name: 'CS', color: INK, v: fill((i) => (i < 2 || i >= 30 ? '1' : '0')) },
        { id: uid(), type: 'clock', name: 'SCLK', color: '#1f6feb', period: 2, duty: 50, offset: 0, arrow: 'rise' },
        { id: uid(), type: 'bit', name: 'SDI', color: INK,
          v: fill((i) => (i < 3 || i >= 29 ? 'z' : String(sdiBits[(i - 3) >> 1]))) },
        { id: uid(), type: 'bit', name: 'SDO', color: INK,
          v: fill((i) => (i < 3 || i >= 29 ? 'z' : i < 13 ? 'x' : String(sdoBits[(i - 13) >> 1]))) },
        { id: uid(), type: 'bus', name: 'DATA[7:0]', color: '#1a7f37',
          segs: [
            { s: 0, e: 3, k: 'z', v: '' },
            { s: 3, e: 19, k: 'v', v: '0xA5' },
            { s: 19, e: 29, k: 'v', v: '0x3C' },
            { s: 29, e: 32, k: 'z', v: '' },
          ] },
      ],
    };
  }

  function blankDoc() {
    const cycles = 16;
    const sub = 1;       // 轉態對齊整格線；要落在半格，在工具列的「對齊」切換
    return {
      title: '',
      cycles,
      sub,
      slotW: DEFAULT_SW * 2,
      axis: 2,
      signals: [
        { id: uid(), type: 'clock', name: 'CLK', color: '#1f6feb', period: 2, duty: 50, offset: 0, arrow: 'rise' },
        { id: uid(), type: 'bit', name: 'SIG1', color: INK, v: Array(cycles * sub).fill('0') },
      ],
    };
  }

  function fitLen(v, n, fill) {
    const out = v.slice(0, n);
    const last = out.length ? out[out.length - 1] : fill;
    while (out.length < n) out.push(last);
    return out;
  }

  // 把 BUS 段落整理成「依序、不重疊、蓋滿 [0, n)」
  function fixSegs(segs, n) {
    const list = (Array.isArray(segs) ? segs : [])
      .map((g) => ({
        s: Math.round(Number(g.s)),
        e: Math.round(Number(g.e)),
        k: ['v', 'z', 'x'].includes(g.k) ? g.k : 'v',
        v: String(g.v ?? ''),
      }))
      .filter((g) => Number.isFinite(g.s) && Number.isFinite(g.e))
      .sort((a, b) => a.s - b.s);
    const out = [];
    let pos = 0;
    for (const g of list) {
      const s = Math.max(g.s, pos);
      const e = Math.min(g.e, n);
      if (e <= s) continue;
      if (s > pos) {
        if (out.length) out[out.length - 1].e = s;
        else out.push({ s: pos, e: s, k: 'v', v: '' });
      }
      out.push({ ...g, s, e });
      pos = e;
    }
    if (pos < n) {
      if (out.length) out[out.length - 1].e = n;
      else out.push({ s: 0, e: n, k: 'v', v: '' });
    }
    return out;
  }

  // 轉態延遲（格）。0 就不存這個欄位
  const MAX_DELAY = 0.9;
  function delayOf(s) {
    const v = r2(num(s.delay, 0, MAX_DELAY, 0));
    return v > 0 ? { delay: v } : {};
  }

  function normalizeDoc(d) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.signals)) throw new Error('不是 TimingPad 的時序圖');
    let cycles = int(d.cycles, 1, MAX_CYCLES, 16);
    let sub = [1, 2, 4].includes(Number(d.sub)) ? Number(d.sub) : 2;
    // 舊版的時間軸：每個細分格升級成一格，時脈的週期與位移跟著乘上 sub（波形不變）
    const scale = d.axis === 2 ? 1 : sub;
    if (scale > 1) {
      cycles = Math.min(MAX_CYCLES, cycles * sub);
      sub = 1;
    }
    const out = {
      title: String(d.title ?? ''),
      cycles,
      sub,
      slotW: int(d.slotW, MIN_SW, MAX_SW, DEFAULT_SW),
      axis: 2,
      signals: [],
    };
    const n = out.cycles * out.sub;
    const seen = new Set();
    for (const s of d.signals) {
      if (!s || typeof s !== 'object') continue;
      let id = typeof s.id === 'string' && s.id ? s.id : uid();
      while (seen.has(id)) id = uid();
      seen.add(id);
      const base = {
        id,
        name: String(s.name ?? ''),
        color: /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : INK,
      };
      if (s.type === 'clock') {
        out.signals.push({
          ...base,
          type: 'clock',
          period: Math.min(1000, num(s.period, 0.1, 1000, 1) * scale),
          duty: num(s.duty, 1, 99, 50),
          offset: clamp(num(s.offset, -1000, 1000, 0) * scale, -1000, 1000),
          arrow: ['rise', 'fall', 'none'].includes(s.arrow) ? s.arrow : 'rise',
        });
      } else if (s.type === 'bit') {
        const v = Array.isArray(s.v) ? s.v.map((x) => (BIT_VALUES.includes(x) ? x : 'x')) : [];
        out.signals.push({ ...base, type: 'bit', v: fitLen(v, n, '0'), ...delayOf(s) });
      } else if (s.type === 'bus') {
        out.signals.push({ ...base, type: 'bus', segs: fixSegs(s.segs, n), ...delayOf(s) });
      }
    }
    return out;
  }

  // 改時間格數或細分數時，把既有內容換算到新的細分格
  function resampleDoc(d, newCycles, newSub) {
    const a = d.sub;
    const oldN = d.cycles * a;
    const n = newCycles * newSub;
    for (const s of d.signals) {
      if (s.type === 'bit') {
        const v = [];
        for (let i = 0; i < n; i++) {
          const oi = Math.floor(((i + 0.5) * a) / newSub);
          v.push(s.v[Math.min(oi, oldN - 1)]);
        }
        s.v = v;
      } else if (s.type === 'bus') {
        s.segs = fixSegs(
          s.segs.map((g) => ({ ...g, s: Math.round((g.s * newSub) / a), e: Math.round((g.e * newSub) / a) })),
          n,
        );
      }
    }
    d.cycles = newCycles;
    d.sub = newSub;
  }

  // =====================================================================
  //  時序圖 SVG
  // =====================================================================
  function levels(top) {
    const pad = Math.round(ROW_H * 0.22);
    return { yH: top + pad, yL: top + ROW_H - pad, yM: top + ROW_H / 2 };
  }

  function defsSVG() {
    return '<pattern id="tp-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
      '<rect width="6" height="6" fill="#f3f5f7"/>' +
      '<line x1="0" y1="0" x2="0" y2="6" stroke="#9aa5b1" stroke-width="1.5"/></pattern>';
  }

  // runs：[{ a, b, v }]，a、b 為像素
  function levelSVG(runs, top, color) {
    const { yH, yL, yM } = levels(top);
    const Y = (v) => (v === '1' ? yH : v === '0' ? yL : yM);
    let d = '';
    let pen = false;
    let xs = '';
    for (const r of runs) {
      if (r.v === 'x') {
        xs += `<rect x="${r2(r.a)}" y="${yH}" width="${r2(r.b - r.a)}" height="${yL - yH}" ` +
          `fill="url(#tp-hatch)" stroke="${color}" stroke-width="1.2"/>`;
        pen = false;
        continue;
      }
      const y = Y(r.v);
      d += pen ? `V${y}` : `M${r2(r.a)} ${y}`;
      d += `H${r2(r.b)}`;
      pen = true;
    }
    return xs + (d ? `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="square"/>` : '');
  }

  // dx：轉態延遲（px）。中間的轉態往右移 dx，頭尾留在原位
  function bitRunsPx(v, sw, dx = 0) {
    const runs = [];
    const W = v.length * sw;
    const X = (i) => (i === 0 ? 0 : i === v.length ? W : Math.min(W, i * sw + dx));
    let s = 0;
    for (let i = 1; i <= v.length; i++) {
      if (i === v.length || v[i] !== v[s]) {
        if (X(i) > X(s)) runs.push({ a: X(s), b: X(i), v: v[s] });
        s = i;
      }
    }
    return runs;
  }

  function clockLevel(sig, t) {
    return ((((t - sig.offset) / sig.period) % 1) + 1) % 1 < sig.duty / 100 ? '1' : '0';
  }

  // 時脈以連續時間計算（單位：格），不受細分格限制
  function clockRuns(sig, T) {
    const P = sig.period;
    const D = sig.duty / 100;
    const O = sig.offset;
    const edges = [];
    const k0 = Math.floor(-O / P) - 1;
    const k1 = Math.ceil((T - O) / P) + 1;
    for (let k = k0; k <= k1; k++) {
      const tr = O + k * P;
      const tf = tr + D * P;
      if (tr > 1e-9 && tr < T - 1e-9) edges.push({ t: tr, type: 'rise' });
      if (tf > 1e-9 && tf < T - 1e-9) edges.push({ t: tf, type: 'fall' });
    }
    edges.sort((a, b) => a.t - b.t);
    const pts = [0, ...edges.map((e) => e.t), T];
    const runs = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (b - a > 1e-9) runs.push({ a, b, v: clockLevel(sig, (a + b) / 2) });
    }
    return { runs, edges };
  }

  function clockSVG(sig, top, cw, T) {
    const { runs, edges } = clockRuns(sig, T);
    let out = levelSVG(runs.map((r) => ({ a: r.a * cw, b: r.b * cw, v: r.v })), top, sig.color);
    if (sig.arrow !== 'none') {
      const { yM } = levels(top);
      for (const e of edges) {
        if (e.type !== sig.arrow) continue;
        const x = r2(e.t * cw);
        out += e.type === 'rise'
          ? `<path d="M${x - 4} ${yM + 3}L${x + 4} ${yM + 3}L${x} ${yM - 4}Z" fill="${sig.color}"/>`
          : `<path d="M${x - 4} ${yM - 3}L${x + 4} ${yM - 3}L${x} ${yM + 4}Z" fill="${sig.color}"/>`;
      }
    }
    return out;
  }

  function busSVG(sig, top, sw, n, dx = 0) {
    const { yH, yL, yM } = levels(top);
    const c = sig.color;
    let out = '';
    const X = (i) => (i === 0 ? 0 : i === n ? n * sw : Math.min(n * sw, i * sw + dx));
    for (const g of sig.segs) {
      const xa = X(g.s);
      const xb = X(g.e);
      const w = xb - xa;
      if (w <= 0) continue;
      const d = Math.min(6, w / 3);
      const dl = g.s === 0 ? 0 : d;
      const dr = g.e === n ? 0 : d;
      if (g.k === 'z') {
        out += `<path d="M${r2(xa)} ${yM}H${r2(xb)}" fill="none" stroke="${c}" stroke-width="1.6"/>`;
        continue;
      }
      const pts = [];
      if (dl) pts.push([xa, yM], [xa + dl, yH]); else pts.push([xa, yH]);
      if (dr) pts.push([xb - dr, yH], [xb, yM], [xb - dr, yL]); else pts.push([xb, yH], [xb, yL]);
      if (dl) pts.push([xa + dl, yL]); else pts.push([xa, yL]);
      const fill = g.k === 'x' ? 'fill="url(#tp-hatch)"' : `fill="${c}" fill-opacity="0.07"`;
      out += `<polygon points="${pts.map((p) => `${r2(p[0])},${r2(p[1])}`).join(' ')}" ${fill} ` +
        `stroke="${c}" stroke-width="1.4" stroke-linejoin="round"/>`;
      if (g.k === 'v' && g.v) {
        const room = w - dl - dr - 6;
        const charW = 7.2;
        let label = g.v;
        if (label.length * charW > room) {
          const fit = Math.floor(room / charW) - 1;
          label = fit >= 1 ? `${label.slice(0, fit)}…` : '';
        }
        if (label) {
          out += `<text x="${r2((xa + xb) / 2 + (dl - dr) / 2)}" y="${yM}" dy="0.35em" text-anchor="middle" ` +
            `font-family="${MONO}" font-size="12" fill="${INK}">${esc(label)}<title>${esc(g.v)}</title></text>`;
        }
      }
    }
    return out;
  }

  // 刻度標在格線上（0、1、2…）：數字是時間點，不是第幾格
  function rulerSVG(cw, cycles) {
    const step = cw >= 26 ? 1 : cw >= 13 ? 2 : cw >= 6 ? 5 : 10;
    let ticks = '';
    let big = '';
    let labels = '';
    for (let c = 0; c <= cycles; c++) {
      const x = c * cw + 0.5;
      if (c % 5 === 0) big += `M${x} ${RULER_H - 10}V${RULER_H}`;
      else ticks += `M${x} ${RULER_H - 6}V${RULER_H}`;
      if (c % step === 0) {
        const anchor = c === 0 ? 'start' : c === cycles ? 'end' : 'middle';
        const tx = c === 0 ? 2 : c === cycles ? r2(x - 2) : x;
        labels += `<text x="${tx}" y="${RULER_H - 13}" text-anchor="${anchor}" font-size="11" ` +
          `fill="#6b7785">${c}</text>`;
      }
    }
    return `<path d="${ticks}" stroke="#9aa5b1" stroke-width="1"/>` +
      `<path d="${big}" stroke="#5b6672" stroke-width="1"/>${labels}`;
  }

  function waveSVG(d, sw, W, H, opt) {
    const n = d.cycles * d.sub;
    const cw = sw * d.sub;
    let s = '';
    if (opt.sel) {
      const i = d.signals.findIndex((x) => x.id === opt.sel);
      if (i >= 0) s += `<rect x="0" y="${i * ROW_H}" width="${W}" height="${ROW_H}" fill="#eaf2ff"/>`;
    }
    if (opt.showSub && d.sub > 1 && sw >= 8) {
      let p = '';
      for (let i = 1; i < n; i++) if (i % d.sub) p += `M${i * sw + 0.5} 0V${H}`;
      if (p) s += `<path d="${p}" stroke="#eef1f4" stroke-width="1"/>`;
    }
    // 每 5 格的格線深一點，方便數時間
    let grid = '';
    let grid5 = '';
    for (let c = 0; c <= d.cycles; c++) {
      if (c % 5 === 0) grid5 += `M${c * cw + 0.5} 0V${H}`;
      else grid += `M${c * cw + 0.5} 0V${H}`;
    }
    s += `<path d="${grid}" stroke="#d7dde3" stroke-width="1" stroke-dasharray="3 3"/>` +
      `<path d="${grid5}" stroke="#aab4bf" stroke-width="1" stroke-dasharray="3 3"/>`;
    let rows = '';
    for (let i = 1; i <= d.signals.length; i++) rows += `M0 ${i * ROW_H - 0.5}H${W}`;
    if (rows) s += `<path d="${rows}" stroke="#f0f2f4" stroke-width="1"/>`;
    // 每條訊號的轉態延遲（px）
    const dxOf = (sig) => (sig && sig.type !== 'clock' ? (sig.delay || 0) * cw : 0);
    const XD = (i, dx) => (i <= 0 ? 0 : i >= n ? n * sw : Math.min(n * sw, i * sw + dx));
    if (opt.preview) {
      const p = opt.preview;
      const dx = dxOf(d.signals[p.row]);
      const x0 = XD(p.a, dx);
      const x1 = XD(p.b, dx);
      s += `<rect x="${r2(x0)}" y="${p.row * ROW_H + 2}" width="${r2(Math.max(0, x1 - x0))}" height="${ROW_H - 4}" rx="4" ` +
        'fill="rgba(31,111,235,0.14)" stroke="#1f6feb" stroke-width="1"/>';
    }
    d.signals.forEach((sig, i) => {
      const top = i * ROW_H;
      if (sig.type === 'clock') s += clockSVG(sig, top, cw, d.cycles);
      else if (sig.type === 'bit') s += levelSVG(bitRunsPx(sig.v, sw, dxOf(sig)), top, sig.color);
      else if (sig.type === 'bus') s += busSVG(sig, top, sw, n, dxOf(sig));
    });
    if (opt.edge) {
      const x = r2(XD(opt.edge.x, dxOf(d.signals[opt.edge.row]))) + 0.5;
      const y = opt.edge.row * ROW_H;
      s += `<path d="M${x} ${y + 3}V${y + ROW_H - 3}" stroke="#1f6feb" stroke-width="3" stroke-linecap="round"/>`;
    }
    return s;
  }

  // 訊號名稱欄的寬度：預設 NAME_W，名稱太長（例如 TxDetectRx/Loopback 加上前綴）就加寬到放得下，最多 MAX_NAME_W。
  // extra：名稱以外佔的寬度（匯出的圖右邊留 12px＋左邊一點空；編輯器還有色點和 SIG／BUS 標籤）
  const MAX_NAME_W = 360;
  let lastNameW = 0;
  let measureCtx = null;
  function textW(t, font) {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = font;
    return measureCtx.measureText(t).width;
  }
  function nameW(d, extra = 24, font = `600 13px ${FONT}`) {
    let m = 0;
    for (const s of d.signals) m = Math.max(m, textW(s.name, font));
    return clamp(Math.ceil(m + extra), NAME_W, MAX_NAME_W);
  }
  const edNameW = (d) => nameW(d, 72, `500 14px ${FONT}`);

  // 單張時序圖的完整 SVG（含標題、尺規、訊號名稱），匯出與筆記卡片共用
  function buildExport(d, sw, scale = 1) {
    const W = d.cycles * d.sub * sw + 1;
    const rows = d.signals.length;
    const H = Math.max(rows, 1) * ROW_H;
    const pad = CARD_PAD;
    const titleH = d.title ? CARD_TITLE_H : 0;
    const NW = nameW(d);
    const w = pad * 2 + NW + W;
    const h = pad * 2 + titleH + RULER_H + H;
    const top = pad + titleH;
    let nm = '';
    d.signals.forEach((s, i) => {
      nm += `<text x="${pad + NW - 12}" y="${top + RULER_H + i * ROW_H + ROW_H / 2}" dy="0.35em" ` +
        `text-anchor="end" font-size="13" font-weight="600" fill="${INK}">${esc(s.name)}</text>`;
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${r2(w * scale)}" height="${r2(h * scale)}" ` +
      `viewBox="0 0 ${w} ${h}" font-family="${FONT}">` +
      `<defs>${defsSVG()}</defs><rect width="${w}" height="${h}" fill="#ffffff"/>` +
      (d.title ? `<text x="${pad}" y="${pad + 18}" font-size="16" font-weight="700" fill="${INK}">${esc(d.title)}</text>` : '') +
      `<g transform="translate(${pad + NW},${top})">${rulerSVG(sw * d.sub, d.cycles)}` +
      `<path d="M0 ${RULER_H - 0.5}H${W}" stroke="#d8dee4" stroke-width="1"/></g>` +
      nm +
      `<g transform="translate(${pad + NW},${top + RULER_H})">${waveSVG(d, sw, W, H, { showSub: ui.showSub })}</g>` +
      '</svg>';
    return { svg, w, h };
  }

  // 轉成 WaveDrom 文字：一個字元 = 一個細分格。貼給 Claude 比截圖精準
  function waveDromText(d) {
    const n = d.cycles * d.sub;
    // 有轉態延遲的訊號：phase 是往右移幾個字元，note 用文字再講一次
    const delayNote = (s) => (s.delay > 0
      ? { phase: r2(-s.delay * d.sub), note: `所有轉態比格線（時脈邊緣）晚 ${s.delay} 格` }
      : {});
    const sigs = d.signals.map((s) => {
      let w = '';
      if (s.type === 'bit') {
        for (let i = 0; i < n; i++) w += i && s.v[i] === s.v[i - 1] ? '.' : s.v[i];
        return { name: s.name, wave: w, ...delayNote(s) };
      }
      if (s.type === 'bus') {
        const data = [];
        for (const g of s.segs) {
          w += (g.k === 'v' ? '=' : g.k) + '.'.repeat(g.e - g.s - 1);
          if (g.k === 'v') data.push(g.v);
        }
        return data.length ? { name: s.name, wave: w, data, ...delayNote(s) } : { name: s.name, wave: w, ...delayNote(s) };
      }
      const whole = (x) => Math.abs(x - Math.round(x)) < 1e-9;
      const exact = whole(s.period * d.sub) && whole(((s.period * s.duty) / 100) * d.sub) && whole(s.offset * d.sub);
      if (!exact) {
        // 邊緣沒落在字元邊界（例如最小 1 格、週期 1 格）：逐字元取樣會失真，改用時脈寫法
        const per = r2(s.period * d.sub);
        const o = { name: s.name, wave: (s.arrow === 'rise' ? 'P' : 'p') + '.'.repeat(Math.max(0, Math.ceil(d.cycles / s.period) - 1)), period: per };
        if (s.offset) o.phase = r2(-s.offset * d.sub);
        o.note = `一個 p = 一個週期（佔 ${per} 個字元），先高後低；週期 ${s.period} 格，duty ${s.duty}%` +
          (s.offset ? `，往右位移 ${s.offset} 格` : '') +
          (s.arrow === 'rise' ? '，上升緣有箭頭' : s.arrow === 'fall' ? '，下降緣有箭頭' : '');
        return o;
      }
      const lv = [];
      for (let i = 0; i < n; i++) lv.push(clockLevel(s, (i + 0.5) / d.sub));
      for (let i = 0; i < n; i++) {
        if (i && lv[i] === lv[i - 1]) { w += '.'; continue; }
        let ch = lv[i] === '1' ? 'h' : 'l';
        if (i && ((s.arrow === 'rise' && lv[i] === '1') || (s.arrow === 'fall' && lv[i] === '0'))) ch = ch.toUpperCase();
        w += ch;
      }
      return { name: s.name, wave: w };
    });
    let out = '{ "signal": [\n' + sigs.map((o) => `  ${JSON.stringify(o)}`).join(',\n') + '\n]';
    if (d.title) out += `,\n  "head": ${JSON.stringify({ text: d.title })}`;
    out += `,\n  "foot": ${JSON.stringify({ text: `每個字元 = ${d.sub === 1 ? '1' : `1/${d.sub}`} 格，共 ${d.cycles} 格` })}\n}`;
    return out;
  }

  // =====================================================================
  //  介面狀態
  // =====================================================================
  const ui = {
    // 編輯器
    slotW: DEFAULT_SW,
    tool: 'toggle',
    showSub: true,
    sel: null,
    preview: null,
    // 筆記
    mode: 'draw',          // 'draw' 畫圖（筆盒出現）｜'select' 選取、移動｜'arrow' 畫箭頭
    skTool: 'pen',         // 'pen' 筆｜'mono' 單線筆｜'hl' 螢光筆｜'eraser' 橡皮擦｜'lasso' 套索
    arrowHd: 'end',        // 新箭頭的樣式：'end'｜'both'｜'none'
    arrowRt: 'line',       // 'line' 直線（可拉彎）｜'elbow' 直角
    pen: { c: '#1d2b3a', s: 2 },   // 每支筆各自記得顏色與粗細（s 是 SK_SIZES 的索引）
    mono: { c: '#1d2b3a', s: 2 },
    hl: { c: '#f5c400', s: 2 },
    eraser: { m: 'object', s: 2 },  // m：'pixel' 像素橡皮擦（擦掉碰到的部分）｜'object' 物件橡皮擦（整條刪除）
    eraserBack: true,      // 橡皮擦停用約 1 秒就換回上一支筆
    penOnly: false,
    penSeen: false,
    predict: true,         // 筆尖預測：墨水往前多畫一小段，補上畫面延遲
    smooth: true,          // 手寫防抖：濾掉 Safari 整數座標造成的細小抖動
    shapeSnap: true,       // 畫完停住校正形狀（照 iPad 備忘錄、無邊記）
    snapHint: 0,           // 校正時的說明顯示過幾次（顯示三次就不再顯示）
    grid: true,
    view: { x: 0, y: 0, k: 1 },
    // 首頁（所有白板）
    screen: 'board',       // 上次停在哪：'board' 白板｜'gallery' 首頁
    boardId: null,         // 上次打開的白板
    gView: 'grid',         // 首頁的顯示方式：'grid' 圖像｜'list' 列表
    gSort: 'date',         // 'date' 依修改日期｜'name' 依名稱
  };
  let firstRun = false;
  let usedSinceLoad = false;   // 這次開啟後有沒有動過筆記（決定新版下載好時能不能直接重新載入）

  // 目前實際作用的工具：畫圖模式時是筆盒選的那支筆，其他就是模式本身
  const tool = () => (ui.mode === 'draw' ? ui.skTool : ui.mode);

  function loadUI() {
    try {
      const raw = localStorage.getItem(UI_KEY);
      firstRun = !raw;
      const o = JSON.parse(raw || '{}');
      if (['toggle', ...BIT_VALUES].includes(o.tool)) ui.tool = o.tool;
      if (typeof o.showSub === 'boolean') ui.showSub = o.showSub;
      if (typeof o.penOnly === 'boolean') ui.penOnly = o.penOnly;
      if (typeof o.penSeen === 'boolean') ui.penSeen = o.penSeen;
      if (typeof o.predict === 'boolean') ui.predict = o.predict;
      if (typeof o.smooth === 'boolean') ui.smooth = o.smooth;
      if (typeof o.shapeSnap === 'boolean') ui.shapeSnap = o.shapeSnap;
      if (Number.isFinite(o.snapHint)) ui.snapHint = o.snapHint;
      if (['draw', 'select', 'arrow'].includes(o.mode)) ui.mode = o.mode;
      else if (o.markup === false || o.skTool === 'select') ui.mode = 'select';   // 舊版的設定
      if (['end', 'both', 'none'].includes(o.arrowHd)) ui.arrowHd = o.arrowHd;
      if (['line', 'elbow'].includes(o.arrowRt)) ui.arrowRt = o.arrowRt;
      if (typeof o.grid === 'boolean') ui.grid = o.grid;
      if (['pen', 'mono', 'hl', 'eraser', 'lasso'].includes(o.skTool)) ui.skTool = o.skTool;
      // 0.6 以前粗細只有三種（索引 0～2），對應到現在五種的 1～3，畫出來一樣粗
      const oldSize = (v) => ([0, 1, 2].includes(v) ? v + 1 : null);
      const size = (v) => (o.sv >= 2 ? ([0, 1, 2, 3, 4].includes(v) ? v : null) : oldSize(v));
      for (const t of ['pen', 'mono', 'hl']) {
        if (o[t] && HEX.test(o[t].c)) ui[t].c = o[t].c;
        if (o[t] && size(o[t].s) !== null) ui[t].s = size(o[t].s);
      }
      // 0.17 以前預設是像素橡皮擦，存下來的多半只是預設值：從 0.18（設定版本 3）起才沿用
      if (o.sv >= 3 && o.eraser && ['pixel', 'object'].includes(o.eraser.m)) ui.eraser.m = o.eraser.m;
      if (typeof o.eraserBack === 'boolean') ui.eraserBack = o.eraserBack;
      if (o.eraser && [0, 1, 2, 3, 4].includes(o.eraser.s)) ui.eraser.s = o.eraser.s;
      if (HEX.test(o.skColor)) ui.pen.c = o.skColor;          // 舊版只有一組顏色與粗細
      if (oldSize(o.skSize) !== null) ui.pen.s = oldSize(o.skSize);
      if (o.view && [o.view.x, o.view.y, o.view.k].every(Number.isFinite)) {
        ui.view = { x: o.view.x, y: o.view.y, k: clamp(o.view.k, SK_MIN_K, SK_MAX_K) };
      }
      if (['board', 'gallery'].includes(o.screen)) ui.screen = o.screen;
      if (typeof o.boardId === 'string') ui.boardId = o.boardId;
      if (['grid', 'list'].includes(o.gView)) ui.gView = o.gView;
      if (['date', 'name'].includes(o.gSort)) ui.gSort = o.gSort;
    } catch { /* 用預設值 */ }
  }

  let uiSaveTimer = 0;
  function saveUI() {
    clearTimeout(uiSaveTimer);
    try {
      localStorage.setItem(UI_KEY, JSON.stringify({
        tool: ui.tool,
        showSub: ui.showSub,
        mode: ui.mode,
        skTool: ui.skTool,
        arrowHd: ui.arrowHd,
        arrowRt: ui.arrowRt,
        sv: 3,
        pen: ui.pen,
        mono: ui.mono,
        hl: ui.hl,
        eraser: ui.eraser,
        penOnly: ui.penOnly,
        penSeen: ui.penSeen,
        predict: ui.predict,
        smooth: ui.smooth,
        shapeSnap: ui.shapeSnap,
        eraserBack: ui.eraserBack,
        snapHint: ui.snapHint,
        grid: ui.grid,
        view: ui.view,
        screen: ui.screen,
        boardId: ui.boardId,
        gView: ui.gView,
        gSort: ui.gSort,
      }));
    } catch { /* 略過 */ }
  }
  function saveUISoon() {
    clearTimeout(uiSaveTimer);
    uiSaveTimer = setTimeout(saveUI, 500);
  }

  // ---------- 提示列 ----------
  let flashMsg = '';
  let flashTimer = 0;
  let storageFull = false;

  function flash(msg, ms = 5000) {
    flashMsg = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashMsg = '';
      updateHint();
    }, ms);
    updateHint();
  }

  // 第一次開啟時的操作說明（之後切換畫筆時也會短暫顯示對應的說明）
  function notebookHint() {
    if (tool() === 'select') {
      return '選取：拖曳可以移動，拖四角縮放；點方塊、箭頭或圖片會出現按鈕列，再點一下方塊或箭頭可以改文字。' +
        '拖箭頭中間的藍點可以拉彎。點時序圖或心智圖開啟編輯，拖曳空白處捲動；點上方的筆圖示回到畫圖。';
    }
    if (tool() === 'lasso') {
      return '套索：圈住手寫就會選起來（方塊、時序圖、圖片要整個圈進去）。拖曳框內移動；上方按鈕可以拷貝成圖片、' +
        '複製、刪除；點筆盒的顏色改手寫顏色。點框外重新圈選。';
    }
    if (tool() === 'arrow') {
      return '箭頭：從方框的邊、元件的接腳或狀態圓圈拖到另一個，就會黏在上面；拖回同一個狀態圓圈是自迴圈。' +
        '點一下方塊或箭頭可以加文字（轉移條件）。再按一次右下角的連線圖示結束。';
    }
    const draw = !TOUCH
      ? '滑鼠拖曳畫圖，滾輪捲動，Ctrl＋滾輪縮放'
      : ui.penOnly
        ? 'Pencil 畫圖；手指捲動、捏合縮放'
        : '單指或 Pencil 畫圖；兩指捲動、捏合縮放';
    return `${draw}。再點一下選中的筆可以換粗細，橡皮擦可以選像素或物件。要改時序圖，點它左上角的「編輯」；` +
      '右下角的連線圖示可以畫會黏住的箭頭。';
  }

  function editorHint() {
    const sig = ui.tool === 'toggle'
      ? 'SIG：點一下切換一格，點兩下翻到下一個轉態，拖曳連續畫，拖邊緣移動轉態'
      : `SIG：點或拖曳設成 ${ui.tool.toUpperCase()}，點兩下一路設到下一個轉態，拖邊緣移動轉態`;
    const nav = TOUCH ? '兩指拖曳捲動、捏合縮放' : 'Ctrl＋滾輪縮放';
    return `${sig}　·　BUS：點兩下加轉態，點一段直接打字，拖曳選範圍，拖邊緣改長度　·　CLK：點波形改週期　·　` +
      `點左側名稱可改名、排序、刪除　·　${nav}　·　按「完成」回到筆記`;
  }

  function updateHint() {
    const warn = storageFull
      ? '⚠ 筆記沒存進去（儲存空間不夠，或瀏覽器擋下），最近的修改可能會遺失；請用分享圖示的「儲存筆記檔」備份，或刪掉用不到的圖片。'
      : '';
    const msg = flashMsg || warn;
    // 筆記：浮動提示，沒有訊息就隱藏
    hintEl.textContent = msg;
    hintEl.classList.toggle('show', !!msg);
    hintEl.classList.toggle('warn', !flashMsg && !!warn);
    // 編輯器：底部說明列
    edHintEl.classList.toggle('warn', !!msg);
    edHintEl.textContent = msg || editorHint();
    // 心智圖編輯器的底部說明列
    const mh = document.getElementById('mmHint');
    if (mh) {
      mh.classList.toggle('warn', !!msg);
      mh.textContent = msg || mindHint();
    }
  }

  // =====================================================================
  //  對話框
  // =====================================================================
  let dlgOnClose = null;

  function openDialog({ title, html, actions, init, focus, onClose }) {
    dlgTitle.textContent = title;
    dlgBody.innerHTML = html;
    dlgActions.innerHTML = '';
    for (const a of actions) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      if (a.cls) b.className = a.cls;
      if (a.primary) b.dataset.primary = '1';
      b.addEventListener('click', () => {
        if (a.run && a.run(dlgBody) === false) return;
        closeDialog();
      });
      dlgActions.append(b);
    }
    dlgOnClose = onClose || null;
    if (init) init(dlgBody);
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    if (focus) {
      const el = dlgBody.querySelector(focus);
      if (el) { el.focus(); if (el.select) el.select(); }
    }
  }

  // 關閉時立刻收尾。瀏覽器的 close 事件是非同步送出的，
  // 若接著又開了下一個對話框，晚到的 close 事件不能去觸發新對話框的收尾
  function finishDialog() {
    const f = dlgOnClose;
    dlgOnClose = null;
    if (f) f();
  }

  function closeDialog() {
    if (dlg.open) dlg.close();
    finishDialog();
  }

  dlg.addEventListener('cancel', finishDialog);   // Esc
  dlg.addEventListener('close', () => {
    if (!dlg.open) finishDialog();
  });

  dlgBody.addEventListener('keydown', (e) => {
    // 中文輸入法選字時的 Enter 不算；文字框用 Shift＋Enter 換行
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && (e.target.matches('input') || (e.target.matches('textarea.short') && !e.shiftKey))) {
      e.preventDefault();
      dlgActions.querySelector('[data-primary]')?.click();
    }
  });

  // =====================================================================
  //  存檔與匯出的共用部分
  // =====================================================================
  const safeName = (s, dflt) => (s || dflt).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || dflt;

  // iPad 上先試分享選單（可選「儲存到檔案」），其他平台直接下載
  async function saveBlob(blob, name) {
    if (IOS && navigator.canShare) {
      const file = new File([blob], name, { type: blob.type });
      if (navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file] });
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          if (blob.type.startsWith('image/')) {
            showImageDialog(blob);
            return;
          }
        }
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 4000);
  }

  // 分享選單叫不出來時的備案：顯示圖片，讓使用者長按拷貝或儲存
  function showImageDialog(blob) {
    const url = URL.createObjectURL(blob);
    openDialog({
      title: '圖片',
      html: '<div class="muted small">長按圖片可以拷貝或儲存。</div>' +
        `<img src="${url}" alt="匯出的圖片" style="max-width:100%;border:1px solid #d8dee4;-webkit-touch-callout:default;-webkit-user-select:auto;user-select:auto">`,
      actions: [{ label: '關閉', primary: true, cls: 'primary' }],
      onClose: () => URL.revokeObjectURL(url),
    });
  }

  function loadImage(src) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(new Error('圖片產生失敗'));
      img.src = src;
    });
  }

  const svgURL = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const IMG_SRC = /^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/;

  function canvasToBlob(c) {
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PNG 產生失敗'))), 'image/png'));
  }

  const guarded = (fn) => async () => {
    try {
      await fn();
    } catch (err) {
      alert(`發生錯誤：${err && err.message ? err.message : err}`);
    }
  };

  // =====================================================================
  //  時序圖編輯器
  // =====================================================================
  let doc = null;            // 正在編輯的時序圖（複本）
  let editItemId = null;
  let editSnap = null;       // 開啟編輯器前的筆記狀態，用來整段復原
  let editStart = '';
  let history = [];
  let future = [];
  let stroke = null;
  let gesture = null;
  let hoverEdge = null;   // 滑鼠或 Pencil 懸停在哪一個轉態上：{ id, at }
  let segSel = null;      // 選到的 BUS 段：{ id, s, e, pending }；pending 是拖曳選的範圍，還沒切成獨立的一段
  let segEdit = null;     // 正在選取列打字：{ snap }，打完整段算一步復原
  let lastTap = null;     // 上一次點一下：{ t, id, x, snap }，用來判斷點兩下
  const pointers = new Map();

  const isEditing = () => editItemId !== null;
  const slots = () => doc.cycles * doc.sub;
  const SW = () => Math.max(MIN_SW, Math.round(ui.slotW));
  const findSig = (id) => doc.signals.find((s) => s.id === id);
  const snapshot = () => JSON.stringify(doc);

  function pushHistory(snap) {
    history.push(snap);
    if (history.length > MAX_HISTORY) history.shift();
    future = [];
  }

  function commit(fn) {
    const snap = snapshot();
    fn();
    if (snapshot() !== snap) {
      pushHistory(snap);
      syncEditor();
    }
    render();
  }

  function afterRestore() {
    flashMsg = '';
    hoverEdge = null;
    lastTap = null;
    propKey = '';
    if (!doc.signals.some((s) => s.id === ui.sel)) ui.sel = null;
    syncEditor();
    render();
  }

  function undo() {
    commitSegEdit();
    if (!history.length) return;
    future.push(snapshot());
    const sub0 = doc.sub;
    doc = JSON.parse(history.pop());
    if (doc.sub !== sub0) ui.slotW = clamp((ui.slotW * sub0) / doc.sub, MIN_SW, MAX_SW);
    afterRestore();
  }

  function redo() {
    commitSegEdit();
    if (!future.length) return;
    history.push(snapshot());
    const sub0 = doc.sub;
    doc = JSON.parse(future.pop());
    if (doc.sub !== sub0) ui.slotW = clamp((ui.slotW * sub0) / doc.sub, MIN_SW, MAX_SW);
    afterRestore();
  }

  // 把編輯中的時序圖寫回筆記（不進筆記的復原紀錄；關閉編輯器時整段算一步）
  function syncEditor() {
    if (!isEditing()) return;
    doc.slotW = SW();
    const i = nb.items.findIndex((x) => x.id === editItemId);
    if (i < 0) return;
    const json = JSON.stringify(doc);
    if (JSON.stringify(nb.items[i].doc) === json) return;
    const items = nb.items.slice();
    items[i] = { ...nb.items[i], doc: JSON.parse(json) };
    nb.items = items;
    baseDirty = true;
    nbSaveSoon();
  }

  function openEditor(id) {
    const item = nb.items.find((x) => x.id === id);
    if (!item) return;
    act = null;
    pan = null;
    tapCand = null;
    badgeDown = null;
    selId = null;
    flashMsg = '';            // 筆記的提示不要帶進編輯器
    clearTimeout(flashTimer);
    editItemId = id;
    editSnap = { strokes: nb.strokes, items: nb.items };
    doc = deepCopy(item.doc);
    editStart = JSON.stringify(doc);
    ui.slotW = doc.slotW;
    ui.sel = null;
    ui.preview = null;
    segSel = null;
    segEdit = null;
    lastTap = null;
    hoverEdge = null;
    history = [];
    future = [];
    stroke = null;
    gesture = null;
    pointers.clear();
    document.body.classList.add('editing');
    render();
    board.scrollLeft = 0;
    board.scrollTop = 0;
  }

  function closeEditor() {
    if (!isEditing()) return;
    clearSeg(true);
    syncEditor();
    const item = nb.items.find((x) => x.id === editItemId);
    if (item && JSON.stringify(item.doc) !== editStart) pushNbHistory(editSnap);
    editItemId = null;
    editSnap = null;
    document.body.classList.remove('editing');
    baseDirty = true;
    scheduleDraw();
    renderRail();
    updateHint();
  }

  function deleteEditingItem() {
    if (!confirm('刪除這張時序圖？回到筆記後可以按 ↶ 復原。')) return;
    const id = editItemId;
    pushNbHistory(editSnap);
    editItemId = null;
    editSnap = null;
    document.body.classList.remove('editing');
    nb.items = nb.items.filter((x) => x.id !== id);
    nbChanged();
  }

  // ---------- 轉態（邊緣）：SIG 與 BUS 共用 ----------
  // 這條訊號所有轉態的位置（細分格的邊界）
  function edgesOf(sig) {
    const out = [];
    if (sig.type === 'bus') {
      for (let i = 1; i < sig.segs.length; i++) out.push(sig.segs[i].s);
    } else if (sig.type === 'bit') {
      for (let i = 1; i < sig.v.length; i++) if (sig.v[i] !== sig.v[i - 1]) out.push(i);
    }
    return out;
  }

  // 指標離哪一個轉態夠近
  function edgeAt(sig, e) {
    if (sig.type !== 'bus' && sig.type !== 'bit') return null;
    const sw = SW();
    const x = e.clientX - wave.getBoundingClientRect().left - sigDx(sig);
    const tol = Math.min(e.pointerType === 'mouse' ? 6 : 12, sw * 0.3);
    let best = null;
    for (const at of edgesOf(sig)) {
      const dist = Math.abs(x - at * sw);
      if (dist <= tol && (!best || dist < best.dist)) best = { at, dist };
    }
    return best;
  }

  // 正在拖曳、或滑鼠／Pencil 停在上面的轉態
  function currentEdge() {
    const g = stroke && stroke.kind === 'edge' ? stroke : (stroke ? null : hoverEdge);
    if (!g) return null;
    const row = doc.signals.findIndex((x) => x.id === g.id);
    return row >= 0 ? { row, x: g.at } : null;
  }

  function hoverSig(e) {
    if (!doc || stroke) return;
    const sig = doc.signals[hit(e).row];
    const edge = sig ? edgeAt(sig, e) : null;
    const next = edge ? { id: sig.id, at: edge.at } : null;
    if (next ? (hoverEdge && next.id === hoverEdge.id && next.at === hoverEdge.at) : !hoverEdge) return;
    hoverEdge = next;
    wave.style.cursor = next ? 'col-resize' : '';
    render();
  }

  function clearHover() {
    if (!hoverEdge) return;
    hoverEdge = null;
    wave.style.cursor = '';
    render();
  }

  function currentPreview() {
    let p = null;
    if (ui.preview) p = ui.preview;
    else if (stroke && stroke.kind === 'bus' && stroke.moved) {
      p = { id: stroke.id, a: Math.min(stroke.a, stroke.b), b: Math.max(stroke.a, stroke.b) + 1 };
    } else if (segSel) {
      p = { id: segSel.id, a: segSel.s, b: segSel.e };
    }
    if (!p) return null;
    const row = doc.signals.findIndex((s) => s.id === p.id);
    return row >= 0 ? { row, a: p.a, b: p.b } : null;
  }

  function render() {
    if (!doc) return;
    const nw = edNameW(doc);
    if (nw !== lastNameW) {
      lastNameW = nw;
      document.documentElement.style.setProperty('--name-w', `${nw}px`);
    }
    const sw = SW();
    const W = slots() * sw + 1;
    const rows = doc.signals.length;
    const H = Math.max(rows, 1) * ROW_H;
    renderProp();

    // 刻度不設 viewBox：#ruler 有 1px 下邊框，內容區比 viewBox 矮 1px，
    // 設了 viewBox 整條刻度會等比縮成 27/28 並置中，和下面的格線對不齊
    ruler.setAttribute('width', W);
    ruler.setAttribute('height', RULER_H);
    ruler.removeAttribute('viewBox');
    ruler.innerHTML = rulerSVG(sw * doc.sub, doc.cycles);

    let inner = `<defs>${defsSVG()}</defs>` +
      waveSVG(doc, sw, W, H, { sel: ui.sel, showSub: ui.showSub, preview: currentPreview(), edge: currentEdge() });
    if (!rows) {
      inner += `<text x="12" y="${ROW_H / 2}" dy="0.35em" font-size="13" fill="#6b7785">` +
        '點上方「＋CLK／＋SIG／＋BUS」新增訊號</text>';
    }
    wave.setAttribute('width', W);
    wave.setAttribute('height', H);
    wave.setAttribute('viewBox', `0 0 ${W} ${H}`);
    wave.innerHTML = inner;

    names.innerHTML = rows
      ? doc.signals.map((s) => `<div class="name-row${s.id === ui.sel ? ' sel' : ''}" data-id="${esc(s.id)}">` +
        `<span class="dot" style="background:${s.color}"></span>` +
        `<span class="nm">${esc(s.name || '（未命名）')}</span>` +
        `<span class="ty">${TYPE_LABEL[s.type]}</span></div>`).join('')
      : '<div class="name-row"></div>';

    $('#docTitle').textContent = doc.title || '未命名時序圖';
    $('#undoBtn').disabled = !history.length;
    $('#redoBtn').disabled = !future.length;
    document.querySelectorAll('#tools [data-tool]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tool === ui.tool);
    });
    document.querySelectorAll('#subSeg [data-sub]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.sub) === doc.sub);
    });
    updateHint();
  }

  // 對齊：SIG、BUS 的轉態可以落在一格的幾分之一（1、½、¼）。既有內容換算到新的格子
  function setSub(sub) {
    if (!doc || sub === doc.sub) return;
    clearSeg(true);
    const coarser = sub < doc.sub;
    // 每一格（上方刻度的一格）在畫面上的寬度不變
    ui.slotW = clamp((ui.slotW * doc.sub) / sub, MIN_SW, MAX_SW);
    saveUI();
    commit(() => resampleDoc(doc, doc.cycles, sub));
    if (coarser) flash('對齊變粗了，沒落在格線上的轉態會移到格線上；按「復原」可以還原。', 6000);
    else if (flashMsg) { flashMsg = ''; updateHint(); }
  }

  // ---------- 編輯動作 ----------
  function setBusRange(id, s, e, k, v) {
    const sig = findSig(id);
    if (!sig) return;
    const out = [];
    for (const g of sig.segs) {
      if (g.e <= s || g.s >= e) { out.push(g); continue; }
      if (g.s < s) out.push({ ...g, e: s });
      if (g.e > e) out.push({ ...g, s: e });
    }
    out.push({ s, e, k, v });
    out.sort((a, b) => a.s - b.s);
    sig.segs = out;
  }

  // 把起點在 s 的那一段併掉：dir < 0 併入前一段（移除左邊的轉態），dir > 0 併入後一段
  function mergeSeg(id, s, dir) {
    const sig = findSig(id);
    if (!sig) return;
    const i = sig.segs.findIndex((g) => g.s === s);
    if (i < 0) return;
    if (dir < 0 && i > 0) {
      sig.segs[i - 1].e = sig.segs[i].e;
      sig.segs.splice(i, 1);
    } else if (dir > 0 && i < sig.segs.length - 1) {
      sig.segs[i + 1].s = sig.segs[i].s;
      sig.segs.splice(i, 1);
    }
  }

  function addSignal(type) {
    commit(() => {
      const n = slots();
      const count = doc.signals.filter((s) => s.type === type).length + 1;
      let sig;
      if (type === 'clock') {
        sig = { id: uid(), type, name: count > 1 ? `CLK${count}` : 'CLK', color: '#1f6feb',
          period: 2, duty: 50, offset: 0, arrow: 'rise' };
      } else if (type === 'bit') {
        sig = { id: uid(), type, name: `SIG${count}`, color: INK, v: Array(n).fill('0') };
      } else {
        sig = { id: uid(), type, name: `BUS${count}`, color: '#1a7f37', segs: [{ s: 0, e: n, k: 'v', v: '' }] };
      }
      const i = doc.signals.findIndex((s) => s.id === ui.sel);
      doc.signals.splice(i >= 0 ? i + 1 : doc.signals.length, 0, sig);
      ui.sel = sig.id;
    });
    requestAnimationFrame(() => names.querySelector('.sel')?.scrollIntoView({ block: 'nearest' }));
  }

  function removeSig(id) {
    const i = doc.signals.findIndex((s) => s.id === id);
    if (i >= 0) doc.signals.splice(i, 1);
    if (ui.sel === id) ui.sel = null;
  }

  function setTool(t) {
    ui.tool = t;
    saveUI();
    render();
  }

  // ---------- 編輯器對話框 ----------
  const fmtT = (slot) => String(r2(slot / doc.sub));

  // 「0xA5 0x3C Z」→ 一串值；只寫 Z 或 X 是高阻抗或未知
  function parseBusValues(raw) {
    return raw.split(/[\s,，、]+/).filter(Boolean).map((t) => {
      const up = t.toUpperCase();
      return up === 'Z' ? { k: 'z', v: '' } : up === 'X' ? { k: 'x', v: '' } : { k: 'v', v: t };
    });
  }

  // 一個 BUS 值預設佔多寬（細分格數）：第一條 CLK 的一個週期；沒有 CLK 就是一格
  function busStep() {
    const clk = doc.signals.find((x) => x.type === 'clock');
    const w = clk ? clk.period * doc.sub : doc.sub;
    return Math.abs(w - Math.round(w)) < 1e-9 && w >= 1 ? Math.round(w) : doc.sub;
  }

  // 把一串值從 start 開始填進 BUS，每個值佔一個時脈週期（見 busStep）。
  // fillTo：最後一個值至少填到這裡。回傳填到哪裡
  function setBusValues(id, start, vals, fillTo) {
    const n = slots();
    const step = busStep();
    let pos = start;
    vals.forEach((val, i) => {
      if (pos >= n) return;
      let end = Math.min(n, pos + step);
      if (i === vals.length - 1 && fillTo > end) end = Math.min(n, fillTo);
      setBusRange(id, pos, end, val.k, val.v);
      pos = end;
    });
    return pos;
  }

  // ---------- BUS 選取列：選一段直接打字，不開對話框 ----------
  const propBar = $('#propBar');
  const pbVal = $('#pbVal');
  const pbWhat = $('#pbWhat');
  let propKey = '';

  // 每次 render 都會呼叫：確認選取還在，更新選取列
  function renderProp() {
    if (segSel) {
      const sig = doc && findSig(segSel.id);
      if (!sig || sig.type !== 'bus' || segSel.s >= slots()) {
        segSel = null;
      } else if (segSel.pending) {
        segSel.e = Math.min(segSel.e, slots());
      } else {
        const g = sig.segs.find((q) => q.s === segSel.s) || sig.segs.find((q) => segSel.s >= q.s && segSel.s < q.e);
        if (g) { segSel.s = g.s; segSel.e = g.e; } else segSel = null;
      }
    }
    propBar.classList.toggle('on', !!segSel);
    if (!segSel) {
      propKey = '';
      segEdit = null;
      return;
    }
    const sig = findSig(segSel.id);
    const i = segSel.pending ? -1 : sig.segs.findIndex((q) => q.s === segSel.s);
    pbWhat.textContent = `${sig.name || 'BUS'}　${fmtT(segSel.s)} – ${fmtT(segSel.e)}`;
    propBar.querySelector('[data-pb="mergeL"]').disabled = i <= 0;
    propBar.querySelector('[data-pb="mergeR"]').disabled = i < 0 || i >= sig.segs.length - 1;
    const key = `${segSel.id}:${segSel.s}:${segSel.pending ? `p${segSel.e}` : ''}`;
    if (key !== propKey) {
      propKey = key;
      const g = i >= 0 ? sig.segs[i] : null;
      pbVal.value = g ? (g.k === 'v' ? g.v : g.k.toUpperCase()) : '';
    }
  }

  function focusVal() {
    if (!segSel) return;
    try { pbVal.focus({ preventScroll: true }); } catch { pbVal.focus(); }
    pbVal.select();
  }

  // 選一段（s 是這一段的起點）
  function selectSeg(id, s) {
    commitSegEdit();
    segSel = { id, s, e: s, pending: false };
    propKey = '';
    render();
    focusVal();
  }

  // 拖曳選的範圍：還不是獨立的一段，輸入值之後才切出來
  function selectRange(sig, a, b) {
    if (sig.segs.some((g) => g.s === a && g.e === b)) { selectSeg(sig.id, a); return; }
    commitSegEdit();
    segSel = { id: sig.id, s: a, e: b, pending: true };
    propKey = '';
    render();
    focusVal();
  }

  function clearSeg(silent) {
    commitSegEdit();
    if (!segSel) return;
    segSel = null;
    if (document.activeElement === pbVal) pbVal.blur();
    if (!silent) render();
  }

  // 打字時即時套到選到的那一段
  function applySegText() {
    if (!segSel) return;
    if (!segEdit) segEdit = { snap: snapshot() };
    const t = pbVal.value.trim();
    const up = t.toUpperCase();
    const k = up === 'Z' ? 'z' : up === 'X' ? 'x' : 'v';
    setBusRange(segSel.id, segSel.s, segSel.e, k, k === 'v' ? t : '');
    segSel.pending = false;
    propKey = `${segSel.id}:${segSel.s}:`;
    render();
  }

  // 打完字（Enter、點別處、復原之前）：多個值拆成一格一個，整段打字算一步復原。回傳填到哪裡
  function commitSegEdit() {
    if (!segEdit) return segSel ? segSel.e : 0;
    const snap = segEdit.snap;
    segEdit = null;
    let end = segSel ? segSel.e : 0;
    if (segSel && !segSel.pending) {
      const vals = parseBusValues(pbVal.value.trim());
      if (vals.length > 1) {
        end = setBusValues(segSel.id, segSel.s, vals, segSel.e);
        propKey = '';
      }
    }
    if (snapshot() !== snap) {
      pushHistory(snap);
      syncEditor();
    }
    return end;
  }

  pbVal.addEventListener('input', applySegText);
  pbVal.addEventListener('blur', () => {
    if (!segEdit) return;
    commitSegEdit();
    render();
  });
  pbVal.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      clearSeg();
      return;
    }
    if (e.key !== 'Enter' || !segSel) return;
    e.preventDefault();
    // Enter：套用，跳到下一段繼續輸入
    const id = segSel.id;
    const end = commitSegEdit();
    const sig = findSig(id);
    if (sig && end < slots() && sig.segs.some((g) => g.s === end)) selectSeg(id, end);
    else render();
  });

  propBar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pb]');
    if (!b || !segSel) return;
    commitSegEdit();
    const { id, s } = segSel;
    const end = segSel.e;
    const act = b.dataset.pb;
    if (act === 'close') { clearSeg(); return; }
    const sig = findSig(id);
    if (!sig) return;
    if (act === 'z' || act === 'x') {
      commit(() => setBusRange(id, s, end, act, ''));
      segSel.pending = false;
    } else if (act === 'mergeL') {
      const i = sig.segs.findIndex((g) => g.s === s);
      if (i <= 0) return;
      const ps = sig.segs[i - 1].s;
      commit(() => mergeSeg(id, s, -1));
      segSel = { id, s: ps, e: ps, pending: false };
    } else if (act === 'mergeR') {
      commit(() => mergeSeg(id, s, 1));
    }
    propKey = '';
    render();
  });

  // 點兩下：在最近的格線加一個轉態，右邊那一段清空並選起來，直接輸入新的值
  function busSplit(sig, clientX) {
    const x = clientX - wave.getBoundingClientRect().left - sigDx(sig);
    const pos = clamp(Math.round(x / SW()), 1, slots() - 1);
    if (!sig.segs.some((g) => g.s === pos)) {
      commit(() => {
        const i = sig.segs.findIndex((g) => g.s < pos && pos < g.e);
        if (i < 0) return;
        const g = sig.segs[i];
        sig.segs.splice(i, 1, { ...g, e: pos }, { s: pos, e: g.e, k: 'v', v: '' });
      });
    }
    selectSeg(sig.id, pos);
  }

  function applyFields(root, s, color) {
    s.name = root.querySelector('#sgName').value.trim();
    s.color = color;
    if (s.type === 'clock') {
      s.period = num(root.querySelector('#ckP').value, 0.1, 1000, s.period);
      s.duty = num(root.querySelector('#ckD').value, 1, 99, s.duty);
      s.offset = num(root.querySelector('#ckO').value, -1000, 1000, s.offset);
      s.arrow = root.querySelector('#ckA').value;
    } else {
      const set = (x, v) => { if (v > 0) x.delay = v; else delete x.delay; };
      const v = r2(num(root.querySelector('#sgDelay').value, 0, MAX_DELAY, s.delay || 0));
      set(s, v);
      if (root.querySelector('#sgDelayAll').checked) {
        doc.signals.forEach((x) => { if (x.type !== 'clock') set(x, v); });
      }
    }
  }

  function openSignalDialog(sig) {
    const id = sig.id;
    let color = sig.color;
    const swatches = COLORS.map((c) => `<button type="button" class="sw${c === sig.color ? ' on' : ''}" ` +
      `data-color="${c}" style="background:${c}" aria-label="顏色 ${c}"></button>`).join('');
    let typeHtml = '';
    if (sig.type === 'clock') {
      typeHtml = `
        <div class="field"><label for="ckP">週期</label><div class="unit">
          <input id="ckP" type="number" inputmode="decimal" min="0.1" step="0.5" value="${sig.period}"><span>格</span></div></div>
        <div class="field"><label for="ckD">High 比例</label><div class="unit">
          <input id="ckD" type="number" inputmode="decimal" min="1" max="99" step="5" value="${sig.duty}"><span>%</span></div></div>
        <div class="field"><label for="ckO">起始偏移</label><div class="unit">
          <input id="ckO" type="number" inputmode="decimal" step="0.25" value="${sig.offset}"><span>格</span></div></div>
        <div class="field"><label for="ckA">邊緣箭頭</label>
          <select id="ckA"><option value="rise">上升緣</option><option value="fall">下降緣</option><option value="none">不畫</option></select></div>`;
    } else if (sig.type === 'bit') {
      typeHtml = '<div class="field"><label>整條設為</label><div class="btn-row">' +
        BIT_VALUES.map((v) => `<button type="button" data-fill="${v}">${v.toUpperCase()}</button>`).join('') +
        '<button type="button" data-act="invert">反相</button></div></div>';
    } else {
      typeHtml = '<div class="field"><label>整條設為</label><div class="btn-row">' +
        '<button type="button" data-busfill="v">空白</button><button type="button" data-busfill="z">Z</button>' +
        '<button type="button" data-busfill="x">X</button></div></div>';
    }
    if (sig.type !== 'clock') {
      typeHtml += `
        <div class="field"><label for="sgDelay">轉態延遲</label><div class="unit">
          <input id="sgDelay" type="number" inputmode="decimal" min="0" max="${MAX_DELAY}" step="0.05" value="${sig.delay || 0}"><span>格</span></div></div>
        <div class="field"><label></label><div class="btn-row">
          <button type="button" data-delay="0">無</button>
          <button type="button" data-delay="0.1">0.1</button>
          <button type="button" data-delay="0.2">0.2</button>
          <button type="button" data-delay="0.3">0.3</button>
          <label class="check"><input id="sgDelayAll" type="checkbox"> 套用到全部 SIG、BUS</label></div></div>
        <div class="muted small">轉態畫在格線右邊這麼多格，表示時脈邊緣之後過一小段時間訊號才變。資料仍然對齊格線，「複製文字」會註明延遲。</div>`;
    }
    openDialog({
      title: `${TYPE_LABEL[sig.type]} 訊號`,
      html: `<div class="field"><label for="sgName">名稱</label>
          <input id="sgName" type="text" value="${esc(sig.name)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
        <div class="field"><label>顏色</label><div class="swatches">${swatches}</div></div>
        ${typeHtml}
        <div class="field"><label>排列</label><div class="btn-row">
          <button type="button" data-act="up">↑ 上移</button>
          <button type="button" data-act="down">↓ 下移</button>
          <button type="button" data-act="dup">複製</button>
          <button type="button" data-act="del" class="danger">刪除</button></div></div>`,
      init: (root) => {
        if (sig.type === 'clock') root.querySelector('#ckA').value = sig.arrow;
        // 延遲的快速選項：只填數字，按「套用」才生效
        root.querySelectorAll('[data-delay]').forEach((b) => b.addEventListener('click', () => {
          root.querySelector('#sgDelay').value = b.dataset.delay;
        }));
        root.querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => {
          color = b.dataset.color;
          root.querySelectorAll('[data-color]').forEach((x) => x.classList.toggle('on', x === b));
        }));
        // 這些按鈕會先套用欄位，再做動作，然後關閉
        const act2 = (sel, fn) => root.querySelectorAll(sel).forEach((b) => b.addEventListener('click', () => {
          commit(() => {
            const s = findSig(id);
            if (!s) return;
            applyFields(root, s, color);
            fn(s, b);
          });
          closeDialog();
        }));
        act2('[data-act="up"]', (s) => {
          const i = doc.signals.indexOf(s);
          if (i > 0) [doc.signals[i - 1], doc.signals[i]] = [doc.signals[i], doc.signals[i - 1]];
        });
        act2('[data-act="down"]', (s) => {
          const i = doc.signals.indexOf(s);
          if (i < doc.signals.length - 1) [doc.signals[i + 1], doc.signals[i]] = [doc.signals[i], doc.signals[i + 1]];
        });
        act2('[data-act="dup"]', (s) => {
          const copy = deepCopy(s);
          copy.id = uid();
          copy.name = `${s.name}_2`;
          doc.signals.splice(doc.signals.indexOf(s) + 1, 0, copy);
          ui.sel = copy.id;
        });
        act2('[data-act="del"]', (s) => removeSig(s.id));
        act2('[data-fill]', (s, b) => s.v.fill(b.dataset.fill));
        act2('[data-act="invert"]', (s) => {
          s.v = s.v.map((v) => (v === '1' ? '0' : v === '0' ? '1' : v));
        });
        act2('[data-busfill]', (s, b) => {
          s.segs = [{ s: 0, e: slots(), k: b.dataset.busfill, v: '' }];
        });
      },
      actions: [
        { label: '取消' },
        {
          label: '套用',
          primary: true,
          cls: 'primary',
          run: (root) => commit(() => {
            const s = findSig(id);
            if (s) applyFields(root, s, color);
          }),
        },
      ],
    });
  }

  // ---------- 時序圖範本：AXI4、APB4、PCIe ----------
  // 波形以「時脈週期」為單位（1 週期 = 2 格，時脈的週期預設 2 格）。
  // bit 的 w：字串，一個字元一個週期（0、1、z、x）；bus 的 w：[[週期數, 值], ...]，值是 'x'、'z' 或文字。
  // g：分組（通道）；on：預設勾選
  // 內建範本只放公開規格的名稱；其他的（例如某個 controller 的腳位）用「匯入範本檔」加進來，見 parseTemplateFile
  const S = (...p) => p.map(([n, c]) => c.repeat(n)).join('');
  const tC = (g, n, on = true) => ({ g, n, t: 'c', on });
  const tB = (g, n, on, w, o) => ({ g, n, t: 'b', on, w, ...o });
  const tU = (g, n, on, w, o) => ({ g, n, t: 'u', on, w, ...o });

  // AXI 的位址通道（AW 或 AR）：第 s 個週期起 VALID 拉 len 個週期，最後一個週期 READY
  function axiAddr(ch, units, s, len, addr) {
    const rest = units - s - len;
    const pv = (v) => [[s, 'x'], [len, v], [rest, 'x']];
    return [
      tB(ch, `${ch}VALID`, true, S([s, '0'], [len, '1'], [rest, '0'])),
      tB(ch, `${ch}READY`, true, S([s + len - 1, '0'], [1, '1'], [rest, '0'])),
      tU(ch, `${ch}ID`, false, pv('0')),
      tU(ch, `${ch}ADDR`, true, pv(addr)),
      tU(ch, `${ch}LEN`, true, pv('0x3')),
      tU(ch, `${ch}SIZE`, false, pv('0x2')),
      tU(ch, `${ch}BURST`, false, pv('INCR')),
      tB(ch, `${ch}LOCK`, false, S([s, 'x'], [len, '0'], [rest, 'x'])),
      tU(ch, `${ch}CACHE`, false, pv('0x0')),
      tU(ch, `${ch}PROT`, false, pv('0x0')),
      tU(ch, `${ch}QOS`, false, pv('0x0')),
      tU(ch, `${ch}REGION`, false, pv('0x0')),
      tU(ch, `${ch}USER`, false, pv('0')),
    ];
  }

  const TEMPLATES = [
    {
      id: 'axi4w', cat: 'AMBA', name: 'AXI4 寫入', title: 'AXI4 寫入（INCR，4 拍）', units: 12, prefix: 'axi',
      note: 'AW 交握後送 4 拍資料（WREADY 中間停一拍），最後由 B 通道回應。',
      sigs: [
        tC('全域', 'ACLK'),
        tB('全域', 'ARESETn', false, S([1, '0'], [11, '1'])),
        ...axiAddr('AW', 12, 1, 2, '0x1000'),
        tB('W', 'WVALID', true, S([3, '0'], [5, '1'], [4, '0'])),
        tB('W', 'WREADY', true, S([3, '0'], [2, '1'], [1, '0'], [2, '1'], [4, '0'])),
        tU('W', 'WDATA', true, [[3, 'x'], [1, 'D0'], [1, 'D1'], [2, 'D2'], [1, 'D3'], [4, 'x']]),
        tU('W', 'WSTRB', true, [[3, 'x'], [5, '0xF'], [4, 'x']]),
        tB('W', 'WLAST', true, S([7, '0'], [1, '1'], [4, '0'])),
        tU('W', 'WUSER', false, [[3, 'x'], [5, '0'], [4, 'x']]),
        tB('B', 'BVALID', true, S([9, '0'], [2, '1'], [1, '0'])),
        tB('B', 'BREADY', true, S([10, '0'], [1, '1'], [1, '0'])),
        tU('B', 'BID', false, [[9, 'x'], [2, '0'], [1, 'x']]),
        tU('B', 'BRESP', true, [[9, 'x'], [2, 'OKAY'], [1, 'x']]),
        tU('B', 'BUSER', false, [[9, 'x'], [2, '0'], [1, 'x']]),
      ],
    },
    {
      id: 'axi4r', cat: 'AMBA', name: 'AXI4 讀取', title: 'AXI4 讀取（INCR，4 拍）', units: 12, prefix: 'axi',
      note: 'AR 交握後回 4 拍資料（RREADY 中間停一拍），RLAST 標最後一拍。',
      sigs: [
        tC('全域', 'ACLK'),
        tB('全域', 'ARESETn', false, S([1, '0'], [11, '1'])),
        ...axiAddr('AR', 12, 1, 2, '0x2000'),
        tB('R', 'RVALID', true, S([4, '0'], [5, '1'], [3, '0'])),
        tB('R', 'RREADY', true, S([4, '0'], [2, '1'], [1, '0'], [2, '1'], [3, '0'])),
        tU('R', 'RID', false, [[4, 'x'], [5, '0'], [3, 'x']]),
        tU('R', 'RDATA', true, [[4, 'x'], [1, 'D0'], [1, 'D1'], [2, 'D2'], [1, 'D3'], [3, 'x']]),
        tU('R', 'RRESP', true, [[4, 'x'], [5, 'OKAY'], [3, 'x']]),
        tB('R', 'RLAST', true, S([8, '0'], [1, '1'], [3, '0'])),
        tU('R', 'RUSER', false, [[4, 'x'], [5, '0'], [3, 'x']]),
      ],
    },
    {
      id: 'apb4', cat: 'AMBA', name: 'APB4', title: 'APB4 寫入與讀取', units: 8, prefix: 'apb',
      note: '先寫（從端多等一個週期：PREADY 晚一拍拉起），再讀。每筆都是先 setup（PSEL），下一個週期 access（PENABLE）。',
      sigs: [
        tC('全域', 'PCLK'),
        tB('全域', 'PRESETn', false, S([8, '1'])),
        tB('主端送出', 'PSEL', true, S([1, '0'], [3, '1'], [1, '0'], [2, '1'], [1, '0'])),
        tB('主端送出', 'PENABLE', true, S([2, '0'], [2, '1'], [2, '0'], [1, '1'], [1, '0'])),
        tB('主端送出', 'PWRITE', true, S([1, 'x'], [3, '1'], [1, 'x'], [2, '0'], [1, 'x'])),
        tU('主端送出', 'PADDR', true, [[1, 'x'], [3, '0x04'], [1, 'x'], [2, '0x08'], [1, 'x']]),
        tU('主端送出', 'PPROT', false, [[1, 'x'], [3, '0x0'], [1, 'x'], [2, '0x0'], [1, 'x']]),
        tU('主端送出', 'PWDATA', true, [[1, 'x'], [3, 'D1'], [4, 'x']]),
        tU('主端送出', 'PSTRB', false, [[1, 'x'], [3, '0xF'], [1, 'x'], [2, '0x0'], [1, 'x']]),
        tB('從端回應', 'PREADY', true, S([3, '0'], [1, '1'], [2, '0'], [1, '1'], [1, '0'])),
        tU('從端回應', 'PRDATA', true, [[6, 'x'], [1, 'D2'], [1, 'x']]),
        tB('從端回應', 'PSLVERR', false, S([8, '0'])),
      ],
    },
    {
      id: 'pcie-up', cat: 'PCIe', name: '上電到 link up', title: 'PCIe 上電到 link up（時間不照比例）', units: 24,
      note: '時間不照比例。CEM：電源穩定到 PERST# 放開至少 100 ms，REFCLK 穩定到 PERST# 放開至少 100 µs。' +
        'CLKREQ# 由卡拉低，向平台要 REFCLK；WAKE# 是卡用來要求喚醒的，正常上電時維持高電位。' +
        'PERST# 放開後 LTSSM 從 Detect 開始訓練；LinkUp 在進 L0 時設為 1（spec 4.2.7.5），' +
        'DL_Up 是資料鏈路層進到 DL_Active、可以開始送 TLP。',
      sigs: [
        tB('插槽', '+3.3V', true, S([1, '0'], [23, '1'])),
        tB('插槽', 'CLKREQ#', true, S([2, '1'], [22, '0'])),
        tU('插槽', 'REFCLK', true, [[3, 'x'], [21, '100 MHz 穩定']]),
        tB('插槽', 'PERST#', true, S([7, '0'], [17, '1'])),
        tB('插槽', 'WAKE#', true, S([24, '1'])),
        tU('鏈路', 'LTSSM', true, [[7, 'x'], [2, 'Detect.Quiet'], [2, 'Detect.Active'], [3, 'Polling.Active'],
          [3, 'Polling.Config'], [2, 'Config.*'], [2, 'Config.Idle'], [3, 'L0']]),
        tB('鏈路', 'LinkUp', true, S([21, '0'], [3, '1'])),
        tB('鏈路', 'DL_Up', true, S([23, '0'], [1, '1'])),
      ],
    },
    {
      id: 'pcie-pipe', cat: 'PCIe', name: 'PIPE：偵測接收端、P1→P0', title: 'PIPE：偵測接收端與 P1→P0', units: 20,
      note: 'PIPE 規格的訊號名稱。在 P1 偵測接收端：TxDetectRx 拉起，PHY 回一拍 PhyStatus，' +
        'RxStatus = 011 表示有接收端；接著換到 P0，PHY 完成時再回一拍 PhyStatus，然後開始送 TS1。時間不照比例。',
      sigs: [
        tC('時脈', 'PCLK'),
        tU('MAC 送出', 'Rate', false, [[20, 'Gen1']]),
        tU('MAC 送出', 'PowerDown', true, [[8, 'P1'], [12, 'P0']]),
        tB('MAC 送出', 'TxDetectRx/Loopback', true, S([2, '0'], [3, '1'], [15, '0'])),
        tB('MAC 送出', 'TxElecIdle', true, S([13, '1'], [7, '0'])),
        tB('MAC 送出', 'TxDataValid', false, S([13, '0'], [7, '1'])),
        tU('MAC 送出', 'TxData', true, [[13, 'x'], [7, 'TS1']]),
        tB('PHY 回應', 'PhyStatus', true, S([4, '0'], [1, '1'], [6, '0'], [1, '1'], [8, '0'])),
        tU('PHY 回應', 'RxStatus', true, [[4, '000'], [1, '011'], [15, '000']]),
        tB('PHY 回應', 'RxElecIdle', true, S([15, '1'], [5, '0'])),
        tB('PHY 回應', 'RxValid', true, S([16, '0'], [4, '1'])),
        tU('PHY 回應', 'RxData', true, [[16, 'x'], [4, 'TS1']]),
      ],
    },
  ];

  // 名稱前綴：AXI、APB 可以自訂前綴（例如 s_axi_）；套了前綴就改成小寫。
  // 範本檔可以加前綴的快速選項：for 是範本種類（axi、apb），omit 是這組介面沒有的訊號（標準名稱結尾相符的不能勾）
  const PREFIX_OK = /^[A-Za-z0-9_]*$/;
  const tplName = (s, prefix) => (prefix ? prefix + s.n.toLowerCase() : s.n);

  // ---------- 匯入的範本檔 ----------
  // 存在這台裝置的 IndexedDB（鍵 templates），不會跟著網站公開。同名的範本組再匯入一次就取代。
  const TPL_KEY = 'templates';
  const TPL_KINDS = ['axi', 'apb'];
  let tplUser = []; // [{ name, at, prefixes: [{ for, prefix, label, tip, omit }], templates: [內建範本的格式] }]
  let tplUserLoaded = null;

  function loadUserTemplates() {
    if (!tplUserLoaded) {
      tplUserLoaded = (async () => {
        try {
          if (!idb && typeof indexedDB !== 'undefined') idb = await idbOpen();
          const v = idb ? await idbGet(TPL_KEY) : null;
          if (Array.isArray(v)) tplUser = v.filter((x) => x && Array.isArray(x.templates) && Array.isArray(x.prefixes));
        } catch (e) {
          console.warn('範本讀不到', e);
        }
      })();
    }
    return tplUserLoaded;
  }

  const allTemplates = () => [...TEMPLATES, ...tplUser.flatMap((x) => x.templates)];
  // 某種範本可用的前綴快速選項（同一個前綴只留第一個）
  function prefixPresets(kind) {
    const out = [];
    for (const x of tplUser) for (const p of x.prefixes) {
      if (p.for === kind && !out.some((q) => q.prefix === p.prefix)) out.push(p);
    }
    return out;
  }

  // 範本檔（JSON）→ 內建範本的格式。格式寫在 README 的「範本檔」。出錯就丟出看得懂的訊息。
  function parseTemplateFile(text, fileName) {
    const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      throw new Error('不是 JSON 檔');
    }
    if (!j || typeof j !== 'object' || j.format !== 'timingpad-templates') {
      if (j && typeof j === 'object' && (Array.isArray(j.items) || Array.isArray(j.strokes))) throw new Error('這是筆記檔，不是範本檔');
      throw new Error('不是 TimingPad 的範本檔（要有 "format": "timingpad-templates"）');
    }
    const setName = str(j.name, 60) || String(fileName || '').replace(/\.json$/i, '').slice(0, 60) || '匯入的範本';
    const templates = [];
    (Array.isArray(j.templates) ? j.templates : []).slice(0, 200).forEach((t, ti) => {
      const where = `第 ${ti + 1} 個範本`;
      if (!t || typeof t !== 'object') throw new Error(`${where}格式不對`);
      const units = Math.round(Number(t.cycles));
      if (!(units >= 1 && units <= 256)) throw new Error(`${where}的 cycles 要是 1～256 的整數`);
      const sigs = [];
      (Array.isArray(t.signals) ? t.signals : []).slice(0, 300).forEach((s, si) => {
        if (!s || typeof s !== 'object') throw new Error(`${where}第 ${si + 1} 條訊號格式不對`);
        const n = str(s.name, 80);
        if (!n) throw new Error(`${where}第 ${si + 1} 條訊號沒有 name`);
        const g = str(s.group, 40) || '訊號';
        const on = s.on !== false;
        if (s.type === 'clock') {
          sigs.push({ g, n, t: 'c', on });
        } else if (s.type === 'bit') {
          let w = String(s.wave ?? '').toLowerCase().replace(/\s+/g, '');
          if (/[^01zx]/.test(w)) throw new Error(`「${n}」的 wave 只能用 0、1、z、x`);
          if (!w) w = '0';
          w = w.length >= units ? w.slice(0, units) : w + w.slice(-1).repeat(units - w.length);
          sigs.push({ g, n, t: 'b', on, w });
        } else if (s.type === 'bus') {
          const w = [];
          let tot = 0;
          for (const p of Array.isArray(s.wave) ? s.wave : []) {
            const len = Array.isArray(p) ? Math.round(Number(p[0])) : NaN;
            if (!(len >= 1)) throw new Error(`「${n}」的 wave 每一段要寫成 [週期數, "值"]`);
            const take = Math.min(len, units - tot);
            if (take <= 0) break;
            w.push([take, String(p[1] ?? '').trim().slice(0, 60) || 'x']);
            tot += take;
          }
          if (!w.length) w.push([units, 'x']);
          else if (tot < units) w[w.length - 1][0] += units - tot;
          sigs.push({ g, n, t: 'u', on, w });
        } else {
          throw new Error(`「${n}」的 type 要是 clock、bit 或 bus`);
        }
      });
      if (!sigs.length) throw new Error(`${where}沒有訊號`);
      const name = str(t.name, 40) || `範本 ${ti + 1}`;
      templates.push({
        id: `u:${setName}:${ti}`, cat: str(t.category, 30) || setName, name, title: str(t.title, 80) || name,
        units, note: str(t.note, 1000), prefix: TPL_KINDS.includes(t.prefixKind) ? t.prefixKind : '', sigs,
      });
    });
    const prefixes = (Array.isArray(j.prefixes) ? j.prefixes : []).slice(0, 20).filter((p) => p && typeof p === 'object')
      .map((p) => ({
        for: TPL_KINDS.includes(p.for) ? p.for : '', prefix: typeof p.prefix === 'string' ? p.prefix.trim() : '',
        label: str(p.label, 30), tip: str(p.tip, 200),
        omit: (Array.isArray(p.omit) ? p.omit : []).map((o) => str(o, 30).toUpperCase()).filter(Boolean).slice(0, 20),
      }))
      .filter((p) => p.for && p.prefix && PREFIX_OK.test(p.prefix))
      .map((p) => ({ ...p, label: p.label || p.prefix }));
    if (!templates.length && !prefixes.length) throw new Error('範本檔裡沒有範本，也沒有前綴選項');
    return { name: setName, at: Date.now(), prefixes, templates };
  }

  async function saveUserTemplates() {
    await idbTx([[TPL_KEY, tplUser]]);
  }

  // 讀進選到的範本檔；回傳 { added: [範本組], errors: ['檔名：原因'] }
  async function importTemplateFiles(files) {
    const added = [];
    const errors = [];
    for (const f of files) {
      try {
        const set = parseTemplateFile(await f.text(), f.name);
        const i = tplUser.findIndex((x) => x.name === set.name);
        if (i >= 0) tplUser[i] = set;
        else tplUser.push(set);
        added.push(set);
      } catch (e) {
        errors.push(`${f.name}：${e.message}`);
      }
    }
    if (added.length) {
      try {
        await saveUserTemplates();
      } catch (e) {
        errors.push(`存不起來：${e.message}。這次匯入的範本關掉 App 後就不見了`);
      }
    }
    return { added, errors };
  }

  // 剛插入、還沒動過的時序圖（只有 CLK、SIG1 這類預設訊號）：範本直接取代
  function isBlankDoc(d) {
    return !d.title && d.signals.length <= 2 && d.signals.every((s) =>
      (s.type === 'clock' && /^CLK\d*$/.test(s.name)) ||
      (s.type === 'bit' && /^SIG\d*$/.test(s.name) && s.v.every((x) => x === '0')) ||
      (s.type === 'bus' && /^BUS\d*$/.test(s.name) && s.segs.length === 1 && !s.segs[0].v));
  }

  // per：一個時脈週期是幾個細分格；n：整條的細分格數
  function tplSignal(s, prefix, per, n) {
    const name = tplName(s, prefix);
    if (s.t === 'c') return { id: uid(), type: 'clock', name, color: '#1f6feb', period: 2, duty: 50, offset: 0, arrow: 'rise' };
    if (s.t === 'b') {
      const v = [];
      for (const ch of s.w) for (let k = 0; k < per; k++) v.push(BIT_VALUES.includes(ch) ? ch : 'x');
      return { id: uid(), type: 'bit', name, color: INK, v: fitLen(v, n, '0') };
    }
    const segs = [];
    let pos = 0;
    for (const [len, val] of s.w) {
      const k = val === 'x' || val === 'z' ? val : 'v';
      segs.push({ s: pos, e: pos + len * per, k, v: k === 'v' ? val : '' });
      pos += len * per;
    }
    return { id: uid(), type: 'bus', name, color: '#1a7f37', segs: fixSegs(segs, n) };
  }

  function applyTemplate(tp, picked, prefix, replace) {
    clearSeg(true);
    const cells = tp.units * 2;
    let first = null;
    commit(() => {
      if (replace) {
        doc.signals = [];
        doc.cycles = cells;
        doc.title = tp.title;
      } else if (doc.cycles < cells) {
        resampleDoc(doc, cells, doc.sub);
      }
      const per = 2 * doc.sub;
      const n = doc.cycles * doc.sub;
      const sigs = picked.map((s) => tplSignal(s, prefix, per, n));
      doc.signals.push(...sigs);
      first = sigs[0].id;
      ui.sel = first;
    });
    flash(`已放入 ${picked.length} 條訊號。不要的訊號點名稱，在對話框按「刪除」。`, 6000);
    requestAnimationFrame(() => names.querySelector('.sel')?.scrollIntoView({ block: 'nearest' }));
  }

  let tplLast = { id: 'axi4w', prefix: '' };

  async function openTemplateDialog() {
    if (!isEditing()) return;
    clearSeg(true);
    await loadUserTemplates();
    if (!isEditing()) return;
    let tp = allTemplates().find((t) => t.id === tplLast.id) || TEMPLATES[0];
    let prefix = tplLast.prefix;
    let checks = [];
    const blank = isBlankDoc(doc);
    const hasClock = doc.signals.some((s) => s.type === 'clock');
    const pre = () => (tp.prefix ? prefix : '');
    const preset = () => (pre() ? prefixPresets(tp.prefix).find((p) => p.prefix === pre()) : null);
    const off = (s) => {
      const p = preset();
      return !!p && p.omit.some((o) => s.n.toUpperCase().endsWith(o));
    };
    // 預設勾「常用」；要接在已經有時脈的時序圖後面時，範本的時脈預設不勾
    const resetChecks = () => {
      checks = tp.sigs.map((s) => s.on && !off(s) && !(s.t === 'c' && hasClock && !blank));
    };
    let root = null;

    // 範本按鈕（內建＋匯入的）與匯入的範本組清單；匯入、移除後重畫
    const renderPick = () => {
      const list = allTemplates();
      const cats = [...new Set(list.map((t) => t.cat))];
      root.querySelector('#tplPick').innerHTML = cats.map((c) => `<div class="tpl-cat"><span>${esc(c)}</span>` +
        list.filter((t) => t.cat === c).map((t) => `<button type="button" data-tpl="${esc(t.id)}">${esc(t.name)}</button>`).join('') +
        '</div>').join('');
      root.querySelector('#tplSets').innerHTML = tplUser.map((x, i) =>
        `<span class="tpl-set">${esc(x.name)}<span class="muted">（${x.templates.length} 個範本` +
        `${x.prefixes.length ? `、${x.prefixes.length} 個前綴` : ''}）</span>` +
        `<button type="button" data-del-set="${i}" title="從這台裝置移除這組範本">移除</button></span>`).join('');
    };

    const renderList = () => {
      const groups = [];
      tp.sigs.forEach((s, i) => {
        let g = groups.find((x) => x.g === s.g);
        if (!g) groups.push((g = { g: s.g, idx: [] }));
        g.idx.push(i);
      });
      root.querySelector('#tplList').innerHTML = groups.map((g, gi) =>
        `<fieldset class="tpl-grp"><legend><label class="check"><input type="checkbox" data-grp="${gi}"> ${esc(g.g)}</label></legend>` +
        g.idx.map((i) => {
          const s = tp.sigs[i];
          const dis = off(s);
          return `<label class="check${dis ? ' dis' : ''}"><input type="checkbox" data-i="${i}"` +
            `${checks[i] && !dis ? ' checked' : ''}${dis ? ' disabled' : ''}><code>${esc(tplName(s, pre()))}</code>` +
            `${dis ? '<span class="muted">（這組介面沒有）</span>' : ''}</label>`;
        }).join('') + '</fieldset>').join('');
      root._groups = groups;
      syncGroups();
    };

    const syncGroups = () => {
      for (const [gi, g] of root._groups.entries()) {
        const en = g.idx.filter((i) => !off(tp.sigs[i]));
        const on = en.filter((i) => checks[i]).length;
        const box = root.querySelector(`[data-grp="${gi}"]`);
        box.checked = en.length > 0 && on === en.length;
        box.indeterminate = on > 0 && on < en.length;
        box.disabled = !en.length;
      }
      const n = tp.sigs.filter((s, i) => checks[i] && !off(s)).length;
      root.querySelector('#tplCount').textContent = `已勾 ${n} 條`;
    };

    const renderAll = () => {
      root.querySelectorAll('[data-tpl]').forEach((b) => b.classList.toggle('on', b.dataset.tpl === tp.id));
      root.querySelector('#tplNote').textContent = tp.note;
      const pr = root.querySelector('#tplPrefix');
      pr.hidden = !tp.prefix;
      const presets = tp.prefix ? prefixPresets(tp.prefix) : [];
      pr.querySelector('#tplPresets').innerHTML = presets.map((p) =>
        `<button type="button" data-pre="${esc(p.prefix)}"${p.tip ? ` title="${esc(p.tip)}"` : ''}>${esc(p.label)}</button>`).join('');
      pr.querySelectorAll('[data-pre]').forEach((b) => b.classList.toggle('on', b.dataset.pre === prefix));
      const custom = pr.querySelector('#tplPre');
      if (document.activeElement !== custom) custom.value = prefix === '' || presets.some((p) => p.prefix === prefix) ? '' : prefix;
      renderList();
    };

    const setPrefix = (p) => {
      prefix = p;
      tplLast.prefix = p;
      tp.sigs.forEach((s, i) => { if (off(s)) checks[i] = false; });
      renderAll();
    };

    resetChecks();
    dlg.classList.add('wide');
    openDialog({
      title: '時序圖範本',
      html: `<div class="tpl-pick" id="tplPick"></div>
        <div class="tpl-file"><button type="button" id="tplImport">匯入範本檔</button><span id="tplSets"></span>
          <input type="file" id="tplFile" accept="application/json,.json" multiple hidden></div>
        <div class="muted small" id="tplNote"></div>
        <div class="tpl-prefix" id="tplPrefix"><span class="muted">名稱</span>
          <button type="button" data-pre="">標準（大寫）</button><span id="tplPresets"></span>
          <input id="tplPre" type="text" placeholder="自訂前綴，例如 s_axi_" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
        <div class="tpl-bar"><button type="button" data-sel="on">常用</button><button type="button" data-sel="all">全選</button>
          <button type="button" data-sel="none">全不選</button><span class="muted" id="tplCount"></span></div>
        <div class="tpl-list" id="tplList"></div>
        <div class="tpl-place">
          <label class="check"><input type="radio" name="tplPlace" value="replace"${blank ? ' checked' : ''}> 取代目前的訊號</label>
          <label class="check"><input type="radio" name="tplPlace" value="append"${blank ? '' : ' checked'}> 接在目前的訊號後面</label>
        </div>`,
      init: (r) => {
        root = r;
        const pick = (t) => {
          tp = t;
          tplLast.id = tp.id;
          resetChecks();
          renderAll();
        };
        r.addEventListener('click', async (e) => {
          const tb = e.target.closest('[data-tpl]');
          if (tb) {
            const t = allTemplates().find((x) => x.id === tb.dataset.tpl);
            if (t) pick(t);
            return;
          }
          const pb = e.target.closest('[data-pre]');
          if (pb) {
            setPrefix(pb.dataset.pre);
            return;
          }
          const db = e.target.closest('[data-del-set]');
          if (db) {
            const set = tplUser[Number(db.dataset.delSet)];
            if (!set || !confirm(`從這台裝置移除「${set.name}」這組範本？範本檔本身不受影響，之後可以再匯入。`)) return;
            tplUser = tplUser.filter((x) => x !== set);
            try {
              await saveUserTemplates();
            } catch (err) {
              alert(`存不起來：${err.message}`);
            }
            renderPick();
            pick(allTemplates().find((x) => x.id === tp.id) || TEMPLATES[0]);
          }
        });
        // iPad 的檔案選擇要在點按的當下打開，所以 input 放在對話框裡、直接 click()
        r.querySelector('#tplImport').addEventListener('click', () => r.querySelector('#tplFile').click());
        r.querySelector('#tplFile').addEventListener('change', async (e) => {
          const files = [...e.target.files];
          e.target.value = '';
          if (!files.length) return;
          const { added, errors } = await importTemplateFiles(files);
          renderPick();
          const first = added.find((x) => x.templates.length)?.templates[0];
          pick(first ? allTemplates().find((x) => x.id === first.id) : allTemplates().find((x) => x.id === tp.id) || TEMPLATES[0]);
          if (added.length) {
            const n = added.reduce((a, x) => a + x.templates.length, 0);
            flash(`已匯入${added.map((x) => `「${x.name}」`).join('、')}：${n} 個範本。存在這台裝置，下次打開還在。`, 6000);
          }
          if (errors.length) alert(`有檔案沒匯入：\n${errors.join('\n')}`);
        });
        r.querySelector('#tplPre').addEventListener('input', (e) => {
          const v = e.target.value.trim();
          if (PREFIX_OK.test(v)) setPrefix(v);
        });
        r.querySelectorAll('[data-sel]').forEach((b) => b.addEventListener('click', () => {
          const m = b.dataset.sel;
          if (m === 'on') resetChecks();
          else checks = tp.sigs.map((s) => m === 'all' && !off(s));
          renderList();
        }));
        r.querySelector('#tplList').addEventListener('change', (e) => {
          const el = e.target;
          if (el.dataset.i !== undefined) checks[Number(el.dataset.i)] = el.checked;
          else if (el.dataset.grp !== undefined) {
            for (const i of root._groups[Number(el.dataset.grp)].idx) if (!off(tp.sigs[i])) checks[i] = el.checked;
            renderList();
            return;
          }
          syncGroups();
        });
        renderPick();
        renderAll();
      },
      onClose: () => dlg.classList.remove('wide'),
      actions: [
        { label: '取消' },
        {
          label: '放進來',
          primary: true,
          cls: 'primary',
          run: (r) => {
            const picked = tp.sigs.filter((s, i) => checks[i] && !off(s));
            if (!picked.length) {
              alert('至少勾一條訊號。');
              return false;
            }
            const replace = r.querySelector('input[name="tplPlace"]:checked').value === 'replace';
            applyTemplate(tp, picked, pre(), replace);
            return true;
          },
        },
      ],
    });
  }

  function openSettings() {
    openDialog({
      title: '時序圖設定',
      html: `<div class="field"><label for="stTitle">標題</label>
          <input id="stTitle" type="text" value="${esc(doc.title)}" autocomplete="off"></div>
        <div class="field"><label for="stCycles">時間格數</label>
          <input id="stCycles" type="number" inputmode="numeric" min="1" max="${MAX_CYCLES}" step="1" value="${doc.cycles}"></div>
        <div class="field"><label for="stSub">轉態對齊</label>
          <select id="stSub"><option value="1">1 格</option><option value="2">½ 格（半格）</option><option value="4">¼ 格</option></select></div>
        <div class="field"><label for="stShowSub">半格的格線</label>
          <label class="check"><input id="stShowSub" type="checkbox"${ui.showSub ? ' checked' : ''}> 顯示</label></div>
        <div class="muted small">刻度的數字標在格線上，是時間點。「轉態對齊」決定 SIG 與 BUS 的轉態可以落在一格的幾分之一，工具列上也能切換。CLK 的週期以「格」為單位，預設 2 格。<br>
          編輯器的縮放也決定這張時序圖放在筆記上的大小。</div>`,
      init: (root) => { root.querySelector('#stSub').value = String(doc.sub); },
      actions: [
        { label: '取消' },
        {
          label: '套用',
          primary: true,
          cls: 'primary',
          run: (root) => {
            const title = root.querySelector('#stTitle').value.trim();
            const cycles = int(root.querySelector('#stCycles').value, 1, MAX_CYCLES, doc.cycles);
            clearSeg(true);
            const sub = Number(root.querySelector('#stSub').value) || doc.sub;
            const showSub = root.querySelector('#stShowSub').checked;
            if (showSub !== ui.showSub) {
              ui.showSub = showSub;
              // 細分格線也畫在筆記的卡片上，全部重畫
              itemImgs = new WeakMap();
              baseDirty = true;
            }
            // 換細分數時維持每一格（cycle）在畫面上的寬度
            if (sub !== doc.sub) ui.slotW = clamp((ui.slotW * doc.sub) / sub, MIN_SW, MAX_SW);
            saveUI();
            commit(() => {
              doc.title = title;
              if (cycles !== doc.cycles || sub !== doc.sub) resampleDoc(doc, cycles, sub);
            });
          },
        },
      ],
    });
  }

  // ---------- 波形區的指標事件 ----------
  // 這條訊號的轉態往右畫了多少（px）
  const sigDx = (sig) => (sig && sig.type !== 'clock' ? (sig.delay || 0) * doc.sub * SW() : 0);

  // 點到哪一列、哪一格。有轉態延遲的訊號照畫出來的位置算
  function hit(e) {
    const r = wave.getBoundingClientRect();
    const row = Math.floor((e.clientY - r.top) / ROW_H);
    const dx = sigDx(doc.signals[row]);
    return {
      slot: clamp(Math.floor((e.clientX - r.left - dx) / SW()), 0, slots() - 1),
      row,
    };
  }

  function paint(sig, a, b) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    for (let i = lo; i <= hi; i++) {
      if (sig.v[i] !== stroke.val) {
        sig.v[i] = stroke.val;
        stroke.changed = true;
      }
    }
  }

  const isDoubleTap = (id, x) => !!lastTap && lastTap.id === id &&
    performance.now() - lastTap.t < 400 && Math.abs(x - lastTap.x) < 14;

  // SIG 點兩下：先退回第一下的切換，再從這一格翻到下一個轉態
  function flipRun(id, slot) {
    const snap = lastTap.snap;
    lastTap = null;
    if (history.length && history[history.length - 1] === snap) history.pop();
    doc = JSON.parse(snap);
    const sig = findSig(id);
    const cur = sig.v[slot];
    const val = ui.tool === 'toggle' ? (cur === '1' ? '0' : '1') : ui.tool;
    let j = slot;
    while (j < sig.v.length && sig.v[j] === cur) j++;
    for (let i = slot; i < j; i++) sig.v[i] = val;
    if (snapshot() !== snap) {
      pushHistory(snap);
      syncEditor();
    }
    render();
  }

  // 開始拖一個轉態：左右兩段各至少留一格
  function startEdgeDrag(sig, at, slot, x0) {
    const st = { kind: 'edge', id: sig.id, at, at0: at, a: slot, x0, moved: false, snap: snapshot(), changed: false };
    if (sig.type === 'bus') {
      const i = sig.segs.findIndex((g) => g.s === at);
      st.lo = sig.segs[i - 1].s + 1;
      st.hi = sig.segs[i].e - 1;
    } else {
      let L = at - 1;
      while (L > 0 && sig.v[L - 1] === sig.v[at - 1]) L--;
      let R = at + 1;
      while (R < sig.v.length && sig.v[R] === sig.v[at]) R++;
      Object.assign(st, { L, R, lv: sig.v[at - 1], rv: sig.v[at], lo: L + 1, hi: R - 1 });
    }
    return st;
  }

  function beginStroke(e) {
    const h = hit(e);
    const sig = doc.signals[h.row];
    commitSegEdit();
    if (!sig) {
      clearSeg(true);
      ui.sel = null;
      render();
      return;
    }
    ui.sel = sig.id;
    hoverEdge = null;
    if (sig.type !== 'bus') clearSeg(true);
    const edge = edgeAt(sig, e);
    if (edge) {
      stroke = startEdgeDrag(sig, edge.at, h.slot, e.clientX);
    } else if (sig.type === 'bit') {
      if (isDoubleTap(sig.id, e.clientX)) {
        flipRun(sig.id, h.slot);
        stroke = { kind: 'done', id: sig.id };
      } else {
        const val = ui.tool === 'toggle' ? (sig.v[h.slot] === '1' ? '0' : '1') : ui.tool;
        stroke = { kind: 'bit', id: sig.id, slot0: h.slot, x0: e.clientX, last: h.slot, val, snap: snapshot(), changed: false };
        paint(sig, h.slot, h.slot);
      }
    } else if (sig.type === 'bus') {
      stroke = { kind: 'bus', id: sig.id, a: h.slot, b: h.slot, x0: e.clientX, moved: false };
    } else {
      stroke = { kind: 'clock', id: sig.id };
    }
    render();
  }

  function moveStroke(e) {
    const sig = findSig(stroke.id);
    if (!sig) return;
    const h = hit(e);
    if (stroke.kind === 'bit' && h.slot !== stroke.last) {
      paint(sig, stroke.last, h.slot);
      stroke.last = h.slot;
      stroke.dragged = true;
      render();
    } else if (stroke.kind === 'bus' && h.slot !== stroke.b) {
      stroke.b = h.slot;
      stroke.moved = true;
      render();
    } else if (stroke.kind === 'edge') {
      // 動超過 4 px 才算拖曳，沒動就當成點一下
      if (!stroke.moved && Math.abs(e.clientX - stroke.x0) < 4) return;
      stroke.moved = true;
      const x = e.clientX - wave.getBoundingClientRect().left - sigDx(sig);
      const pos = clamp(Math.round(x / SW()), stroke.lo, stroke.hi);
      if (pos === stroke.at) return;
      if (sig.type === 'bus') {
        const i = sig.segs.findIndex((g) => g.s === stroke.at);
        sig.segs[i - 1].e = pos;
        sig.segs[i].s = pos;
        // 選到的那一段的起點被拖走時，選取跟著走
        if (segSel && segSel.id === sig.id && segSel.s === stroke.at) segSel.s = pos;
      } else {
        for (let i = stroke.L; i < pos; i++) sig.v[i] = stroke.lv;
        for (let i = pos; i < stroke.R; i++) sig.v[i] = stroke.rv;
      }
      stroke.at = pos;
      stroke.changed = pos !== stroke.at0;
      render();
    }
  }

  // SIG 點一下（從邊緣附近點下去、沒有拖動時走這裡）
  function tapBit(sig, slot, x) {
    if (isDoubleTap(sig.id, x)) { flipRun(sig.id, slot); return; }
    const snap = snapshot();
    commit(() => { sig.v[slot] = ui.tool === 'toggle' ? (sig.v[slot] === '1' ? '0' : '1') : ui.tool; });
    lastTap = { t: performance.now(), id: sig.id, x, snap };
  }

  // BUS 點一下選那一段；點兩下加轉態
  function tapBus(sig, slot, x) {
    if (isDoubleTap(sig.id, x)) {
      lastTap = null;
      busSplit(sig, x);
      return;
    }
    lastTap = { t: performance.now(), id: sig.id, x };
    const g = sig.segs.find((q) => slot >= q.s && slot < q.e);
    if (g) selectSeg(sig.id, g.s);
  }

  function endStroke(cancelled) {
    const s = stroke;
    stroke = null;
    if (s.kind === 'done') { render(); return; }
    if (s.kind === 'bit') {
      if (s.changed) {
        pushHistory(s.snap);
        syncEditor();
      }
      lastTap = !cancelled && !s.dragged ? { t: performance.now(), id: s.id, x: s.x0, snap: s.snap } : null;
      render();
      return;
    }
    if (s.kind === 'edge' && s.changed) {
      pushHistory(s.snap);
      syncEditor();
    }
    const sig = findSig(s.id);
    if (cancelled || !sig) { render(); return; }
    if (s.kind === 'clock') {
      render();
      openSignalDialog(sig);
      return;
    }
    if (s.moved) {
      lastTap = null;
      if (s.kind === 'bus') selectRange(sig, Math.min(s.a, s.b), Math.max(s.a, s.b) + 1);
      else render();
      return;
    }
    // 沒有拖動：點一下
    if (sig.type === 'bit') tapBit(sig, s.a, s.x0);
    else tapBus(sig, s.a, s.x0);
  }

  // 第二根手指放下時，取消第一指剛開始的筆畫
  function cancelStroke() {
    if (!stroke) return;
    if ((stroke.kind === 'bit' || stroke.kind === 'edge') && stroke.changed) doc = JSON.parse(stroke.snap);
    stroke = null;
    lastTap = null;
    render();
  }

  function pinchInfo() {
    const [p, q] = [...pointers.values()];
    return {
      mid: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 },
      dist: Math.max(1, Math.hypot(p.x - q.x, p.y - q.y)),
    };
  }

  // 讓某個細分格位置停在 clientX 底下
  function keepAnchor(anchor, clientX) {
    const br = board.getBoundingClientRect();
    board.scrollLeft = anchor * SW() - (clientX - br.left - edNameW(doc));
  }

  function startGesture() {
    const { mid, dist } = pinchInfo();
    const wr = wave.getBoundingClientRect();
    gesture = { mid, dist, slotW: ui.slotW, top: board.scrollTop, anchor: (mid.x - wr.left) / SW() };
  }

  function updateGesture() {
    const { mid, dist } = pinchInfo();
    const before = SW();
    ui.slotW = clamp((gesture.slotW * dist) / gesture.dist, MIN_SW, MAX_SW);
    if (SW() !== before) render();
    keepAnchor(gesture.anchor, mid.x);
    board.scrollTop = gesture.top - (mid.y - gesture.mid.y);
  }

  function zoomAt(clientX, factor) {
    const wr = wave.getBoundingClientRect();
    const anchor = (clientX - wr.left) / SW();
    ui.slotW = clamp(ui.slotW * factor, MIN_SW, MAX_SW);
    render();
    keepAnchor(anchor, clientX);
    syncEditor();
  }

  function zoomCenter(factor) {
    const br = board.getBoundingClientRect();
    const nw = edNameW(doc);
    zoomAt(br.left + nw + (br.width - nw) / 2, factor);
  }

  wave.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // 同一個 pointer 又按下，表示上一次的放開事件漏接了：先把舊筆畫收尾
    if (pointers.has(e.pointerId)) {
      pointers.delete(e.pointerId);
      if (stroke) endStroke(true);
      if (pointers.size < 2) gesture = null;
    }
    try { wave.setPointerCapture(e.pointerId); } catch { /* 略過 */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      cancelStroke();
      startGesture();
      return;
    }
    if (pointers.size > 2 || gesture) return;
    e.preventDefault();
    beginStroke(e);
  });

  wave.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) {
      if (e.pointerType !== 'touch' && !pointers.size) hoverSig(e);
      return;
    }
    // 滑鼠按鍵已經放開卻沒收到 pointerup
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      wavePointerEnd(e);
      return;
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (gesture) updateGesture();
    else if (stroke) moveStroke(e);
  });

  function wavePointerEnd(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (gesture) {
      if (pointers.size < 2) {
        gesture = null;
        syncEditor();
      }
      return;
    }
    if (stroke) endStroke(e.type === 'pointercancel' || e.type === 'lostpointercapture');
  }
  wave.addEventListener('pointerup', wavePointerEnd);
  wave.addEventListener('pointerleave', clearHover);
  wave.addEventListener('pointercancel', wavePointerEnd);
  wave.addEventListener('lostpointercapture', wavePointerEnd);

  board.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    zoomAt(e.clientX, Math.exp(-e.deltaY * 0.0025));
  }, { passive: false });

  names.addEventListener('click', (e) => {
    const row = e.target.closest('.name-row[data-id]');
    if (!row) return;
    const sig = findSig(row.dataset.id);
    if (!sig) return;
    ui.sel = sig.id;
    render();
    openSignalDialog(sig);
  });

  // ---------- 編輯器的匯出 ----------
  const docBase = () => safeName(doc.title, 'timing');

  function exportSVG() {
    const { svg } = buildExport(doc, SW());
    return saveBlob(new Blob([svg], { type: 'image/svg+xml' }), `${docBase()}.svg`);
  }

  async function exportPNG() {
    const base = buildExport(doc, SW());
    // iPad 的 canvas 上限約 1,600 萬像素
    const scale = Math.min(2, Math.sqrt(16e6 / (base.w * base.h)));
    const img = await loadImage(svgURL(buildExport(doc, SW(), scale).svg));
    const c = document.createElement('canvas');
    c.width = Math.round(base.w * scale);
    c.height = Math.round(base.h * scale);
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    await saveBlob(await canvasToBlob(c), `${docBase()}.png`);
  }

  async function copyWaveDrom() {
    const text = waveDromText(doc);
    try {
      await navigator.clipboard.writeText(text);
      flash('已複製 WaveDrom 文字，可以直接貼給 Claude（也能貼到 wavedrom.com/editor.html 看圖）。');
    } catch {
      openDialog({
        title: 'WaveDrom 文字',
        html: '<div class="muted small">自動複製失敗，請全選後手動複製。</div>' +
          `<textarea class="mono" readonly>${esc(text)}</textarea>`,
        actions: [{ label: '關閉', primary: true, cls: 'primary' }],
        focus: 'textarea',
      });
    }
  }

  // ---------- 編輯器工具列 ----------
  document.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => addSignal(b.dataset.add)));
  $('#tplBtn').addEventListener('click', openTemplateDialog);
  document.querySelectorAll('#tools [data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
  document.querySelectorAll('#subSeg [data-sub]').forEach((b) => b.addEventListener('click', () => setSub(Number(b.dataset.sub))));
  $('#undoBtn').addEventListener('click', undo);
  $('#redoBtn').addEventListener('click', redo);
  $('#zoomIn').addEventListener('click', () => zoomCenter(1.25));
  $('#zoomOut').addEventListener('click', () => zoomCenter(1 / 1.25));
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#docTitle').addEventListener('click', openSettings);
  $('#docTitle').addEventListener('keydown', (e) => { if (e.key === 'Enter') openSettings(); });
  $('#doneBtn').addEventListener('click', closeEditor);
  $('#deleteBtn').addEventListener('click', deleteEditingItem);
  $('#copyTextBtn').addEventListener('click', copyWaveDrom);
  $('#pngBtn').addEventListener('click', guarded(exportPNG));
  $('#svgBtn').addEventListener('click', guarded(exportSVG));

  // =====================================================================
  //  心智圖：中央主題往外放射；第一層主題用圓圈、一個主題一個顏色，再往外是文字
  //  （畫法參考 Tony Buzan：中央最大、主線最粗、越往外越細，一條線一個關鍵詞）
  // =====================================================================
  // 筆記上的項目：{ id, type: 'mindmap', x, y, doc }
  // doc：{ v: 1, scale: 在筆記上的大小（也是編輯器的縮放）, root: 節點 }
  // 節點：{ id, t: 文字, ic: 圖示（emoji，可空）, c: 顏色（只看第一層，空的就照順序配色）, k: [子節點] }
  const MM_COLORS = ['#e09a00', '#3f6fd8', '#e0612a', '#4e9a36', '#8c5fcf', '#0f8f96', '#cf4b85', '#8a6a3c'];
  const MM_ROOT_FILL = '#0f6674';
  const MM_MAIN_LINE = '#8db4ba';
  const MM_ICONS = ['💡', '🎯', '📌', '❓', '✅', '❌', '⚠️', '🔍', '🧩', '⚙️', '🔧', '🐞', '📈', '⏱️', '📚', '📝',
    '💰', '👥', '🚀', '🔒', '🧪', '🖥️', '🔌', '📦', '⭐', '❤️'];
  const MM_MAX_NODES = 600;
  const MM_MAX_DEPTH = 10;
  const MM_PH = '新主題';
  const MM_PAD = 28;
  const MM_F = [
    { size: 19, weight: 700, lh: 24, max: 132 },   // 中央
    { size: 15, weight: 600, lh: 20, max: 104 },   // 第一層（圓圈）
    { size: 14, weight: 600, lh: 19, max: 220 },   // 第二層
    { size: 13.5, weight: 400, lh: 18, max: 220 },  // 第三層以後
  ];
  const mmFontOf = (depth) => MM_F[Math.min(depth, 3)];
  const mmFont = (f) => `${f.weight} ${f.size}px ${FONT}`;

  const mmNode = (t = '', k = []) => ({ id: uid(), t, ic: '', c: '', k });
  const mmBlank = () => ({ v: 1, scale: 1, root: mmNode('中心主題', [mmNode('主題 1'), mmNode('主題 2'), mmNode('主題 3')]) });

  function normalizeMind(raw) {
    let count = 0;
    const seen = new Set();
    const node = (n, depth) => {
      count++;
      let id = n && typeof n.id === 'string' && n.id ? n.id.slice(0, 24) : uid();
      while (seen.has(id)) id = uid();
      seen.add(id);
      const out = {
        id,
        t: n && typeof n.t === 'string' ? n.t.slice(0, 200) : '',
        ic: n && typeof n.ic === 'string' ? [...n.ic].slice(0, 4).join('') : '',
        c: n && typeof n.c === 'string' && /^#[0-9a-f]{6}$/i.test(n.c) ? n.c : '',
        k: [],
      };
      if (n && Array.isArray(n.k) && depth < MM_MAX_DEPTH) {
        for (const ch of n.k) {
          if (count >= MM_MAX_NODES) break;
          if (ch && typeof ch === 'object') out.k.push(node(ch, depth + 1));
        }
      }
      return out;
    };
    const ok = raw && typeof raw === 'object';
    const r = ok && raw.root && typeof raw.root === 'object' ? raw.root : { t: '中心主題' };
    return { v: 1, scale: num(ok ? raw.scale : 1, 0.3, 3, 1), root: node(r, 0) };
  }

  // 文字換行：英數字、符號串不拆開，中文一個字一個字排；太長的英數字串硬切
  function mmWrap(text, f) {
    const font = mmFont(f);
    const out = [];
    const fits = (s) => textW(s, font) <= f.max;
    for (const para of String(text).split('\n')) {
      const toks = para.match(/[A-Za-z0-9_.\-/#+:]+|\s+|./gu) || [''];
      let line = '';
      for (let tk of toks) {
        if (fits((line + tk).trimEnd())) {
          line += tk;
          continue;
        }
        if (line.trim()) out.push(line.trimEnd());
        line = '';
        tk = tk.trimStart();
        while (tk && !fits(tk)) {
          let n = tk.length - 1;
          while (n > 1 && !fits(tk.slice(0, n))) n--;
          out.push(tk.slice(0, n));
          tk = tk.slice(n);
        }
        line = tk;
      }
      out.push(line.trimEnd());
    }
    return out.slice(0, 10);
  }

  // 版面：中央在 (0, 0)。第一層從右上開始順時針排：前一半放右邊（上到下），後一半放左邊（下到上）。
  // 第二層以後是文字，往外一欄一欄排，彎線從父節點的外緣散開（像大括號）。
  function mmLayout(doc) {
    const meas = new Map();
    const measure = (n, depth) => {
      const f = mmFontOf(depth);
      const label = n.t || MM_PH;
      if (depth <= 1) {
        const lines = mmWrap(label, f);
        const tw = Math.max(1, ...lines.map((l) => textW(l, mmFont(f))));
        const icH = n.ic ? (depth === 0 ? 32 : 26) : 0;
        const th = lines.length * f.lh + icH;
        const r = Math.max(depth === 0 ? 56 : 40, Math.ceil(Math.hypot(tw / 2, th / 2) + (depth === 0 ? 14 : 10)));
        meas.set(n, { f, lines, icH, r, w: 2 * r, h: 2 * r });
      } else {
        const lines = mmWrap((n.ic ? `${n.ic} ` : '') + label, f);
        const tw = Math.max(1, ...lines.map((l) => textW(l, mmFont(f))));
        meas.set(n, { f, lines, w: Math.ceil(tw) + 4, h: lines.length * f.lh });
      }
      for (const ch of n.k) measure(ch, depth + 1);
    };
    measure(doc.root, 0);

    const KGAP = 6;
    const bhs = new Map();
    const bh = (n, depth) => {
      if (bhs.has(n)) return bhs.get(n);
      const m = meas.get(n);
      const own = m.h + (depth >= 2 ? 10 : 0);
      const kids = n.k.length ? n.k.reduce((a, ch) => a + bh(ch, depth + 1), 0) + KGAP * (n.k.length - 1) : 0;
      const v = Math.max(own, kids);
      bhs.set(n, v);
      return v;
    };

    const nodes = [];
    const links = [];
    const root = doc.root;
    const R0 = meas.get(root).r;
    nodes.push({ n: root, depth: 0, side: 0, cx: 0, cy: 0, ...meas.get(root) });

    const curve = (sx, sy, ex, ey, side, c) =>
      `M${r1(sx)} ${r1(sy)}C${r1(sx + side * c)} ${r1(sy)} ${r1(ex - side * c)} ${r1(ey)} ${r1(ex)} ${r1(ey)}`;

    // p 的子節點：彎線從 (sx, sy) 散開，文字靠近 p 的那一邊對齊 xNear
    const placeKids = (p, depth, side, color, sx, sy, xNear) => {
      const total = p.k.reduce((a, ch) => a + bh(ch, depth), 0) + KGAP * (p.k.length - 1);
      let y = sy - total / 2;
      for (const ch of p.k) {
        const h = bh(ch, depth);
        const cy = y + h / 2;
        const m = meas.get(ch);
        const x = side > 0 ? xNear : xNear - m.w;
        nodes.push({ n: ch, depth, side, color, x, y: cy - m.h / 2, cy, ...m });
        const ex = side > 0 ? x - 3 : x + m.w + 3;
        links.push({ d: curve(sx, sy, ex, cy, side, Math.abs(ex - sx) * 0.5), color, w: depth === 2 ? 2.6 : 1.8 });
        if (ch.k.length) {
          const fx = side > 0 ? x + m.w + 4 : x - 4;
          placeKids(ch, depth + 1, side, color, fx, cy, fx + side * 30);
        }
        y += h + KGAP;
      }
    };

    const L1 = root.k;
    const nR = Math.ceil(L1.length / 2);
    const sides = [
      [L1.slice(0, nR).map((n, i) => ({ n, i })), 1],
      [L1.slice(nR).map((n, i) => ({ n, i: i + nR })).reverse(), -1],
    ];
    for (const [list, side] of sides) {
      if (!list.length) continue;
      const hs = list.map(({ n }) => bh(n, 1));
      const sum = hs.reduce((a, b) => a + b, 0) + 28 * (list.length - 1);
      // 主題少的時候拉開一點，看起來是從中央放射出去
      const spread = list.length > 1 ? Math.max(0, R0 * 2 + 60 - sum) / (list.length - 1) : 0;
      let y = -(sum + spread * (list.length - 1)) / 2;
      list.forEach(({ n, i }, j) => {
        const m = meas.get(n);
        const cy = y + hs[j] / 2;
        const cx = side * (R0 + 64 + m.r);
        const color = n.c || MM_COLORS[i % MM_COLORS.length];
        nodes.push({ n, depth: 1, side, color, cx, cy, ...m });
        // 主線：從中央的圓邊往外，進主題圓圈時轉成水平
        const a = Math.atan2(cy, cx);
        const sx = R0 * Math.cos(a);
        const sy = R0 * Math.sin(a);
        const ex = cx - side * m.r;
        const len = Math.hypot(ex - sx, cy - sy);
        links.push({
          d: `M${r1(sx)} ${r1(sy)}C${r1(sx + Math.cos(a) * len * 0.35)} ${r1(sy + Math.sin(a) * len * 0.35)} ` +
            `${r1(ex - side * len * 0.35)} ${r1(cy)} ${r1(ex)} ${r1(cy)}`,
          color: MM_MAIN_LINE, w: 5,
        });
        if (n.k.length) placeKids(n, 2, side, color, cx + side * m.r, cy, cx + side * (m.r + 40));
        y += hs[j] + 28 + spread;
      });
    }

    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const nd of nodes) {
      const b = nd.depth <= 1
        ? [nd.cx - nd.r, nd.cy - nd.r, nd.cx + nd.r, nd.cy + nd.r]
        : [nd.x, nd.y, nd.x + nd.w, nd.y + nd.h];
      x0 = Math.min(x0, b[0]);
      y0 = Math.min(y0, b[1]);
      x1 = Math.max(x1, b[2]);
      y1 = Math.max(y1, b[3]);
    }
    return { nodes, links, x0, y0, w: x1 - x0, h: y1 - y0 };
  }

  // 心智圖的 SVG（筆記卡片、編輯器、匯出共用）。sel：編輯器裡選取中的節點
  function buildMindSVG(doc, opt = {}) {
    const L = mmLayout(doc);
    const s = opt.scale ?? doc.scale;
    const tx = MM_PAD - L.x0;
    const ty = MM_PAD - L.y0;
    const W = Math.ceil(L.w + MM_PAD * 2);
    const H = Math.ceil(L.h + MM_PAD * 2);
    const textLines = (lines, f, x, cy, anchor, fill, dy0 = 0) => {
      const top = cy - (lines.length * f.lh) / 2 + dy0;
      return lines.map((l, i) => `<text x="${r1(x)}" y="${r1(top + (i + 0.5) * f.lh)}" dy="0.35em" text-anchor="${anchor}" ` +
        `font-size="${f.size}" font-weight="${f.weight}" fill="${fill}">${esc(l)}</text>`).join('');
    };
    let out = L.links.map((l) => `<path d="${l.d}" fill="none" stroke="${l.color}" stroke-width="${l.w}" stroke-linecap="round"/>`).join('');
    for (const nd of L.nodes) {
      const n = nd.n;
      const ph = !n.t;
      const sel = opt.sel === n.id;
      out += `<g data-id="${esc(n.id)}">`;
      if (nd.depth <= 1) {
        const root = nd.depth === 0;
        out += root
          ? `<circle cx="${r1(nd.cx)}" cy="${r1(nd.cy)}" r="${nd.r}" fill="${MM_ROOT_FILL}"/>`
          : `<circle cx="${r1(nd.cx)}" cy="${r1(nd.cy)}" r="${nd.r}" fill="#ffffff" stroke="${nd.color}" stroke-width="3" filter="url(#mmSh)"/>`;
        const fill = root ? (ph ? '#b8d4d8' : '#ffffff') : ph ? '#9aa3ab' : '#1f2328';
        if (n.ic) {
          out += `<text x="${r1(nd.cx)}" y="${r1(nd.cy - (nd.lines.length * nd.f.lh) / 2)}" text-anchor="middle" ` +
            `font-size="${root ? 26 : 21}">${esc(n.ic)}</text>`;
        }
        out += textLines(nd.lines, nd.f, nd.cx, nd.cy, 'middle', fill, nd.icH / 2);
        if (sel) out += `<circle cx="${r1(nd.cx)}" cy="${r1(nd.cy)}" r="${nd.r + 6}" fill="none" stroke="#0a84ff" stroke-width="3"/>`;
      } else {
        const right = nd.side > 0;
        out += `<rect x="${r1(nd.x - 6)}" y="${r1(nd.y - 4)}" width="${r1(nd.w + 12)}" height="${r1(nd.h + 8)}" rx="6" ` +
          `fill="${sel ? '#eaf2ff' : '#ffffff'}" fill-opacity="${sel ? 1 : 0}"${sel ? ' stroke="#0a84ff" stroke-width="2"' : ''}/>`;
        out += textLines(nd.lines, nd.f, right ? nd.x : nd.x + nd.w, nd.cy, right ? 'start' : 'end', ph ? '#9aa3ab' : '#24292f');
      }
      out += '</g>';
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${r2(W * s)}" height="${r2(H * s)}" viewBox="0 0 ${W} ${H}" ` +
      `font-family="${FONT}"><defs><filter id="mmSh" x="-20%" y="-20%" width="140%" height="140%">` +
      '<feDropShadow dx="0" dy="1.5" stdDeviation="2.2" flood-color="#0f1720" flood-opacity="0.18"/></filter></defs>' +
      `<rect width="${W}" height="${H}" fill="#ffffff"/><g transform="translate(${r1(tx)},${r1(ty)})">${out}</g></svg>`;
    return { svg, w: r2(W * s), h: r2(H * s) };
  }

  // ---------- 大綱文字：給 Claude 讀，也可以整段貼進來 ----------
  // 第一行是中央主題，往下每層多縮兩格、前面加「- 」
  function mmOutline(doc) {
    const out = [doc.root.t || MM_PH];
    const walk = (n, depth) => {
      for (const ch of n.k) {
        out.push(`${'  '.repeat(depth)}- ${(ch.t || MM_PH).replace(/\n/g, ' ')}`);
        walk(ch, depth + 1);
      }
    };
    walk(doc.root, 0);
    return out.join('\n');
  }

  // 大綱 → 節點。認得縮排（空白或 Tab）、「- * + •」、「1.」、Markdown 標題（# 中央、## 第一層…）。
  // 第一行不是項目符號也不是標題，就當中央主題。最上層不只一個時，自動加一個「中心主題」。
  // old：原本的節點；同一條路徑（每層文字都一樣）的節點沿用原本的 id、圖示、顏色。
  function mmParseOutline(text, old) {
    const rows = [];
    for (const raw of String(text).replace(/\t/g, '  ').split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const m = raw.match(/^(\s*)(?:(#{1,6})\s+|([-*+•]|\d+[.)])\s+)?(.*)$/);
      rows.push({ indent: m[1].length, head: m[2] ? m[2].length : 0, bullet: !!m[3], t: m[4].trim().slice(0, 200) });
    }
    if (!rows.length) return null;
    let headDepth = -1;
    let stack = [];
    rows.forEach((r, i) => {
      if (r.head) {
        r.depth = r.head - 1;
        headDepth = r.depth;
        stack = [];
      } else if (i === 0 && !r.bullet) {
        r.depth = 0;
        headDepth = 0;
        stack = [];
      } else {
        while (stack.length && stack[stack.length - 1] >= r.indent) stack.pop();
        r.depth = headDepth + 1 + stack.length;
        stack.push(r.indent);
      }
    });
    // 不能一次跳兩層
    let prev = -1;
    for (const r of rows) {
      r.depth = Math.min(r.depth, prev + 1);
      prev = r.depth;
    }
    const tops = rows.filter((r) => r.depth === 0).length;
    if (tops !== 1 || rows[0].depth !== 0) {
      for (const r of rows) r.depth++;
      rows.unshift({ depth: 0, t: '中心主題' });
    }
    const keep = new Map();
    if (old) {
      const walk = (n, path) => {
        const p = `${path}\u0001${n.t}`;
        if (!keep.has(p)) keep.set(p, n);
        for (const ch of n.k) walk(ch, p);
      };
      walk(old, '');
    }
    const used = new Set();
    const make = (t, path) => {
      const o = keep.get(path);
      const n = mmNode(t);
      if (o && !used.has(o.id)) {
        used.add(o.id);
        Object.assign(n, { id: o.id, ic: o.ic, c: o.c });
      }
      return n;
    };
    const root = make(rows[0].t, `\u0001${rows[0].t}`);
    const chain = [{ n: root, path: `\u0001${rows[0].t}` }];
    let count = 1;
    for (const r of rows.slice(1)) {
      if (count >= MM_MAX_NODES || r.depth > MM_MAX_DEPTH) continue;
      chain.length = r.depth;
      const parent = chain[r.depth - 1];
      const path = `${parent.path}\u0001${r.t}`;
      const n = make(r.t, path);
      parent.n.k.push(n);
      chain.push({ n, path });
      count++;
    }
    return root;
  }

  // ---------- 心智圖編輯器 ----------
  let mm = null;   // { id, doc, snap, start, hist, fut, sel, typing }
  const mmOpen = () => mm !== null;
  const mmEl = $('#mmEditor');
  const mmBoard = $('#mmBoard');
  const mmStage = $('#mmStage');
  const mmText = $('#mmText');
  const mmProp = $('#mmProp');
  const mmHintEl = $('#mmHint');
  const mmPointers = new Map();
  let mmGest = null;   // 手指捲動或捏合：{ kind, ... }
  let mmTapAt = null;  // 上一次點節點：{ id, t }，用來判斷點兩下

  const mmSnap = () => JSON.stringify(mm.doc);

  function mmFind(id, n = mm.doc.root, parent = null, depth = 0) {
    if (n.id === id) return { n, parent, depth, i: parent ? parent.k.indexOf(n) : -1 };
    for (const ch of n.k) {
      const r = mmFind(id, ch, n, depth + 1);
      if (r) return r;
    }
    return null;
  }
  const mmCount = (n) => 1 + n.k.reduce((a, ch) => a + mmCount(ch), 0);

  function mindHint() {
    const nav = TOUCH ? '一指拖曳捲動、兩指捏合縮放' : 'Ctrl＋滾輪縮放';
    return '點主題選取，在上面的輸入列打字（Apple Pencil 可以直接寫）　·　Enter 加同層、Tab 加子主題，' +
      `或用「＋子主題」「＋同層」　·　「大綱」可以整段貼上縮排文字　·　${nav}　·　按「完成」回到筆記`;
  }

  // 寫回筆記（不進筆記的復原紀錄；關閉編輯器時整段算一步）
  function mmSync() {
    const i = nb.items.findIndex((x) => x.id === mm.id);
    if (i < 0) return;
    const json = JSON.stringify(mm.doc);
    if (JSON.stringify(nb.items[i].doc) === json) return;
    const items = nb.items.slice();
    items[i] = { ...nb.items[i], doc: JSON.parse(json) };
    nb.items = items;
    baseDirty = true;
    nbSaveSoon();
  }

  function mmPush(snap) {
    mm.hist.push(snap);
    if (mm.hist.length > MAX_HISTORY) mm.hist.shift();
    mm.fut = [];
  }

  // 打字算一步：從開始打到換節點、按 Enter 或離開輸入列
  function mmEndTyping() {
    if (!mm || mm.typing === null) return;
    if (mmSnap() !== mm.typing) mmPush(mm.typing);
    mm.typing = null;
  }

  function mmCommit(fn) {
    mmEndTyping();
    const snap = mmSnap();
    fn();
    if (mmSnap() !== snap) {
      mmPush(snap);
      mmSync();
    }
    mmRender();
    mmSyncInput();
  }

  function mmRestore(json) {
    const scale = mm.doc.scale;
    mm.doc = JSON.parse(json);
    mm.doc.scale = scale;   // 縮放不算在復原裡
    if (!mmFind(mm.sel)) mm.sel = mm.doc.root.id;
    mmSync();
    mmRender();
    mmSyncInput();
  }

  function mmUndo() {
    mmEndTyping();
    if (!mm.hist.length) return;
    mm.fut.push(mmSnap());
    mmRestore(mm.hist.pop());
  }

  function mmRedo() {
    mmEndTyping();
    if (!mm.fut.length) return;
    mm.hist.push(mmSnap());
    mmRestore(mm.fut.pop());
  }

  // 重畫時中央主題留在畫面上同一個位置：左邊的主題變多、變長時，整張圖才不會往右跳
  const mmRootPos = () => {
    const g = mmStage.querySelector('g[data-id]');
    if (!g) return null;
    const r = g.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };

  function mmRender() {
    if (!mm) return;
    const before = mmRootPos();
    mmStage.innerHTML = buildMindSVG(mm.doc, { sel: mm.sel }).svg;
    const after = before && mmRootPos();
    if (after) {
      mmBoard.scrollLeft += after.x - before.x;
      mmBoard.scrollTop += after.y - before.y;
    }
    $('#mmUndo').disabled = !mm.hist.length && !(mm.typing !== null && mmSnap() !== mm.typing);
    $('#mmRedo').disabled = !mm.fut.length;
    const f = mm.sel && mmFind(mm.sel);
    const isRoot = !!f && f.depth === 0;
    for (const b of mmEl.querySelectorAll('[data-mm-need]')) {
      const need = b.dataset.mmNeed;
      b.disabled = !f || (need === 'nonroot' && isRoot) ||
        (need === 'up' && (isRoot || f.i <= 0)) || (need === 'down' && (isRoot || f.i >= f.parent.k.length - 1)) ||
        (need === 'out' && f.depth < 2) || (need === 'in' && (isRoot || f.i <= 0));
    }
  }

  function mmSyncInput() {
    const f = mm && mm.sel && mmFind(mm.sel);
    mmProp.classList.toggle('on', !!f);
    if (!f) {
      mmText.value = '';
      mmText.disabled = true;
      return;
    }
    mmText.disabled = false;
    if (mmText.value !== f.n.t) mmText.value = f.n.t;
    $('#mmWhat').textContent = f.depth === 0 ? '中央主題' : `第 ${f.depth} 層`;
  }

  // 讓選取的節點在畫面裡（新增的節點可能在畫面外）
  function mmReveal(id, center) {
    const el = id && mmStage.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!el) return;
    const br = mmBoard.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (center) {
      mmBoard.scrollLeft += er.left + er.width / 2 - (br.left + br.width / 2);
      mmBoard.scrollTop += er.top + er.height / 2 - (br.top + br.height / 2);
      return;
    }
    const m = 40;
    if (er.left < br.left + m) mmBoard.scrollLeft -= br.left + m - er.left;
    else if (er.right > br.right - m) mmBoard.scrollLeft += er.right - (br.right - m);
    if (er.top < br.top + m) mmBoard.scrollTop -= br.top + m - er.top;
    else if (er.bottom > br.bottom - m) mmBoard.scrollTop += er.bottom - (br.bottom - m);
  }

  function mmSelect(id, edit) {
    if (mm.sel !== id) mmEndTyping();
    mm.sel = id;
    mmRender();
    mmSyncInput();
    if (id) mmReveal(id);
    if (edit && id) {
      mmText.focus();
      mmText.select();
    }
  }

  function openMind(id) {
    const item = nb.items.find((x) => x.id === id && x.type === 'mindmap');
    if (!item) return;
    act = null;
    pan = null;
    tapCand = null;
    badgeDown = null;
    selId = null;
    flashMsg = '';
    clearTimeout(flashTimer);
    const doc = deepCopy(item.doc);
    mm = { id, doc, snap: { strokes: nb.strokes, items: nb.items }, start: JSON.stringify(doc), hist: [], fut: [], sel: doc.root.id, typing: null };
    mmPointers.clear();
    mmGest = null;
    mmTapAt = null;
    document.body.classList.add('mm-editing');
    mmRender();
    mmSyncInput();
    updateHint();
    requestAnimationFrame(() => mmReveal(mm && mm.doc.root.id, true));
  }

  function closeMind() {
    if (!mm) return;
    mmText.blur();
    mmEndTyping();
    mmSync();
    const item = nb.items.find((x) => x.id === mm.id);
    if (item && JSON.stringify(item.doc) !== mm.start) pushNbHistory(mm.snap);
    mm = null;
    document.body.classList.remove('mm-editing');
    baseDirty = true;
    scheduleDraw();
    renderRail();
    updateHint();
  }

  function deleteMindItem() {
    if (!confirm('刪除這張心智圖？回到筆記後可以按 ↶ 復原。')) return;
    const id = mm.id;
    pushNbHistory(mm.snap);
    mm = null;
    document.body.classList.remove('mm-editing');
    nb.items = nb.items.filter((x) => x.id !== id);
    nbChanged();
    updateHint();
  }

  // ---------- 編輯動作 ----------
  function mmAddChild() {
    const f = mmFind(mm.sel);
    if (!f) return;
    if (mmCount(mm.doc.root) >= MM_MAX_NODES) {
      flash(`心智圖最多 ${MM_MAX_NODES} 個主題。`);
      return;
    }
    if (f.depth >= MM_MAX_DEPTH) {
      flash(`最多 ${MM_MAX_DEPTH} 層。`);
      return;
    }
    const n = mmNode('');
    mmCommit(() => f.n.k.push(n));
    mmSelect(n.id, true);
  }

  function mmAddSibling() {
    const f = mmFind(mm.sel);
    if (!f) return;
    if (!f.parent) {
      mmAddChild();
      return;
    }
    if (mmCount(mm.doc.root) >= MM_MAX_NODES) {
      flash(`心智圖最多 ${MM_MAX_NODES} 個主題。`);
      return;
    }
    const n = mmNode('');
    mmCommit(() => f.parent.k.splice(f.i + 1, 0, n));
    mmSelect(n.id, true);
  }

  function mmDelete() {
    const f = mmFind(mm.sel);
    if (!f || !f.parent) return;
    const next = f.parent.k[f.i + 1] || f.parent.k[f.i - 1] || f.parent;
    mmCommit(() => f.parent.k.splice(f.i, 1));
    mmSelect(next.id);
    if (f.n.k.length) flash(`已刪除「${f.n.t || MM_PH}」和底下 ${mmCount(f.n) - 1} 個主題，按「↶ 復原」可以救回來。`);
  }

  function mmMove(dir) {
    const f = mmFind(mm.sel);
    if (!f || !f.parent) return;
    const j = f.i + dir;
    if (j < 0 || j >= f.parent.k.length) return;
    mmCommit(() => {
      const a = f.parent.k;
      [a[f.i], a[j]] = [a[j], a[f.i]];
    });
    mmReveal(mm.sel);
  }

  // 升一層：變成父節點的下一個兄弟；降一層：變成前一個兄弟的最後一個子節點
  function mmOutdent() {
    const f = mmFind(mm.sel);
    if (!f || f.depth < 2) return;
    const g = mmFind(f.parent.id);
    mmCommit(() => {
      f.parent.k.splice(f.i, 1);
      g.parent.k.splice(g.i + 1, 0, f.n);
    });
    mmReveal(mm.sel);
  }

  function mmIndent() {
    const f = mmFind(mm.sel);
    if (!f || !f.parent || f.i <= 0) return;
    const prev = f.parent.k[f.i - 1];
    mmCommit(() => {
      f.parent.k.splice(f.i, 1);
      prev.k.push(f.n);
    });
    mmReveal(mm.sel);
  }

  // 顏色跟著第一層的主題（整個分支同一個顏色）
  function mmBranchOf(id) {
    const r = mm.doc.root;
    return r.k.find((b) => b.id === id || !!mmFind(id, b));
  }

  function mmColorDialog() {
    const br = mmBranchOf(mm.sel);
    if (!br) {
      flash('中央主題的顏色固定；選第一層以下的主題，可以換整個分支的顏色。');
      return;
    }
    const i = mm.doc.root.k.indexOf(br);
    const auto = MM_COLORS[i % MM_COLORS.length];
    openDialog({
      title: `「${br.t || MM_PH}」分支的顏色`,
      html: '<div class="swatches mm-sw">' +
        MM_COLORS.map((c) => `<button type="button" class="sw${(br.c || auto) === c ? ' on' : ''}" data-c="${c}" ` +
          `style="background:${c}" aria-label="${c}"></button>`).join('') +
        '</div><div class="muted small">整個分支（這個主題和往外的線）都會換成這個顏色。</div>',
      init: (root) => root.querySelectorAll('[data-c]').forEach((b) => b.addEventListener('click', () => {
        mmCommit(() => { br.c = b.dataset.c === auto ? '' : b.dataset.c; });
        closeDialog();
      })),
      actions: [{ label: '關閉' }],
    });
  }

  function mmIconDialog() {
    const f = mmFind(mm.sel);
    if (!f) return;
    openDialog({
      title: '圖示',
      html: '<div class="mm-icons">' +
        MM_ICONS.map((e) => `<button type="button" data-ic="${e}"${f.n.ic === e ? ' class="on"' : ''}>${e}</button>`).join('') +
        '</div><div class="muted small">圖示放在主題文字的上面（中央與第一層）或前面（往外的主題）。</div>',
      init: (root) => root.querySelectorAll('[data-ic]').forEach((b) => b.addEventListener('click', () => {
        mmCommit(() => { f.n.ic = b.dataset.ic; });
        closeDialog();
      })),
      actions: [
        { label: '拿掉圖示', run: () => { mmCommit(() => { f.n.ic = ''; }); return true; } },
        { label: '關閉' },
      ],
    });
  }

  function mmOutlineDialog() {
    mmEndTyping();
    openDialog({
      title: '大綱',
      html: '<div class="muted small">一行一個主題，往右縮排就是下一層（可以用空白、Tab、「- 」、「1.」，或 Markdown 的 # 標題）。' +
        '第一行是中央主題。可以把 Claude 給的條列整段貼進來；按「套用」換掉整張心智圖，按「↶ 復原」可以還原。</div>' +
        `<textarea id="mmOutline" class="mm-outline" spellcheck="false">${esc(mmOutline(mm.doc))}</textarea>`,
      focus: '#mmOutline',
      actions: [
        { label: '取消' },
        {
          label: '套用',
          primary: true,
          cls: 'primary',
          run: (root) => {
            const r = mmParseOutline(root.querySelector('#mmOutline').value, mm.doc.root);
            if (!r) {
              alert('大綱是空的。');
              return false;
            }
            mmCommit(() => { mm.doc.root = r; });
            if (!mmFind(mm.sel)) mmSelect(mm.doc.root.id);
            requestAnimationFrame(() => mmReveal(mm && mm.doc.root.id, true));
            return true;
          },
        },
      ],
    });
  }

  async function mmCopyText() {
    mmEndTyping();
    const text = mmOutline(mm.doc);
    try {
      await navigator.clipboard.writeText(text);
      flash('已複製心智圖的大綱文字，可以直接貼給 Claude。');
    } catch {
      openDialog({
        title: '心智圖的大綱文字',
        html: '<div class="muted small">自動複製失敗，請全選後手動複製。</div>' +
          `<textarea class="mono" readonly>${esc(text)}</textarea>`,
        actions: [{ label: '關閉', primary: true, cls: 'primary' }],
        focus: 'textarea',
      });
    }
  }

  const mmBase = () => safeName(mm.doc.root.t, 'mindmap');

  async function mmExportPNG() {
    mmEndTyping();
    const base = buildMindSVG(mm.doc, { scale: 1 });
    const scale = Math.min(2, Math.sqrt(16e6 / (base.w * base.h)));
    const img = await loadImage(svgURL(buildMindSVG(mm.doc, { scale }).svg));
    const c = document.createElement('canvas');
    c.width = Math.round(base.w * scale);
    c.height = Math.round(base.h * scale);
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    await saveBlob(await canvasToBlob(c), `${mmBase()}.png`);
  }

  // 縮放：也決定心智圖放在筆記上的大小；以畫面中心為準
  function mmZoom(factor, clientX, clientY) {
    const br = mmBoard.getBoundingClientRect();
    const px = (clientX ?? br.left + br.width / 2) - br.left;
    const py = (clientY ?? br.top + br.height / 2) - br.top;
    const svg = mmStage.firstElementChild;
    const sr = svg.getBoundingClientRect();
    const ax = (br.left + px - sr.left) / sr.width;
    const ay = (br.top + py - sr.top) / sr.height;
    const s = clamp(mm.doc.scale * factor, 0.4, 2.5);
    if (s === mm.doc.scale) return;
    mm.doc.scale = r2(s);
    mmRender();
    mmSync();
    const nr = mmStage.firstElementChild.getBoundingClientRect();
    mmBoard.scrollLeft += nr.left + ax * nr.width - (br.left + px);
    mmBoard.scrollTop += nr.top + ay * nr.height - (br.top + py);
  }

  // ---------- 編輯器裡的點選、捲動、捏合 ----------
  mmStage.addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });

  mmStage.addEventListener('pointerdown', (e) => {
    if (!mm) return;
    mmPointers.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, type: e.pointerType });
    try { mmStage.setPointerCapture(e.pointerId); } catch { /* 略過 */ }
    if (mmPointers.size === 2) {
      const [p, q] = [...mmPointers.values()];
      mmGest = { kind: 'pinch', dist: Math.max(1, Math.hypot(p.x - q.x, p.y - q.y)), mx: (p.x + q.x) / 2, my: (p.y + q.y) / 2 };
    } else if (mmPointers.size === 1) {
      mmGest = { kind: 'tap', id: e.pointerId };
    }
  });

  mmStage.addEventListener('pointermove', (e) => {
    const p = mmPointers.get(e.pointerId);
    if (!p || !mm) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (mmGest && mmGest.kind === 'pinch' && mmPointers.size >= 2) {
      const [a, b] = [...mmPointers.values()];
      const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      mmBoard.scrollLeft -= mx - mmGest.mx;
      mmBoard.scrollTop -= my - mmGest.my;
      if (Math.abs(dist / mmGest.dist - 1) > 0.04) {
        mmZoom(dist / mmGest.dist, mx, my);
        mmGest.dist = dist;
      }
      mmGest.mx = mx;
      mmGest.my = my;
      return;
    }
    if (mmGest && mmGest.kind === 'tap' && Math.hypot(e.clientX - p.x0, e.clientY - p.y0) > 8) mmGest = { kind: 'pan' };
    if (mmGest && mmGest.kind === 'pan') {
      mmBoard.scrollLeft -= dx;
      mmBoard.scrollTop -= dy;
    }
  });

  function mmPointerEnd(e) {
    const p = mmPointers.get(e.pointerId);
    if (!p) return;
    mmPointers.delete(e.pointerId);
    const g = mmGest;
    if (!mmPointers.size) mmGest = null;
    else if (g && g.kind === 'pinch') mmGest = { kind: 'pan' };
    if (!mm || e.type !== 'pointerup' || !g || g.kind !== 'tap' || g.id !== e.pointerId) return;
    // 點一下：選節點；點已選的節點或點兩下：開始打字；點空白：取消選取
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const el = hit && hit.closest && hit.closest('#mmStage [data-id]');
    const id = el ? el.dataset.id : null;
    const now = performance.now();
    const again = id && (mm.sel === id || (mmTapAt && mmTapAt.id === id && now - mmTapAt.t < 400));
    mmTapAt = id ? { id, t: now } : null;
    if (!id) {
      mmText.blur();
      mmSelect(null);
      return;
    }
    mmSelect(id, again);
  }
  mmStage.addEventListener('pointerup', mmPointerEnd);
  mmStage.addEventListener('pointercancel', mmPointerEnd);

  mmBoard.addEventListener('wheel', (e) => {
    if (!mm || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    mmZoom(Math.exp(-e.deltaY * 0.0025), e.clientX, e.clientY);
  }, { passive: false });

  // ---------- 輸入列 ----------
  mmText.addEventListener('input', () => {
    const f = mm && mm.sel && mmFind(mm.sel);
    if (!f) return;
    if (mm.typing === null) mm.typing = mmSnap();
    f.n.t = mmText.value.slice(0, 200);
    mmSync();
    mmRender();
  });

  mmText.addEventListener('keydown', (e) => {
    if (!mm || e.isComposing || e.keyCode === 229) return;   // 注音、拼音選字中
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) mmRedo();
      else mmUndo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      mmRedo();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      mmAddSibling();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      if (e.shiftKey) mmOutdent();
      else mmAddChild();
    } else if (e.key === 'Escape') {
      mmText.blur();
    } else if (e.key === 'Backspace' && !mmText.value) {
      // 空白的主題按刪除鍵：整個拿掉，回到前一個
      const f = mmFind(mm.sel);
      if (f && f.parent && !f.n.k.length) {
        e.preventDefault();
        const prev = f.parent.k[f.i - 1] || f.parent;
        mmCommit(() => f.parent.k.splice(f.i, 1));
        mmSelect(prev.id, true);
      }
    }
  });
  mmText.addEventListener('blur', () => {
    if (!mm) return;
    mmEndTyping();
    mmRender();
  });

  // 編輯器沒有焦點在輸入列時的快捷鍵（全域 keydown 呼叫）
  function mindKey(e) {
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) mmRedo(); else mmUndo(); return; }
    if (mod && k === 'y') { e.preventDefault(); mmRedo(); return; }
    if (mod || e.altKey) return;
    if (k === 'escape') { closeMind(); return; }
    if (!mm.sel) return;
    if (k === 'tab') { e.preventDefault(); if (e.shiftKey) mmOutdent(); else mmAddChild(); return; }
    if (k === 'enter') { e.preventDefault(); mmSelect(mm.sel, true); return; }
    if (k === 'delete' || k === 'backspace') { e.preventDefault(); mmDelete(); return; }
    if (k === ' ' || k === 'f2') { e.preventDefault(); mmSelect(mm.sel, true); }
  }

  // ---------- 工具列 ----------
  $('#mmDone').addEventListener('click', closeMind);
  $('#mmAddChild').addEventListener('click', mmAddChild);
  $('#mmAddSib').addEventListener('click', mmAddSibling);
  $('#mmDel').addEventListener('click', mmDelete);
  $('#mmUp').addEventListener('click', () => mmMove(-1));
  $('#mmDown').addEventListener('click', () => mmMove(1));
  $('#mmOut').addEventListener('click', mmOutdent);
  $('#mmIn').addEventListener('click', mmIndent);
  $('#mmColor').addEventListener('click', mmColorDialog);
  $('#mmIcon').addEventListener('click', mmIconDialog);
  $('#mmUndo').addEventListener('click', mmUndo);
  $('#mmRedo').addEventListener('click', mmRedo);
  $('#mmZoomOut').addEventListener('click', () => mmZoom(1 / 1.25));
  $('#mmZoomIn').addEventListener('click', () => mmZoom(1.25));
  $('#mmOutlineBtn').addEventListener('click', mmOutlineDialog);
  $('#mmCopy').addEventListener('click', mmCopyText);
  $('#mmPng').addEventListener('click', guarded(mmExportPNG));
  $('#mmDeleteMap').addEventListener('click', deleteMindItem);
  // 按工具列按鈕時，輸入列不要失去焦點（iPad 的鍵盤才不會一直收起來又跳出來）
  for (const b of mmEl.querySelectorAll('[data-keep-focus]')) b.addEventListener('pointerdown', (e) => e.preventDefault());

  // =====================================================================
  //  筆記：資料、復原、保存
  // =====================================================================
  const nb = { title: '', strokes: [], items: [] };
  let nbHistory = [];
  let nbFuture = [];
  let nbSaveTimer = 0;

  function normalizeStrokes(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const s of list) {
      if (!s || !Array.isArray(s.p)) continue;
      const p = s.p.slice(0, s.p.length - (s.p.length % 3)).map(Number);
      if (!p.length || p.some((v) => !Number.isFinite(v))) continue;
      out.push({
        t: s.t === 'hl' || s.t === 'mono' ? s.t : 'pen',
        c: /^#[0-9a-f]{6}$/i.test(s.c) ? s.c : INK,
        w: num(s.w, 0.5, 60, 3),
        pr: s.pr === 2 ? 2 : s.pr ? 1 : 0,
        p,
      });
    }
    return out;
  }

  function normalizeNotebook(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('不是 TimingPad 的檔案');
    if (Array.isArray(raw.signals)) {
      // v0.1 的單張時序圖檔
      return {
        title: String(raw.title ?? ''),
        strokes: normalizeStrokes(raw.sketch && raw.sketch.strokes),
        items: [{ id: uid(), type: 'timing', x: 40, y: 40, doc: normalizeDoc(raw) }],
      };
    }
    if (!Array.isArray(raw.items) && !Array.isArray(raw.strokes)) throw new Error('不是 TimingPad 的檔案');
    const items = [];
    const seen = new Set();
    const P = (v) => num(v, -1e6, 1e6, 0);
    for (const it of raw.items || []) {
      if (!it || !['timing', 'mindmap', 'image', 'shape', 'arrow'].includes(it.type)) continue;
      try {
        let id = typeof it.id === 'string' && it.id ? it.id : uid();
        while (seen.has(id)) id = uid();
        seen.add(id);
        if (it.type === 'timing') {
          items.push({ id, type: 'timing', x: P(it.x), y: P(it.y), doc: normalizeDoc(it.doc) });
        } else if (it.type === 'mindmap') {
          items.push({ id, type: 'mindmap', x: P(it.x), y: P(it.y), doc: normalizeMind(it.doc) });
        } else if (it.type === 'image') {
          // 只收內嵌的圖片（data URL），外部網址會讓匯出整頁圖片失敗
          if (typeof it.src !== 'string' || !IMG_SRC.test(it.src)) continue;
          items.push({
            id, type: 'image', x: P(it.x), y: P(it.y),
            w: num(it.w, 4, 2e4, 200), h: num(it.h, 4, 2e4, 150), src: it.src,
          });
        } else if (it.type === 'shape') {
          const S = SHAPES[it.k];
          if (!S) continue;
          if (it.k === 'text' && !String(it.t ?? '').trim()) continue;   // 空的文字方塊沒有意義
          items.push({
            id, type: 'shape', k: it.k, x: P(it.x), y: P(it.y),
            w: num(it.w, 8, 5000, S.w), h: num(it.h, 8, 5000, S.h),
            c: HEX.test(it.c) ? it.c : it.k === 'sticky' ? STICKY_COLORS[0] : INK, t: String(it.t ?? ''),
            n: int(it.n, 2, 4, 2), dbl: it.dbl ? 1 : 0, qn: it.qn ? 1 : 0, rst: it.rst ? 1 : 0,
          });
        } else {
          items.push({
            id, type: 'arrow', a1: normAtt(it.a1), a2: normAtt(it.a2),
            x1: P(it.x1), y1: P(it.y1), x2: P(it.x2), y2: P(it.y2),
            c: HEX.test(it.c) ? it.c : INK, t: String(it.t ?? ''),
            hd: ['end', 'both', 'none', 'start'].includes(it.hd) ? it.hd : 'end',
            rt: it.rt === 'elbow' ? 'elbow' : 'line',
            b: num(it.b, -1e4, 1e4, 0), la: num(it.la, -10, 10, -Math.PI / 2), dash: it.dash ? 1 : 0,
          });
        }
      } catch { /* 略過壞掉的項目 */ }
    }
    // 箭頭黏著的方塊不存在時，改成不黏（停在原本記錄的位置）
    const shapeIds = new Set(items.filter((x) => x.type === 'shape').map((x) => x.id));
    for (const a of items) {
      if (a.type !== 'arrow') continue;
      if (a.a1 && !shapeIds.has(a.a1.id)) a.a1 = null;
      if (a.a2 && !shapeIds.has(a.a2.id)) a.a2 = null;
    }
    return { title: String(raw.title ?? ''), strokes: normalizeStrokes(raw.strokes), items };
  }

  function normAtt(a) {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string') return null;
    if (a.f) return { id: a.id, f: 1 };
    if (!Number.isFinite(a.u) || !Number.isFinite(a.v)) return null;
    const o = { id: a.id, u: clamp(a.u, 0, 1), v: clamp(a.v, 0, 1) };
    if (typeof a.p === 'string') o.p = a.p;
    return o;
  }

  const nbData = () => ({ app: 'TimingPad', version: 2, title: nb.title, strokes: nb.strokes, items: nb.items });

  // ---------- 存檔：IndexedDB（容量大、存檔不卡畫面）；開不了才退回 localStorage ----------
  // 筆畫座標壓成整數存（x、y 乘 10，壓力乘 100），每一筆只壓一次
  const IDB_NAME = 'timingpad';
  const IDB_STORE = 'kv';
  // 多本白板：'boards' 是清單，每本的內容存在 'board:<id>'，縮圖存在 'thumb:<id>'
  const IDB_KEY = 'notebook';     // v0.14 以前只有一本筆記，存在這裡；第一次開新版時搬成第一本白板
  const IDX_KEY = 'boards';
  const boardKey = (id) => `board:${id}`;
  const thumbKey = (id) => `thumb:${id}`;
  let idb = null;
  let useIdb = false;     // 這次開啟用 IndexedDB 存
  let nbReady = false;    // 白板讀進來之前不接受修改，也不存檔，避免空白筆記蓋掉存檔
  let saving = false;
  let saveAgain = false;
  let savePromise = null;
  let nbDirty = false;    // 有沒有還沒存的修改
  let thumbDirty = false; // 縮圖是不是舊的
  let unsavedSince = 0;
  let boards = [];        // 白板清單：[{ id, title, created, updated, th（縮圖時間）, words（搜尋用）, view }]
  let boardId = null;     // 目前打開的白板；在首頁時是 null
  const packed = new WeakMap();

  function packStroke(s) {
    let q = packed.get(s);
    if (q) return q;
    const p = s.p;
    q = new Int32Array(p.length);
    for (let i = 0; i < p.length; i += 3) {
      q[i] = Math.round(p[i] * 10);
      q[i + 1] = Math.round(p[i + 1] * 10);
      q[i + 2] = Math.round(p[i + 2] * 100);
    }
    packed.set(s, q);
    return q;
  }

  // 所有筆畫的座標接成一個整數陣列（存進 IndexedDB 只要一次記憶體拷貝），
  // 每一筆記 [點數×3, 樣式編號]，樣式（筆種、顏色、粗細、壓力）另外列一張表
  function packStrokes(list) {
    const styles = [];
    const styleIdx = new Map();
    const meta = new Int32Array(list.length * 2);
    const qs = new Array(list.length);
    let total = 0;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const q = packStroke(s);
      qs[i] = q;
      total += q.length;
      const key = `${s.t}|${s.c}|${s.w}|${s.pr}`;
      let si = styleIdx.get(key);
      if (si === undefined) {
        si = styles.length;
        styles.push({ t: s.t, c: s.c, w: s.w, pr: s.pr });
        styleIdx.set(key, si);
      }
      meta[i * 2] = q.length;
      meta[i * 2 + 1] = si;
    }
    const pts = new Int32Array(total);
    let off = 0;
    for (const q of qs) {
      pts.set(q, off);
      off += q.length;
    }
    return { pts, meta, styles };
  }

  function unpackStrokes(rec) {
    const { pts, meta, styles } = rec;
    if (!(pts instanceof Int32Array) || !(meta instanceof Int32Array) || !Array.isArray(styles)) return [];
    const out = [];
    let off = 0;
    for (let i = 0; i < meta.length; i += 2) {
      const len = meta[i];
      const st = styles[meta[i + 1]] || {};
      const p = new Array(len);
      for (let j = 0; j < len; j += 3) {
        p[j] = pts[off + j] / 10;
        p[j + 1] = pts[off + j + 1] / 10;
        p[j + 2] = pts[off + j + 2] / 100;
      }
      off += len;
      out.push({ t: st.t, c: st.c, w: st.w, pr: st.pr, p });
    }
    return out;
  }

  function idbOpen() {
    return new Promise((resolve) => {
      let req;
      try {
        req = indexedDB.open(IDB_NAME, 1);
      } catch {
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => { if (idb === db) idb = null; };   // 系統關掉連線時，下次存檔重開
        // 資料庫要升級或被刪除時讓出連線，不要卡住對方
        db.onversionchange = () => {
          db.close();
          if (idb === db) idb = null;
        };
        resolve(db);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }

  function idbGet(key) {
    return new Promise((resolve, reject) => {
      const req = idb.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // 一個交易裡寫入 puts（[key, value]）、刪掉 dels；交易完成才 resolve，不會只寫一半
  async function idbTx(puts, dels = []) {
    if (!idb) idb = await idbOpen();
    if (!idb) throw new Error('IndexedDB 開不了');
    await new Promise((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const st = tx.objectStore(IDB_STORE);
      for (const [k, v] of puts) st.put(v, k);
      for (const k of dels) st.delete(k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function setStorageFull(v) {
    if (storageFull === v) return;
    storageFull = v;
    updateHint();
  }

  // 存檔內容：陣列都是換新不改舊，所以這個快照之後不會再變
  const nbRecord = () => ({ app: 'TimingPad', version: 3, title: nb.title, items: nb.items, ink: packStrokes(nb.strokes) });

  // 寫入目前這本白板，連同白板清單（標題、修改時間、搜尋用的文字、視角）
  function writeIdb() {
    const e = curEntry();
    if (!e) return Promise.resolve();
    e.title = nb.title;
    e.updated = Date.now();
    e.words = boardWords();
    e.view = { ...ui.view };
    const puts = [[boardKey(e.id), nbRecord()], [IDX_KEY, boards]];
    // 連線被系統關掉時重開再試一次
    return idbTx(puts).catch(() => {
      idb = null;
      return idbTx(puts);
    });
  }

  function saveLocal() {
    try {
      localStorage.setItem(NB_KEY, JSON.stringify(nbData()));
      setStorageFull(false);
      return true;
    } catch {
      setStorageFull(true);
      return false;
    }
  }

  // 回傳存檔的 Promise（沒有要存的就是已完成的 Promise）
  function nbSaveNow() {
    clearTimeout(nbSaveTimer);
    if (!nbReady || !nbDirty) return savePromise || Promise.resolve();
    unsavedSince = 0;
    if (!useIdb) {
      nbDirty = !saveLocal();
      return Promise.resolve();
    }
    if (saving) {
      saveAgain = true;
      return savePromise;
    }
    saving = true;
    nbDirty = false;
    savePromise = writeIdb()
      .then(() => setStorageFull(false), () => {
        nbDirty = true;
        setStorageFull(true);
      })
      .finally(() => {
        saving = false;
        savePromise = null;
        if (saveAgain) {
          saveAgain = false;
          nbSaveNow();
        }
      });
    return savePromise;
  }

  // 停筆 0.8 秒才存；Pencil 按著的時候不存，免得寫字中途卡一下。
  // 一直沒停筆：超過 15 秒就改成等 0.35 秒的空檔（字和字之間），超過 60 秒就不等了
  function nbSaveSoon() {
    nbDirty = true;
    thumbDirty = true;
    clearTimeout(nbSaveTimer);
    if (!unsavedSince) unsavedSince = performance.now();
    const waited = performance.now() - unsavedSince;
    nbSaveTimer = setTimeout(nbSaveIdle, waited > 60000 ? 0 : waited > 15000 ? 350 : 800);
  }

  function nbSaveIdle() {
    if (act && act.kind === 'draw') {
      nbSaveTimer = setTimeout(nbSaveIdle, 300);
      return;
    }
    nbSaveNow();
  }

  // 舊的存法：localStorage。回傳讀到的是哪一種：'nb' 筆記、'old' 更舊的版本、'new' 第一次開
  function loadLocal() {
    try {
      const raw = localStorage.getItem(NB_KEY);
      if (raw) {
        Object.assign(nb, normalizeNotebook(JSON.parse(raw)));
        return 'nb';
      }
    } catch { /* 讀不到就重建 */ }
    // 第一次開，或從舊版（單張時序圖＋側邊手繪）升級
    let items = [];
    let strokes = [];
    try {
      const old = localStorage.getItem(OLD_DOC_KEY);
      if (old) items = [{ id: uid(), type: 'timing', x: 40, y: 40, doc: normalizeDoc(JSON.parse(old)) }];
    } catch { /* 略過 */ }
    try {
      strokes = normalizeStrokes(JSON.parse(localStorage.getItem(OLD_SKETCH_KEY) || '[]'));
    } catch { /* 略過 */ }
    const fresh = !items.length && !strokes.length;
    if (fresh) items = [{ id: uid(), type: 'timing', x: 40, y: 40, doc: sampleDoc() }];
    nb.items = items;
    nb.strokes = strokes;
    return fresh ? 'new' : 'old';
  }

  // 讀白板清單。回傳剛搬好的第一本白板的 id（第一次開多本白板的版本時），其他情況回傳 null
  async function loadNotebook() {
    if (typeof indexedDB !== 'undefined') idb = await idbOpen();
    if (idb) {
      let idx;
      let rec;
      try {
        idx = await idbGet(IDX_KEY);
        if (!Array.isArray(idx)) rec = await idbGet(IDB_KEY);
        useIdb = true;
      } catch {
        // 讀不出來就這次不用 IndexedDB，免得蓋掉裡面的筆記
        useIdb = false;
      }
      if (useIdb && Array.isArray(idx)) {
        boards = normalizeBoards(idx);
        return null;
      }
      if (useIdb) {
        // 原本的一本筆記（IndexedDB 或更舊的 localStorage）搬成第一本白板；
        // 白板、清單與刪掉舊資料在同一個交易裡，不會只搬一半
        if (rec) Object.assign(nb, normalizeNotebook({ title: rec.title, items: rec.items, strokes: rec.ink ? unpackStrokes(rec.ink) : [] }));
        else loadLocal();
        const now = Date.now();
        const id = uid();
        boards = [{ id, title: nb.title, created: now, updated: now, th: 0, words: '', view: { ...ui.view } }];
        boardId = id;
        boards[0].words = boardWords();
        try {
          await idbTx([[boardKey(id), nbRecord()], [IDX_KEY, boards]], rec ? [IDB_KEY] : []);
          if (!rec) {
            localStorage.removeItem(NB_KEY);
            localStorage.removeItem(OLD_DOC_KEY);
            localStorage.removeItem(OLD_SKETCH_KEY);
          }
          boardId = null;
          return id;
        } catch {
          // 搬不進去：內容先留在畫面上，下次存檔再寫；舊資料沒刪，下次開啟會再搬一次
          nbReady = true;
          nbDirty = true;
          thumbDirty = true;
          ui.boardId = id;
          ui.screen = 'board';
          return null;
        }
      }
    }
    const from = loadLocal();
    nbReady = true;
    if (from !== 'nb' && saveLocal()) {
      localStorage.removeItem(OLD_DOC_KEY);
      localStorage.removeItem(OLD_SKETCH_KEY);
    }
    return null;
  }

  // =====================================================================
  //  所有白板（首頁，版面仿無邊記）
  // =====================================================================
  const curEntry = () => boards.find((b) => b.id === boardId) || null;
  const boardName = (b) => b.title || '未命名筆記';
  const emptyRecord = (title) => ({ app: 'TimingPad', version: 3, title, items: [], ink: packStrokes([]) });
  const thumbCache = new Map();   // id → 縮圖（data URL）；null 表示沒有縮圖
  let galleryOpen = false;
  let gSelecting = false;
  const gPicked = new Set();
  let opening = false;            // 正在打開白板，擋掉連點

  function normalizeBoards(list) {
    const seen = new Set();
    const out = [];
    for (const b of list) {
      if (!b || typeof b.id !== 'string' || !b.id || seen.has(b.id)) continue;
      seen.add(b.id);
      const v = b.view;
      out.push({
        id: b.id,
        title: String(b.title ?? ''),
        created: Number.isFinite(b.created) ? b.created : 0,
        updated: Number.isFinite(b.updated) ? b.updated : 0,
        th: Number.isFinite(b.th) ? b.th : 0,
        words: typeof b.words === 'string' ? b.words : '',
        view: v && [v.x, v.y, v.k].every(Number.isFinite) ? { x: v.x, y: v.y, k: clamp(v.k, SK_MIN_K, SK_MAX_K) } : null,
      });
    }
    return out;
  }

  // 搜尋用的文字：方塊與箭頭上的字、時序圖的標題、訊號名稱與 BUS 的值
  function boardWords() {
    const out = [];
    for (const it of nb.items) {
      if (it.t) out.push(it.t);
      if (it.type === 'timing') {
        out.push(it.doc.title);
        for (const s of it.doc.signals) {
          out.push(s.name);
          if (s.segs) for (const g of s.segs) if (g.v) out.push(g.v);
        }
      }
      if (it.type === 'mindmap') {
        const walk = (n) => {
          if (n.t) out.push(n.t);
          n.k.forEach(walk);
        };
        walk(it.doc.root);
      }
    }
    return out.join(' ').replace(/\s+/g, ' ').slice(0, 4000);
  }

  function saveIndex() {
    return idbTx([[IDX_KEY, boards]]).catch(() => alert('白板清單沒存進去，請再試一次。'));
  }

  // 等所有存檔做完；存不進去回傳 false
  async function flushBoard() {
    for (let i = 0; i < 4 && (saving || nbDirty); i++) await (saving ? savePromise : nbSaveNow());
    return !saving && !nbDirty;
  }

  // ---------- 縮圖 ----------
  const THUMB_W = 600;
  const THUMB_H = 360;

  async function makeThumb() {
    const c = document.createElement('canvas');
    c.width = THUMB_W;
    c.height = THUMB_H;
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, THUMB_W, THUMB_H);
    const b = contentBounds();
    if (b) {
      await Promise.all(nb.items.map((it) => (isVis(it) ? itemVisual(it).promise
        : it.type === 'image' ? imageEntry(it.src).promise : null)));
      const pad = 22;
      const bw = Math.max(1, b.x1 - b.x0);
      const bh = Math.max(1, b.y1 - b.y0);
      const s = Math.min((THUMB_W - pad * 2) / bw, (THUMB_H - pad * 2) / bh, 1.5);
      g.setTransform(s, 0, 0, s, (THUMB_W - bw * s) / 2 - b.x0 * s, (THUMB_H - bh * s) / 2 - b.y0 * s);
      for (const it of nb.items) {
        if (isVis(it)) paintItem(g, it, it.x, it.y, s, false);
        else if (it.type === 'image') paintImage(g, it);
      }
      paintDiagram(g, getter(), () => true, null);
      for (const st of nb.strokes) paintStroke(g, st);
    }
    return c.toDataURL('image/png');
  }

  let thumbBusy = null;
  function saveThumb() {
    if (!useIdb || !boardId || !thumbDirty) return thumbBusy || Promise.resolve();
    if (thumbBusy) return thumbBusy;
    const id = boardId;
    thumbDirty = false;
    thumbBusy = (async () => {
      try {
        const url = await makeThumb();
        thumbCache.set(id, url);
        const e = boards.find((x) => x.id === id);
        if (e) e.th = Date.now();
        await idbTx([[thumbKey(id), url], [IDX_KEY, boards]]);
      } catch {
        thumbDirty = true;
      } finally {
        thumbBusy = null;
      }
    })();
    return thumbBusy;
  }

  // ---------- 打開、離開白板 ----------
  // keepView：沿用現在的 ui.view（重新開 App 時回到上次看的位置）
  async function openBoard(id, keepView) {
    const e = boards.find((b) => b.id === id);
    if (!e || opening) return false;
    opening = true;
    try {
      if (boardId && !(await leaveBoard())) return false;
      let data = { strokes: [], items: [] };
      try {
        const rec = await idbGet(boardKey(id));
        if (rec) data = normalizeNotebook({ title: e.title, items: rec.items || [], strokes: rec.ink ? unpackStrokes(rec.ink) : [] });
      } catch (err) {
        alert(`打不開這本白板：${err && err.message ? err.message : err}`);
        return false;
      }
      nb.title = e.title;
      nb.strokes = data.strokes;
      nb.items = data.items;
      boardId = id;
      nbHistory = [];
      nbFuture = [];
      lasso = null;
      selId = null;
      hover = null;
      closePop();
      nbDirty = false;
      thumbDirty = !e.th || e.th < e.updated;
      if (!e.words) e.words = boardWords();
      nbReady = true;
      ui.boardId = id;
      ui.screen = 'board';
      hideGallery();
      baseDirty = true;
      baseDirtyRect = null;
      if (!keepView) {
        if (e.view) ui.view = { ...e.view };
        else ui.view = { x: 0, y: 0, k: 1 };
        if (!e.view && (nb.items.length || nb.strokes.length)) fitView();
      }
      viewChanged();
      renderRail();
      updateHint();
      saveUI();
      return true;
    } finally {
      opening = false;
    }
  }

  async function leaveBoard() {
    if (!boardId) return true;
    if (dlg.open) closeDialog();
    if (isEditing()) closeEditor();
    if (mmOpen()) closeMind();
    clearLasso();
    selId = null;
    closePop();
    if (!(await flushBoard())) {
      alert('這本白板還沒存進去，先留在這裡。可以從分享圖示的「儲存筆記檔」備份後再試一次。');
      return false;
    }
    const e = curEntry();
    if (e) e.view = { ...ui.view };
    if (thumbDirty || thumbBusy) await saveThumb();
    try {
      await idbTx([[IDX_KEY, boards]]);
    } catch { /* 下次存檔會再寫一次 */ }
    nbReady = false;
    boardId = null;
    return true;
  }

  async function showGallery() {
    if (!useIdb) {
      alert('這個瀏覽器沒辦法存多本白板（IndexedDB 打不開），目前只能用這一本。');
      document.body.classList.remove('gallery');
      return;
    }
    if (!(await leaveBoard())) return;
    galleryOpen = true;
    ui.screen = 'gallery';
    saveUI();
    document.body.classList.add('gallery');
    document.title = '所有白板 – TimingPad';
    renderGallery();
  }

  function hideGallery() {
    galleryOpen = false;
    gSelecting = false;
    gPicked.clear();
    document.body.classList.remove('gallery', 'g-selecting');
  }

  // ---------- 新增、改名、複製、刪除 ----------
  function nextUntitled() {
    let n = 0;
    for (const b of boards) {
      const m = /^未命名\s*(\d+)$/.exec(b.title);
      if (m) n = Math.max(n, Number(m[1]));
    }
    return `未命名 ${n + 1}`;
  }

  function freshId() {
    let id = uid();
    while (boards.some((b) => b.id === id)) id = uid();
    return id;
  }

  // data：從筆記檔開成新白板時的內容 { title, strokes, items }
  async function newBoard(data) {
    if (!useIdb) {
      clearNotebook();
      return;
    }
    if (boardId && !(await leaveBoard())) return;
    const now = Date.now();
    const id = freshId();
    const title = data && data.title ? data.title : nextUntitled();
    const rec = data ? { app: 'TimingPad', version: 3, title, items: data.items, ink: packStrokes(data.strokes) } : emptyRecord(title);
    const next = boards.concat([{ id, title, created: now, updated: now, th: 0, words: '', view: null }]);
    try {
      await idbTx([[boardKey(id), rec], [IDX_KEY, next]]);
    } catch (err) {
      alert(`開不了新的白板：${err && err.message ? err.message : err}`);
      if (!boardId) showGallery();
      return;
    }
    boards = next;
    usedSinceLoad = true;
    await openBoard(id);
  }

  function renameBoard(id) {
    const e = boards.find((b) => b.id === id);
    if (!e) return;
    openDialog({
      title: '重新命名',
      html: `<div class="field"><label for="gRename">名稱</label>
          <input id="gRename" type="text" value="${esc(e.title)}" placeholder="未命名筆記" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></div>`,
      focus: '#gRename',
      actions: [
        { label: '取消' },
        {
          label: '完成',
          primary: true,
          cls: 'primary',
          run: (root) => {
            const t = root.querySelector('#gRename').value.trim();
            if (t === e.title) return;
            e.title = t;
            usedSinceLoad = true;
            saveIndex();
            renderGallery();
          },
        },
      ],
    });
  }

  async function duplicateBoards(ids) {
    const now = Date.now();
    try {
      for (const id of ids) {
        const e = boards.find((b) => b.id === id);
        if (!e) continue;
        const rec = await idbGet(boardKey(id));
        const thumb = e.th ? await idbGet(thumbKey(id)) : null;
        const ne = {
          ...e,
          id: freshId(),
          title: `${boardName(e)} 副本`,
          created: now,
          updated: now,
          th: typeof thumb === 'string' ? now : 0,
          view: e.view ? { ...e.view } : null,
        };
        const next = boards.concat([ne]);
        const puts = [[boardKey(ne.id), rec ? { ...rec, title: ne.title } : emptyRecord(ne.title)], [IDX_KEY, next]];
        if (typeof thumb === 'string') puts.push([thumbKey(ne.id), thumb]);
        await idbTx(puts);
        boards = next;
        if (typeof thumb === 'string') thumbCache.set(ne.id, thumb);
      }
    } catch (err) {
      alert(`複製失敗：${err && err.message ? err.message : err}`);
    }
    usedSinceLoad = true;
    gSelecting = false;
    gPicked.clear();
    renderGallery();
  }

  // 刪除先從清單拿掉，8 秒內可以按「復原」；時間到（或 App 關掉）才真的刪掉內容
  let pendingDel = null;   // { gone: [entry], timer }

  function deleteBoards(ids) {
    commitDeletes();
    const gone = boards.filter((b) => ids.includes(b.id));
    if (!gone.length) return;
    boards = boards.filter((b) => !ids.includes(b.id));
    usedSinceLoad = true;
    gSelecting = false;
    gPicked.clear();
    saveIndex();
    renderGallery();
    pendingDel = { gone, timer: setTimeout(commitDeletes, 8000) };
    $('#gToastMsg').textContent = gone.length === 1 ? `已刪除「${boardName(gone[0])}」` : `已刪除 ${gone.length} 本白板`;
    $('#gToast').hidden = false;
  }

  function undoDelete() {
    if (!pendingDel) return;
    clearTimeout(pendingDel.timer);
    boards = boards.concat(pendingDel.gone);
    pendingDel = null;
    $('#gToast').hidden = true;
    saveIndex();
    renderGallery();
  }

  function commitDeletes() {
    if (!pendingDel) return;
    clearTimeout(pendingDel.timer);
    const ids = pendingDel.gone.map((b) => b.id);
    pendingDel = null;
    $('#gToast').hidden = true;
    for (const id of ids) thumbCache.delete(id);
    idbTx([], ids.flatMap((id) => [boardKey(id), thumbKey(id)])).catch(() => {});
  }

  // ---------- 畫面 ----------
  // 日期照 iPad 的寫法：今天 晚上9:38、昨天 下午5:43、2026/8/10 上午11:22
  function fmtWhen(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const h = d.getHours();
    const part = h < 6 ? '凌晨' : h < 12 ? '上午' : h < 13 ? '中午' : h < 18 ? '下午' : '晚上';
    const time = `${part}${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')}`;
    const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (ts >= day0) return `今天 ${time}`;
    if (ts >= day0 - 864e5) return `昨天 ${time}`;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${time}`;
  }

  const gList = $('#gList');
  const G_ICON = {
    grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/>' +
      '<rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>',
    list: '<path d="M9 6.5h11.5M9 12h11.5M9 17.5h11.5"/><circle cx="4.6" cy="6.5" r="1.1" class="fill"/>' +
      '<circle cx="4.6" cy="12" r="1.1" class="fill"/><circle cx="4.6" cy="17.5" r="1.1" class="fill"/>',
  };

  function galleryItems() {
    const q = $('#gSearch').value.trim().toLowerCase();
    const list = boards.filter((b) => !q || `${boardName(b)} ${b.words}`.toLowerCase().includes(q));
    return list.sort(ui.gSort === 'name'
      ? (a, b) => boardName(a).localeCompare(boardName(b), 'zh-Hant', { numeric: true })
      : (a, b) => b.updated - a.updated);
  }

  function renderGallery() {
    const list = galleryItems();
    gList.className = ui.gView === 'list' ? 'g-list' : 'g-grid';
    gList.innerHTML = list.map((b) => `<div class="g-card${gPicked.has(b.id) ? ' picked' : ''}" data-id="${esc(b.id)}" role="button" tabindex="0">` +
      '<div class="g-thumb"><img alt="" draggable="false"></div>' +
      `<div class="g-meta"><div class="g-name">${esc(boardName(b))}</div><div class="g-date">${fmtWhen(b.updated)}</div></div>` +
      '<span class="g-check" aria-hidden="true"></span></div>').join('');
    gList.querySelectorAll('.g-card').forEach((el) => loadThumbInto(el.dataset.id, el.querySelector('img')));
    const empty = $('#gEmpty');
    empty.hidden = list.length > 0;
    empty.textContent = boards.length ? '找不到符合的白板。' : '還沒有白板。按右上角的新增按鈕開一本。';
    $('#gView svg').innerHTML = G_ICON[ui.gView];
    document.body.classList.toggle('g-selecting', gSelecting);
    $('#gSelect').textContent = gSelecting ? '完成' : '選取';
    $('#gSelBar').hidden = !gSelecting;
    $('#gSelCount').textContent = gPicked.size ? `已選取 ${gPicked.size} 本` : '點白板來選取';
    $('#gSelBar').querySelectorAll('button').forEach((x) => { x.disabled = !gPicked.size; });
  }

  async function loadThumbInto(id, img) {
    if (!thumbCache.has(id)) {
      const e = boards.find((b) => b.id === id);
      let url = null;
      if (e && e.th) {
        try {
          url = await idbGet(thumbKey(id));
        } catch { /* 沒有縮圖就留白 */ }
      }
      thumbCache.set(id, typeof url === 'string' ? url : null);
    }
    const url = thumbCache.get(id);
    if (url) img.src = url;
  }

  function setGallery(key, value) {
    ui[key] = value;
    saveUI();
    renderGallery();
  }

  function openViewMenu(anchor) {
    const mark = (on, t) => `${on ? '✓' : '\u3000'}　${t}`;
    openPop(anchor, [
      { label: mark(ui.gView === 'grid', '圖像'), run: () => setGallery('gView', 'grid') },
      { label: mark(ui.gView === 'list', '列表'), run: () => setGallery('gView', 'list') },
      { label: mark(ui.gSort === 'date', '依修改日期排序'), run: () => setGallery('gSort', 'date') },
      { label: mark(ui.gSort === 'name', '依名稱排序'), run: () => setGallery('gSort', 'name') },
    ]);
  }

  function openCardMenu(card) {
    const id = card.dataset.id;
    if (!boards.some((b) => b.id === id)) return;
    openPop(card.querySelector('.g-thumb'), [
      { label: '打開', run: () => openBoard(id) },
      { label: '重新命名', run: () => renameBoard(id) },
      { label: '複製', run: () => duplicateBoards([id]) },
      { label: '刪除', cls: 'danger', run: () => deleteBoards([id]) },
    ]);
  }

  // 點卡片打開；長按（或按右鍵）叫出選單；選取模式下點一下是勾選
  let lp = null;          // 長按：{ card, x, y, fired, timer }
  let gSwallow = false;   // 選單開著時點下去只是關選單
  window.addEventListener('pointerdown', (e) => {
    gSwallow = galleryOpen && !pop.hidden && !pop.contains(e.target);
  }, true);
  gList.addEventListener('pointerdown', (e) => {
    if (lp) clearTimeout(lp.timer);
    lp = null;
    const card = e.target.closest('.g-card');
    if (!card || gSelecting || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const me = { card, x: e.clientX, y: e.clientY, fired: false, timer: 0 };
    me.timer = setTimeout(() => {
      if (lp !== me) return;
      me.fired = true;
      openCardMenu(card);
    }, 480);
    lp = me;
  });
  gList.addEventListener('pointermove', (e) => {
    if (lp && !lp.fired && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10) {
      clearTimeout(lp.timer);
      lp = null;
    }
  });
  for (const t of ['pointerup', 'pointercancel']) {
    gList.addEventListener(t, () => {
      if (lp && !lp.fired) {
        clearTimeout(lp.timer);
        if (t === 'pointercancel') lp = null;
      }
    });
  }
  gList.addEventListener('click', (e) => {
    const card = e.target.closest('.g-card');
    const fired = lp && lp.fired;
    if (lp) clearTimeout(lp.timer);
    lp = null;
    if (!card) return;
    if (gSwallow) {
      gSwallow = false;
      return;
    }
    if (fired) return;
    const id = card.dataset.id;
    if (gSelecting) {
      if (gPicked.has(id)) gPicked.delete(id);
      else gPicked.add(id);
      renderGallery();
      return;
    }
    openBoard(id);
  });
  gList.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.g-card');
    if (!card) return;
    e.preventDefault();
    if (gSelecting) return;
    // 觸控長按可能同時觸發計時器與 contextmenu：只開一次，接著的 click 也不算
    if (lp) {
      clearTimeout(lp.timer);
      if (lp.fired) return;
      lp.fired = true;
    }
    openCardMenu(card);
  });
  gList.addEventListener('keydown', (e) => {
    const card = e.target.closest('.g-card');
    if (card && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      card.click();
    }
  });
  $('#gNew').addEventListener('click', () => newBoard());
  $('#gView').addEventListener('click', (e) => openViewMenu(e.currentTarget));
  $('#gSelect').addEventListener('click', () => {
    gSelecting = !gSelecting;
    gPicked.clear();
    renderGallery();
  });
  $('#gSearch').addEventListener('input', renderGallery);
  $('#gSelBar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-gs]');
    if (!b || !gPicked.size) return;
    if (b.dataset.gs === 'dup') duplicateBoards([...gPicked]);
    else deleteBoards([...gPicked]);
  });
  $('#gUndo').addEventListener('click', undoDelete);
  // 首頁上拖進檔案不要讓瀏覽器直接打開它
  for (const t of ['dragover', 'drop']) $('#gallery').addEventListener(t, (e) => e.preventDefault());


  function pushNbHistory(entry) {
    usedSinceLoad = true;
    nbHistory.push(entry);
    if (nbHistory.length > MAX_HISTORY) nbHistory.shift();
    nbFuture = [];
  }

  // 筆畫與時序圖都視為不可變物件：改動時換成新陣列，復原紀錄只存陣列參照
  // keepBase：底圖已經是新的樣子（例如橡皮擦），不必整頁重畫
  function nbCommit(next, keepBase) {
    if (!nbReady) return;
    pushNbHistory({ strokes: nb.strokes, items: nb.items, title: nb.title });
    if (next.strokes) nb.strokes = next.strokes;
    if (next.items) nb.items = next.items;
    nbChanged(keepBase);
  }

  // 新的一筆：手寫在最上層，直接疊到現有的底圖上就跟整頁重畫的結果一樣，不必重畫整頁
  // rough：校正成標準形狀之前手畫的那一筆，多記一步復原紀錄，復原一次就回到手畫的樣子
  function commitStroke(s, rough) {
    if (!nbReady) return;
    pushNbHistory({ strokes: nb.strokes, items: nb.items, title: nb.title });
    if (rough) pushNbHistory({ strokes: nb.strokes.concat([rough]), items: nb.items, title: nb.title });
    nb.strokes = nb.strokes.concat([s]);
    if (!baseDirty && baseView) {
      const c = base.getContext('2d');
      const { x, y, k } = baseView;
      c.setTransform(dpr * k, 0, 0, dpr * k, -x * dpr * k, -y * dpr * k);
      paintStroke(c, s);
      // 主畫面只更新這一筆的範圍
      const b = strokeBounds(s);
      const f = dpr * k;
      scheduleDrawRect({
        x0: Math.floor((b.x0 - x) * f) - 2,
        y0: Math.floor((b.y0 - y) * f) - 2,
        x1: Math.ceil((b.x1 - x) * f) + 2,
        y1: Math.ceil((b.y1 - y) * f) + 2,
      });
    } else {
      baseDirty = true;
      scheduleDraw();
    }
    nbSaveSoon();
    // 每一筆都會經過這裡：只更新復原、重做按鈕，不重排整個筆盒
    $('#skUndo').disabled = false;
    $('#undoTop').disabled = false;
    $('#skRedo').disabled = true;
  }

  function nbChanged(keepBase) {
    if (!keepBase) baseDirty = true;
    scheduleDraw();
    nbSaveSoon();
    renderRail();
  }

  function nbUndo() {
    if (!nbHistory.length) return;
    lasso = null;
    nbFuture.push({ strokes: nb.strokes, items: nb.items, title: nb.title });
    Object.assign(nb, nbHistory.pop());
    nbChanged();
  }

  function nbRedo() {
    if (!nbFuture.length) return;
    lasso = null;
    nbHistory.push({ strokes: nb.strokes, items: nb.items, title: nb.title });
    Object.assign(nb, nbFuture.pop());
    nbChanged();
  }

  // =====================================================================
  //  筆記：畫布繪製
  // =====================================================================
  const base = document.createElement('canvas');
  let baseView = null;      // 底圖是用哪個視角畫的
  let lastRebuildMs = 0;    // 上一次整頁重畫花多久（含把底圖畫到畫面上）
  let lastRebuildPts = 0;   // 上一次整頁重畫畫了幾個點
  let baseDirtyRect = null; // 只有這一塊要重畫（頁面座標），例如橡皮擦擦過的地方
  // 整頁重畫慢不慢：時間只量得到一部分（算繪可能在別的執行緒），所以也看點數
  const slowBase = () => lastRebuildMs >= 12 || lastRebuildPts > 60000;

  function markDirtyRect(b) {
    if (baseDirty || !b) return;
    baseDirtyRect = baseDirtyRect
      ? { x0: Math.min(baseDirtyRect.x0, b.x0), y0: Math.min(baseDirtyRect.y0, b.y0), x1: Math.max(baseDirtyRect.x1, b.x1), y1: Math.max(baseDirtyRect.y1, b.y1) }
      : { ...b };
  }
  let settleTimer = 0;
  let baseDirty = true;
  let drawQueued = false;
  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  const boundsCache = new WeakMap();
  let itemImgs = new WeakMap();
  const V = () => ui.view;

  // 畫布在視窗裡的位置。寫字中每個取樣點都要換算，沿用下筆時量到的，不每個點重新量
  let stageRect = { left: 0, top: 0 };
  function toPage(cx, cy) {
    if (!(act && act.kind === 'draw')) stageRect = canvas.getBoundingClientRect();
    return { x: (cx - stageRect.left) / V().k + V().x, y: (cy - stageRect.top) / V().k + V().y };
  }

  function setPageTransform(c) {
    const { x, y, k } = V();
    c.setTransform(dpr * k, 0, 0, dpr * k, -x * dpr * k, -y * dpr * k);
  }

  // 壓力換算成幾倍粗。pr 1：0.15 以前寫的筆畫，0.3～1.5 倍，力道稍微一變粗細就差很多；
  // pr 2：0.16 起寫的筆畫，0.65～1.35 倍，而且壓力在寫的時候先平滑過
  const prFactor = (s, v) => (s.pr === 2 ? 0.65 + 0.7 * v : 0.3 + 1.2 * v);
  const widthAt = (s, i) => (s.pr ? s.w * prFactor(s, s.p[i * 3 + 2]) : s.w);

  function strokeBounds(s) {
    let b = boundsCache.get(s);
    if (b) return b;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < s.p.length; i += 3) {
      x0 = Math.min(x0, s.p[i]);
      y0 = Math.min(y0, s.p[i + 1]);
      x1 = Math.max(x1, s.p[i]);
      y1 = Math.max(y1, s.p[i + 1]);
    }
    const m = (s.w * (s.pr ? 1.5 : 1)) / 2 + 1;
    b = { x0: x0 - m, y0: y0 - m, x1: x1 + m, y1: y1 + m };
    boundsCache.set(s, b);
    return b;
  }

  // 筆畫的路徑只算一次，以座標陣列 p 為鍵快取：筆畫是不可變物件，座標一改就是新的陣列。
  // 正在畫的那一筆（live）座標還在增加，不快取。
  const linePaths = new WeakMap();
  const pressPaths = new WeakMap();

  function linePath(p, n) {
    const path = new Path2D();
    path.moveTo(p[0], p[1]);
    for (let i = 1; i < n - 1; i++) {
      path.quadraticCurveTo(p[i * 3], p[i * 3 + 1], (p[i * 3] + p[i * 3 + 3]) / 2, (p[i * 3 + 1] + p[i * 3 + 4]) / 2);
    }
    path.lineTo(p[(n - 1) * 3], p[(n - 1) * 3 + 1]);
    return path;
  }

  // Pencil 壓力筆：沿著平滑曲線取樣，左右各偏移半個筆寬接成一條外框，頭尾是半圓，整筆一次填滿。
  // 急轉彎處外框會折到，另外在那裡補圓（分開填，不會互相抵銷）。
  // 舊做法是每一小段各畫一次，字多了以後整頁重畫要好幾百毫秒。回傳 [外框, 轉彎的圓或 null]
  function pressurePath(s, n) {
    const p = s.p;
    const R = (i) => widthAt(s, i) / 2;
    const xs = [p[0]];
    const ys = [p[1]];
    const rs = [R(0)];
    const push = (x, y, r) => {
      const i = xs.length - 1;
      // 太近的取樣點會讓方向算不準，併掉
      if (Math.abs(x - xs[i]) + Math.abs(y - ys[i]) < 0.05) {
        rs[i] = Math.max(rs[i], r);
        return;
      }
      xs.push(x);
      ys.push(y);
      rs.push(r);
    };
    let sx = p[0];
    let sy = p[1];
    let sr = rs[0];
    for (let i = 1; i < n; i++) {
      const cx = p[i * 3];
      const cy = p[i * 3 + 1];
      const cr = R(i);
      const last = i === n - 1;
      const ex = last ? cx : (cx + p[i * 3 + 3]) / 2;
      const ey = last ? cy : (cy + p[i * 3 + 4]) / 2;
      const er = last ? cr : (cr + R(i + 1)) / 2;
      const m = Math.max(1, Math.ceil((Math.hypot(cx - sx, cy - sy) + Math.hypot(ex - cx, ey - cy)) / 2));
      for (let j = 1; j <= m; j++) {
        const t = j / m;
        const u = 1 - t;
        push(u * u * sx + 2 * u * t * cx + t * t * ex, u * u * sy + 2 * u * t * cy + t * t * ey, u * u * sr + 2 * u * t * cr + t * t * er);
      }
      sx = ex;
      sy = ey;
      sr = er;
    }
    const m = xs.length;
    if (m === 1) {
      const dot = new Path2D();
      dot.arc(xs[0], ys[0], Math.max(0.5, rs[0]), 0, Math.PI * 2);
      return [dot, null];
    }
    // 每個取樣點的法向量：用前後兩點的方向
    const nx = new Array(m);
    const ny = new Array(m);
    for (let i = 0; i < m; i++) {
      const a = Math.max(0, i - 1);
      const b = Math.min(m - 1, i + 1);
      let dx = xs[b] - xs[a];
      let dy = ys[b] - ys[a];
      let len = Math.hypot(dx, dy);
      if (len < 1e-6) {
        dx = xs[i] - xs[a];
        dy = ys[i] - ys[a];
        len = Math.hypot(dx, dy) || 1;
      }
      nx[i] = -dy / len;
      ny[i] = dx / len;
    }
    const out = new Path2D();
    out.moveTo(xs[0] + nx[0] * rs[0], ys[0] + ny[0] * rs[0]);
    for (let i = 1; i < m; i++) out.lineTo(xs[i] + nx[i] * rs[i], ys[i] + ny[i] * rs[i]);
    const e = m - 1;
    const ae = Math.atan2(ny[e], nx[e]);
    out.arc(xs[e], ys[e], rs[e], ae, ae - Math.PI, true);
    for (let i = m - 2; i >= 0; i--) out.lineTo(xs[i] - nx[i] * rs[i], ys[i] - ny[i] * rs[i]);
    const a0 = Math.atan2(ny[0], nx[0]);
    out.arc(xs[0], ys[0], rs[0], a0 + Math.PI, a0, true);
    out.closePath();
    // 急轉彎（或筆寬比取樣間距大很多的轉彎）外框會折到，補圓
    let corners = null;
    for (let i = 1; i < m - 1; i++) {
      const ax = xs[i] - xs[i - 1];
      const ay = ys[i] - ys[i - 1];
      const bx = xs[i + 1] - xs[i];
      const by = ys[i + 1] - ys[i];
      const la = Math.hypot(ax, ay);
      const lb = Math.hypot(bx, by);
      const cos = (ax * bx + ay * by) / (la * lb);
      const tanHalf = Math.sqrt(Math.max(0, (1 - cos) / (1 + cos + 1e-9)));
      if (cos < 0.9 || rs[i] * tanHalf > 0.5 * Math.min(la, lb)) {
        if (!corners) corners = new Path2D();
        corners.moveTo(xs[i] + rs[i], ys[i]);
        corners.arc(xs[i], ys[i], rs[i], 0, Math.PI * 2);
      }
    }
    return [out, corners];
  }

  function paintStroke(c, s, live) {
    const p = s.p;
    const n = p.length / 3;
    if (!n) return;
    c.save();
    c.strokeStyle = s.c;
    c.fillStyle = s.c;
    if (s.t === 'hl') c.globalAlpha = 0.3;
    if (n === 1) {
      c.beginPath();
      c.arc(p[0], p[1], Math.max(0.5, widthAt(s, 0) / 2), 0, Math.PI * 2);
      c.fill();
    } else if (!s.pr) {
      let path = live ? null : linePaths.get(p);
      if (!path) {
        path = linePath(p, n);
        if (!live) linePaths.set(p, path);
      }
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.lineWidth = s.w;
      c.stroke(path);
    } else {
      const hit = live ? null : pressPaths.get(p);
      let paths = hit && hit.w === s.w ? hit.paths : null;
      if (!paths) {
        paths = pressurePath(s, n);
        if (!live) pressPaths.set(p, { w: s.w, paths });
      }
      c.fill(paths[0]);
      if (paths[1]) c.fill(paths[1]);
    }
    c.restore();
  }

  // 兩線段的最短距離（相交時是 0）
  function segDist(ax, ay, bx, by, cx, cy, dx, dy) {
    const side = (px, py, qx, qy, rx, ry) => Math.sign((qx - px) * (ry - py) - (qy - py) * (rx - px));
    const s1 = side(ax, ay, bx, by, cx, cy);
    const s2 = side(ax, ay, bx, by, dx, dy);
    const s3 = side(cx, cy, dx, dy, ax, ay);
    const s4 = side(cx, cy, dx, dy, bx, by);
    if (s1 * s2 < 0 && s3 * s4 < 0) return 0;
    return Math.min(distToSeg(ax, ay, cx, cy, dx, dy), distToSeg(bx, by, cx, cy, dx, dy),
      distToSeg(cx, cy, ax, ay, bx, by), distToSeg(dx, dy, ax, ay, bx, by));
  }

  const halfWidth = (s, pr) => (s.pr ? s.w * prFactor(s, pr) : s.w) / 2;

  // 橡皮擦從 a 掃到 b（半徑 r）有沒有碰到這條筆畫
  function strokeTouched(s, a, b, r) {
    const bb = strokeBounds(s);
    if (bb.x1 < Math.min(a.x, b.x) - r || bb.x0 > Math.max(a.x, b.x) + r ||
      bb.y1 < Math.min(a.y, b.y) - r || bb.y0 > Math.max(a.y, b.y) + r) return false;
    const p = s.p;
    const n = p.length / 3;
    if (n === 1) return distToSeg(p[0], p[1], a.x, a.y, b.x, b.y) <= r + halfWidth(s, p[2]);
    for (let i = 1; i < n; i++) {
      const d = segDist(p[i * 3 - 3], p[i * 3 - 2], p[i * 3], p[i * 3 + 1], a.x, a.y, b.x, b.y);
      if (d <= r + Math.max(halfWidth(s, p[i * 3 - 1]), halfWidth(s, p[i * 3 + 2]))) return true;
    }
    return false;
  }

  // 像素橡皮擦：把筆畫被橡皮擦掃過的部分切掉，剩下的分成幾段。
  // 沒碰到就回傳原物件。筆畫中心線離橡皮擦不到「半徑＋半個筆寬」的部分都切掉，
  // 這樣切口的圓頭剛好落在橡皮擦的邊上，不會留下一截墨水。
  function cutStroke(s, a, b, r) {
    if (!strokeTouched(s, a, b, r)) return s;
    const p = s.p;
    const n = p.length / 3;
    if (n === 1) return [];
    const step = Math.max(0.4 / V().k, r / 4);
    const inside = (x, y, pr) => distToSeg(x, y, a.x, a.y, b.x, b.y) <= r + halfWidth(s, pr);
    const runs = [];
    let cur = [];
    const put = (x, y, pr) => {
      if (inside(x, y, pr)) {
        if (cur.length) runs.push(cur);
        cur = [];
      } else {
        cur.push(r1(x), r1(y), Math.round(pr * 100) / 100);
      }
    };
    put(p[0], p[1], p[2]);
    for (let i = 1; i < n; i++) {
      const x0 = p[i * 3 - 3];
      const y0 = p[i * 3 - 2];
      const p0 = p[i * 3 - 1];
      const x1 = p[i * 3];
      const y1 = p[i * 3 + 1];
      const p1 = p[i * 3 + 2];
      const reach = r + Math.max(halfWidth(s, p0), halfWidth(s, p1)) + step;
      if (segDist(x0, y0, x1, y1, a.x, a.y, b.x, b.y) <= reach) {
        // 靠近橡皮擦的這一段切細，才切得準
        const m = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
        for (let j = 1; j <= m; j++) {
          const t = j / m;
          put(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, p0 + (p1 - p0) * t);
        }
      } else {
        put(x1, y1, p1);
      }
    }
    if (cur.length) runs.push(cur);
    return runs.filter((q) => q.length >= 6).map((q) => ({ ...s, p: q }));
  }

  // 時序圖卡片：用 SVG 轉成圖片畫進畫布；以物件本身當快取鍵，改動時物件會換新
  function itemVisual(item) {
    let e = itemImgs.get(item);
    if (e) return e;
    const { svg, w, h } = item.type === 'mindmap' ? buildMindSVG(item.doc) : buildExport(item.doc, item.doc.slotW);
    const img = new Image();
    e = { img, w, h, ready: false };
    const entry = e;
    e.promise = new Promise((res) => {
      img.onload = () => {
        entry.ready = true;
        baseDirty = true;
        scheduleDraw();
        res(entry);
      };
      img.onerror = () => res(entry);
    });
    img.src = svgURL(svg);
    itemImgs.set(item, e);
    return e;
  }

  // 找時序圖、心智圖卡片（方塊與箭頭另外由 hitDiagram 找）
  function itemAt(px, py) {
    for (let i = nb.items.length - 1; i >= 0; i--) {
      const it = nb.items[i];
      if (!isVis(it)) continue;
      const e = itemVisual(it);
      if (px >= it.x && px <= it.x + e.w && py >= it.y && py <= it.y + e.h) return it;
    }
    return null;
  }

  function paintItem(c, item, x, y, k, shadow) {
    const e = itemVisual(item);
    c.save();
    if (shadow) {
      c.shadowColor = 'rgba(15, 23, 32, 0.12)';
      c.shadowBlur = 10 * dpr;
      c.shadowOffsetY = 2 * dpr;
    }
    c.fillStyle = '#ffffff';
    c.fillRect(x, y, e.w, e.h);
    c.restore();
    if (e.ready) c.drawImage(e.img, x, y, e.w, e.h);
    c.lineWidth = 1 / k;
    c.strokeStyle = '#d8dee4';
    c.strokeRect(x, y, e.w, e.h);
  }

  // 匯入的圖片：同一份圖片資料只解碼一次
  const srcImgs = new Map();

  function imageEntry(src) {
    let e = srcImgs.get(src);
    if (e) return e;
    const img = new Image();
    e = { img, ready: false };
    const entry = e;
    e.promise = new Promise((res) => {
      img.onload = () => {
        entry.ready = true;
        baseDirty = true;
        scheduleDraw();
        res(entry);
      };
      img.onerror = () => res(entry);
    });
    img.src = src;
    srcImgs.set(src, e);
    return e;
  }

  function paintImage(c, it) {
    const e = imageEntry(it.src);
    if (e.ready) {
      c.drawImage(e.img, it.x, it.y, it.w, it.h);
    } else {
      c.fillStyle = '#eef1f4';
      c.fillRect(it.x, it.y, it.w, it.h);
    }
  }

  // 時序圖與圖片（「卡片」）：依陣列順序疊放，都在方塊、箭頭、手寫之下
  function paintCard(c, it, k) {
    if (isVis(it)) paintItem(c, it, it.x, it.y, k, true);
    else if (it.type === 'image') paintImage(c, it);
  }

  // 任何項目的外框（頁面座標）
  function itemBox(it, get) {
    if (isVis(it)) {
      const e = itemVisual(it);
      return { x0: it.x, y0: it.y, x1: it.x + e.w, y1: it.y + e.h };
    }
    if (it.type === 'image') return { x0: it.x, y0: it.y, x1: it.x + it.w, y1: it.y + it.h };
    return diagramBounds(it, get || getter());
  }

  // 點到哪張卡片（時序圖或圖片），上層的優先
  function cardAt(px, py) {
    for (let i = nb.items.length - 1; i >= 0; i--) {
      const it = nb.items[i];
      if (!isVis(it) && it.type !== 'image') continue;
      const b = itemBox(it);
      if (px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1) return it;
    }
    return null;
  }

  // 時序圖左上角的「編輯」按鈕：不管畫筆開不開、用筆還是手指，點它都能打開編輯器
  const BADGE_W = 62;
  const BADGE_H = 28;
  const BADGE_S = 26;   // 縮小時改用的小按鈕（只有 ✎）

  let titleMeasure = null;
  // 時序圖標題在卡片上的寬度（頁面座標），和 buildExport 的標題字型一致
  function titleWidth(t) {
    if (!titleMeasure) titleMeasure = document.createElement('canvas').getContext('2d');
    titleMeasure.font = `700 16px ${FONT}`;
    return titleMeasure.measureText(t).width;
  }

  function badgeRects() {
    const v = V();
    const out = [];
    for (const it of nb.items) {
      if (!isVis(it)) continue;
      const e = itemVisual(it);
      const moving = act && act.kind === 'move' && act.item === it;
      // 用套索拖曳時，按鈕跟著時序圖走
      const lm = act && act.kind === 'lmove' && act.moved && lasso && lasso.ids.has(it.id);
      const x = moving ? act.x : it.x + (lm ? act.dx : 0);
      const y = moving ? act.y : it.y + (lm ? act.dy : 0);
      const k = v.k;
      const sx0 = (x - v.x) * k;
      const sy0 = (y - v.y) * k;
      // 心智圖：左邊的主題可能排到卡片的角落，按鈕放在卡片左上角的外面（像標籤）；縮得很小就換小按鈕
      if (it.type === 'mindmap') {
        const r = e.w * k >= BADGE_W ? { x: sx0, y: sy0 - BADGE_H - 4, w: BADGE_W, h: BADGE_H }
          : { x: sx0, y: sy0 - BADGE_S - 4, w: BADGE_S, h: BADGE_S, mini: true };
        r.id = it.id;
        if (r.x + r.w < 0 || r.x > cssW || r.y + r.h < 0 || r.y > cssH) continue;
        out.push(r);
        continue;
      }
      const titled = !!it.doc.title;
      // 放在左上角。
      // 1. 放得下完整按鈕：沒標題時放在訊號名稱欄上方（卡片頂端到刻度列底）；
      //    有標題時放在標題下面、刻度列左邊那一格，不蓋到標題。
      // 2. 放不下（縮小時）：換成只有 ✎ 的小按鈕。沒標題放同一格；有標題放在標題文字右邊。
      // 3. 再小：小按鈕放在卡片左邊外面（卡片多半上下排，放上面會蓋到上一張）。
      const cellTop = titled ? CARD_PAD + CARD_TITLE_H : 0;
      const cellH = (titled ? RULER_H : CARD_PAD + RULER_H) * k;
      const cellW = (CARD_PAD + nameW(it.doc)) * k;
      let r = null;
      if (cellH + 4 >= BADGE_H && cellW >= BADGE_W + CARD_PAD * k + 8) {
        r = { x: sx0 + CARD_PAD * k, y: sy0 + cellTop * k + cellH / 2 - BADGE_H / 2, w: BADGE_W, h: BADGE_H };
      } else if (!titled && cellH + 4 >= BADGE_S) {
        r = { x: sx0 + Math.max(4, CARD_PAD * k), y: sy0 + cellH / 2 - BADGE_S / 2, w: BADGE_S, h: BADGE_S, mini: true };
      } else if (titled && (CARD_PAD + CARD_TITLE_H) * k + 4 >= BADGE_S) {
        const tw = titleWidth(it.doc.title) * k;
        const bx = sx0 + CARD_PAD * k + tw + 8;
        if (bx + BADGE_S <= sx0 + e.w * k) {
          r = { x: bx, y: sy0 + (CARD_PAD + 12) * k - BADGE_S / 2, w: BADGE_S, h: BADGE_S, mini: true };
        }
      }
      if (!r) r = { x: sx0 - BADGE_S - 6, y: sy0, w: BADGE_S, h: BADGE_S, mini: true };
      r.id = it.id;
      if (r.x + r.w < 0 || r.x > cssW || r.y + r.h < 0 || r.y > cssH) continue;
      out.push(r);
    }
    return out;
  }

  function badgeAt(clientX, clientY) {
    const cr = canvas.getBoundingClientRect();
    const x = clientX - cr.left;
    const y = clientY - cr.top;
    const list = badgeRects();
    for (let i = list.length - 1; i >= 0; i--) {
      const r = list[i];
      if (x >= r.x - 4 && x <= r.x + r.w + 4 && y >= r.y - 4 && y <= r.y + r.h + 4) return r.id;
    }
    return null;
  }

  function drawBadges(c) {
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const r of badgeRects()) {
      c.beginPath();
      roundRectPath(c, r.x, r.y, r.w, r.h, r.h / 2);
      c.fillStyle = badgeDown && badgeDown.id === r.id ? '#0060df' : '#0a84ff';
      c.fill();
      c.fillStyle = '#ffffff';
      c.font = `600 14px ${FONT}`;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(r.mini ? '✎' : '✎ 編輯', r.x + r.w / 2, r.y + r.h / 2 + 0.5);
    }
  }

  function drawGrid(c, vw = V()) {
    if (!ui.grid) return;
    const { x, y, k } = vw;
    const step = 24 * k;
    if (step < 8) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#d5dbe1';
    const ox = (((-x * k) % step) + step) % step;
    const oy = (((-y * k) % step) + step) % step;
    for (let gx = ox; gx < cssW; gx += step) {
      for (let gy = oy; gy < cssH; gy += step) c.fillRect(gx - 0.75, gy - 0.75, 1.5, 1.5);
    }
  }

  // 重畫底圖。rect（頁面座標）有給就只重畫那一塊，用底圖原本的視角；沒給就用目前視角整頁重畫
  function rebuildBase(rect) {
    if (base.width !== canvas.width || base.height !== canvas.height) {
      base.width = canvas.width;
      base.height = canvas.height;
      rect = null;
    }
    if (rect && !baseView) rect = null;
    const vw = rect ? baseView : { ...V() };
    const { x, y, k } = vw;
    const c = base.getContext('2d');
    let cull = { x0: x, y0: y, x1: x + cssW / k, y1: y + cssH / k };
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    if (rect) {
      // 切齊裝置像素，邊緣才不會留下半透明的接縫
      const dx0 = Math.max(0, Math.floor((rect.x0 - x) * k * dpr) - 2);
      const dy0 = Math.max(0, Math.floor((rect.y0 - y) * k * dpr) - 2);
      const dx1 = Math.min(base.width, Math.ceil((rect.x1 - x) * k * dpr) + 2);
      const dy1 = Math.min(base.height, Math.ceil((rect.y1 - y) * k * dpr) + 2);
      if (dx1 <= dx0 || dy1 <= dy0) {
        c.restore();
        return;
      }
      c.beginPath();
      c.rect(dx0, dy0, dx1 - dx0, dy1 - dy0);
      c.clip();
      c.fillStyle = '#ffffff';
      c.fillRect(dx0, dy0, dx1 - dx0, dy1 - dy0);
      cull = { x0: x + dx0 / dpr / k, y0: y + dy0 / dpr / k, x1: x + dx1 / dpr / k, y1: y + dy1 / dpr / k };
    } else {
      c.fillStyle = '#ffffff';
      c.fillRect(0, 0, base.width, base.height);
    }
    drawGrid(c, vw);
    c.setTransform(dpr * k, 0, 0, dpr * k, -x * dpr * k, -y * dpr * k);
    for (const it of nb.items) {
      if (!isVis(it) && it.type !== 'image') continue;
      if (act && act.kind === 'move' && act.item === it) continue;
      if (drag && drag.hide.has(it.id)) continue;
      const b = itemBox(it);
      if (b.x1 < cull.x0 || b.x0 > cull.x1 || b.y1 < cull.y0 || b.y0 > cull.y1) continue;
      paintCard(c, it, k);
    }
    // 方塊、元件在時序圖之上，箭頭再上一層，手寫在最上面
    const get = getter();
    paintDiagram(c, get, (it) => !(drag && drag.hide.has(it.id)), cull);
    const hideS = act && act.kind === 'lmove' && act.moved && lasso ? lasso.strokes : null;
    let pts = 0;
    for (const s of nb.strokes) {
      if (hideS && hideS.has(s)) continue;
      const b = strokeBounds(s);
      if (b.x1 < cull.x0 || b.x0 > cull.x1 || b.y1 < cull.y0 || b.y0 > cull.y1) continue;
      paintStroke(c, s);
      pts += s.p.length / 3;
    }
    c.restore();
    if (!rect) {
      baseDirty = false;
      baseView = vw;
      lastRebuildPts = pts;
    }
    baseDirtyRect = null;
  }

  // =====================================================================
  //  筆記：墨水層（正在寫的那一筆）
  //   寫字中不重畫主畫面：新的線段直接疊在墨水層上，每次事件只畫新增的部分。
  //   還沒定案的尾巴（最後半段）和預測的筆尖位置，畫在跟著筆尖移動的小畫布上，每次清掉重畫。
  //   抬筆後這一筆畫進底圖，主畫面更新完才把墨水層清掉，中間不會閃。
  // =====================================================================
  const TIP = 256;          // 筆尖小畫布的邊長（CSS 像素）
  let live = null;          // { s, view, done, ex, ey, er, pred }：done 是已經定案、畫上墨水層的段數
  let inkBox = null;        // 墨水層上有墨水的範圍（裝置像素）
  let inkStale = false;     // 墨水層上留著已經抬筆的筆畫，等主畫面更新後清掉

  const inkMargin = (s) => (s.w * (s.pr ? 1.5 : 1)) / 2;

  // ox、oy：畫布左上角在舞台上的位置（CSS 像素）
  function inkTransform(c, view, ox, oy) {
    const m = dpr * view.k;
    c.setTransform(m, 0, 0, m, -(view.x * view.k + ox) * dpr, -(view.y * view.k + oy) * dpr);
  }

  function inkGrow(view, x, y, margin) {
    const f = view.k * dpr;
    const dx = (x - view.x) * f;
    const dy = (y - view.y) * f;
    const r = margin * f + 3;
    if (!inkBox) {
      inkBox = { x0: dx - r, y0: dy - r, x1: dx + r, y1: dy + r };
    } else {
      inkBox.x0 = Math.min(inkBox.x0, dx - r);
      inkBox.y0 = Math.min(inkBox.y0, dy - r);
      inkBox.x1 = Math.max(inkBox.x1, dx + r);
      inkBox.y1 = Math.max(inkBox.y1, dy + r);
    }
  }

  // 一段二次曲線（起點 a、控制點 c、終點 e，各帶半徑）加進路徑：取樣後相鄰兩點組成四邊形，
  // 每個取樣點補一個圓。圓和四邊形的繞行方向相同，重疊的地方不會互相抵銷成破洞
  function addTaper(path, ax, ay, ar, cx, cy, cr, ex, ey, er, step) {
    const m = Math.max(1, Math.ceil((Math.hypot(cx - ax, cy - ay) + Math.hypot(ex - cx, ey - cy)) / step));
    let px = ax;
    let py = ay;
    let pr = ar;
    path.moveTo(ax + ar, ay);
    path.arc(ax, ay, ar, 0, Math.PI * 2);
    for (let j = 1; j <= m; j++) {
      const t = j / m;
      const u = 1 - t;
      const x = u * u * ax + 2 * u * t * cx + t * t * ex;
      const y = u * u * ay + 2 * u * t * cy + t * t * ey;
      const r = u * u * ar + 2 * u * t * cr + t * t * er;
      const dx = x - px;
      const dy = y - py;
      const len = Math.hypot(dx, dy);
      if (len > 1e-3) {
        const nx = -dy / len;
        const ny = dx / len;
        path.moveTo(px + nx * pr, py + ny * pr);
        path.lineTo(px - nx * pr, py - ny * pr);
        path.lineTo(x - nx * r, y - ny * r);
        path.lineTo(x + nx * r, y + ny * r);
        path.closePath();
      }
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, Math.PI * 2);
      px = x;
      py = y;
      pr = r;
    }
  }

  // 把已經定案的線段畫上墨水層。第 k 段以第 k 點為控制點，終點是第 k、k+1 點的中點，
  // 所以最後一段要等下一個點來才定案；final（抬筆）時連最後一段一起畫完
  function inkAdvance(final) {
    const L = live;
    const s = L.s;
    const p = s.p;
    const n = p.length / 3;
    const v = L.view;
    const mg = inkMargin(s);
    if (final && n === 1) {
      inkTransform(ictx, v, 0, 0);
      ictx.fillStyle = s.c;
      ictx.beginPath();
      ictx.arc(p[0], p[1], Math.max(0.5, widthAt(s, 0) / 2), 0, Math.PI * 2);
      ictx.fill();
      return;
    }
    const lastSeg = final ? n - 1 : n - 2;
    if (lastSeg <= L.done) return;
    inkTransform(ictx, v, 0, 0);
    ictx.fillStyle = s.c;
    ictx.strokeStyle = s.c;
    const step = Math.max(0.5, 1.5 / v.k);
    const path = s.pr ? new Path2D() : null;
    if (!s.pr) {
      ictx.lineCap = 'round';
      ictx.lineJoin = 'round';
      ictx.lineWidth = s.w;
      ictx.beginPath();
      ictx.moveTo(L.ex, L.ey);
    }
    for (let k = L.done + 1; k <= lastSeg; k++) {
      const cx = p[k * 3];
      const cy = p[k * 3 + 1];
      const end = k === n - 1;
      const ex = end ? cx : (cx + p[k * 3 + 3]) / 2;
      const ey = end ? cy : (cy + p[k * 3 + 4]) / 2;
      if (s.pr) {
        const cr = widthAt(s, k) / 2;
        const er = end ? cr : (cr + widthAt(s, k + 1) / 2) / 2;
        addTaper(path, L.ex, L.ey, L.er, cx, cy, cr, ex, ey, er, step);
        L.er = er;
      } else {
        ictx.quadraticCurveTo(cx, cy, ex, ey);
      }
      L.ex = ex;
      L.ey = ey;
      inkGrow(v, cx, cy, mg);
    }
    if (s.pr) ictx.fill(path);
    else ictx.stroke();
    L.done = lastSeg;
  }

  // 筆尖小畫布：還沒定案的尾巴（上一段的終點到最新的點）加上預測的筆尖位置
  function tipDraw(pred) {
    const L = live;
    const s = L.s;
    const p = s.p;
    const n = p.length / 3;
    const v = L.view;
    const lx = p[(n - 1) * 3];
    const ly = p[(n - 1) * 3 + 1];
    const tx = Math.round((lx - v.x) * v.k - TIP / 2);
    const ty = Math.round((ly - v.y) * v.k - TIP / 2);
    tip.style.transform = `translate(${tx}px, ${ty}px)`;
    tctx.setTransform(1, 0, 0, 1, 0, 0);
    tctx.clearRect(0, 0, tip.width, tip.height);
    inkTransform(tctx, v, tx, ty);
    tctx.fillStyle = s.c;
    tctx.strokeStyle = s.c;
    const lr = Math.max(0.5, widthAt(s, n - 1) / 2);
    if (n === 1 && !pred.length) {
      tctx.beginPath();
      tctx.arc(lx, ly, lr, 0, Math.PI * 2);
      tctx.fill();
    } else if (s.pr) {
      const step = Math.max(0.5, 1.5 / v.k);
      const path = new Path2D();
      addTaper(path, L.ex, L.ey, L.er, lx, ly, lr, lx, ly, lr, step);
      let px = lx;
      let py = ly;
      for (const q of pred) {
        addTaper(path, px, py, lr, q.x, q.y, lr, q.x, q.y, lr, step);
        px = q.x;
        py = q.y;
      }
      tctx.fill(path);
    } else {
      tctx.lineCap = 'round';
      tctx.lineJoin = 'round';
      tctx.lineWidth = s.w;
      tctx.beginPath();
      tctx.moveTo(L.ex, L.ey);
      tctx.lineTo(lx, ly);
      for (const q of pred) tctx.lineTo(q.x, q.y);
      tctx.stroke();
    }
    tipShown = true;
  }

  let tipShown = false;
  function tipClear() {
    if (!tipShown) return;
    tctx.setTransform(1, 0, 0, 1, 0, 0);
    tctx.clearRect(0, 0, tip.width, tip.height);
    tipShown = false;
  }

  function inkClear() {
    if (!inkBox) return;
    const x0 = Math.max(0, Math.floor(inkBox.x0));
    const y0 = Math.max(0, Math.floor(inkBox.y0));
    const x1 = Math.min(ink.width, Math.ceil(inkBox.x1));
    const y1 = Math.min(ink.height, Math.ceil(inkBox.y1));
    ictx.setTransform(1, 0, 0, 1, 0, 0);
    if (x1 > x0 && y1 > y0) ictx.clearRect(x0, y0, x1 - x0, y1 - y0);
    inkBox = null;
  }

  function inkStart(s, view) {
    live = { s, view: { ...view }, done: 0, ex: s.p[0], ey: s.p[1], er: Math.max(0.5, widthAt(s, 0) / 2), pred: [] };
    inkGrow(live.view, s.p[0], s.p[1], inkMargin(s));
  }

  function inkBegin(s) {
    const op = s.t === 'hl' ? '0.3' : '1';
    // 上一筆還留在墨水層、而且透明度不同（螢光筆和筆互換）：先更新主畫面、清掉墨水層
    if (inkStale && inkLayer.style.opacity !== op) {
      drawFull = true;
      drawCanvas();
    }
    inkLayer.style.opacity = op;
    inkStart(s, V());
    tipDraw(live.pred);
  }

  // 抬筆：整筆畫完，等主畫面更新後由 inkSync 清掉
  function inkFinish() {
    if (!live) return;
    inkAdvance(true);
    tipClear();
    live = null;
    inkStale = true;
  }

  function inkAbort() {
    live = null;
    tipClear();
    inkClear();
    inkStale = false;
  }

  // 主畫面更新完之後呼叫：清掉已經畫進主畫面的墨水；視角變了也要重畫
  function inkSync() {
    const cv = V();
    const moved = live && (live.view.x !== cv.x || live.view.y !== cv.y || live.view.k !== cv.k);
    if (!inkStale && !moved) return;
    inkClear();
    inkStale = false;
    if (live) {
      // 下一筆已經開始（或寫到一半視角變了）：把它從頭畫回墨水層
      const pred = moved ? [] : live.pred;
      inkStart(live.s, cv);
      inkAdvance(false);
      live.pred = pred;
      tipDraw(pred);
    }
  }

  // 畫面多久更新一次（毫秒）。墨水就算馬上畫好，也要等下一次畫面更新才看得到；
  // iPad 開著低耗電模式時 Safari 把畫面更新限制在 30 Hz，手寫會明顯延遲。
  // 每次下筆量幾格：預測往前補多遠跟著調整，太低就提醒一次
  let frameMs = 16.7;
  let frameProbing = false;
  let slowProbes = 0;
  let slowWarned = false;

  function probeFrames(pointerType) {
    if (frameProbing || document.visibilityState !== 'visible') return;
    frameProbing = true;
    const ts = [];
    const step = (t) => {
      ts.push(t);
      if (ts.length < 8 && t - ts[0] < 400) {
        requestAnimationFrame(step);
        return;
      }
      frameProbing = false;
      if (ts.length < 3) return;
      const d = [];
      for (let i = 1; i < ts.length; i++) d.push(ts[i] - ts[i - 1]);
      d.sort((x, y) => x - y);
      const med = d[d.length >> 1];
      if (!(med > 2 && med < 200)) return;
      frameMs = frameMs * 0.5 + med * 0.5;
      slowProbes = med >= 28 ? slowProbes + 1 : 0;
      if (slowProbes >= 3 && !slowWarned && pointerType === 'pen') {
        slowWarned = true;
        flash(`畫面每秒只更新約 ${Math.round(1000 / med)} 次，手寫會明顯延遲。iPad 開著低耗電模式（電池圖示是黃色）時會這樣，到「設定 → 電池」關掉會順很多。`, 12000);
      }
    };
    requestAnimationFrame(step);
  }

  // 筆尖預測：墨水到畫面上會比筆尖晚幾十毫秒，先往前畫一小段補上，下一次事件再用真的位置取代。
  // 瀏覽器有給預測（iOS 18.2 起的 Safari、Chrome）就用它的；沒有就用最近幾個事件的速度自己推
  function predictTail(e) {
    if (!ui.predict || !act || !act.hist) return [];
    const out = [];
    const h = act.hist;
    const n = h.length;
    const b = h[n - 1];
    if (typeof e.getPredictedEvents === 'function') {
      const evs = e.getPredictedEvents();
      dgT.sysN += evs.length;
      let px = b.x;
      let py = b.y;
      let len = 0;
      for (const pe of evs) {
        len += Math.hypot(pe.clientX - px, pe.clientY - py);
        if (len > 60 || out.length >= 8) break;
        px = pe.clientX;
        py = pe.clientY;
        out.push(toPage(px, py));
      }
      if (out.length) {
        dgS.predSrc = '系統';
        dgT.predSys++;
        return out;
      }
    }
    dgT.predNone++;
    if (n < 3) return out;
    // 最近兩步（一步是一個 Pencil 事件，約 8 到 16 ms）：轉彎或正在減速（快收筆）就不預測，
    // 免得多畫出一小段又縮回去
    const c = h[n - 2];
    const d = h[n - 3];
    const lx = b.x - c.x;
    const ly = b.y - c.y;
    const mx = c.x - d.x;
    const my = c.y - d.y;
    const ll = Math.hypot(lx, ly);
    const ml = Math.hypot(mx, my);
    if (ll < 0.5 || ml < 0.5) return out;
    if ((lx * mx + ly * my) / (ll * ml) < 0.85) return out;
    const ldt = b.t - c.t;
    const mdt = c.t - d.t;
    if (ldt > 0 && mdt > 0 && ll / ldt < (ml / mdt) * 0.6) return out;
    // 速度：取大約最近 18 ms 以上的位移，比單一步穩
    let i = n - 2;
    while (i > 0 && b.t - h[i].t < 18) i--;
    const a = h[i];
    const dt = b.t - a.t;
    if (!(dt >= 6 && dt <= 90)) return out;
    const vx = (b.x - a.x) / dt;
    const vy = (b.y - a.y) / dt;
    const sp = Math.hypot(vx, vy);            // CSS 像素／毫秒
    if (sp < 0.08) return out;                // 慢的時候墨水跟得上，不用預測
    // 往前補多久：畫面更新越慢補越多（120 Hz 約 11 ms、60 Hz 約 16 ms、30 Hz 約 26 ms）
    const horizon = clamp(frameMs * 0.6 + 6, 10, 28);
    const len = Math.min(sp * horizon, 40);
    out.push(toPage(b.x + (vx / sp) * len, b.y + (vy / sp) * len));
    dgS.predSrc = '自算';
    dgT.predNone--;
    dgT.predOwn++;
    return out;
  }

  // =====================================================================
  //  效能診斷：筆盒「…」裡打開，把這台裝置上的實際數字顯示在左上角
  // =====================================================================
  let diagOn = false;
  let diagTimer = 0;
  // 目前這一筆（或上一筆）的數字
  let dgS = { t0: 0, t1: 0, moves: 0, pts: 0, delaySum: 0, delayMax: 0, delayN: 0, hSum: 0, hMax: 0, frames: 0, fMax: 0, fLong: 0, predSrc: '', type: '', cN: 0, cFrac: 0, prN: 0, prSum: 0, prMax: 0 };
  const dgT = { down: 0, up: 0, cancel: 0, palm: 0, touchPd: 0, draws: 0, dSum: 0, dMax: 0, fN: 0, fSum: 0, fMax: 0, fLast: 0, predSys: 0, predOwn: 0, predNone: 0, sysN: 0 };
  let dgLast = null;

  function diagStrokeStart(type) {
    dgS = { t0: performance.now(), t1: 0, moves: 0, pts: 0, delaySum: 0, delayMax: 0, delayN: 0, hSum: 0, hMax: 0, frames: 0, fMax: 0, fLong: 0, predSrc: '', type, cN: 0, cFrac: 0, prN: 0, prSum: 0, prMax: 0 };
  }

  function diagMove(e, t0, t1) {
    dgS.moves++;
    const d = t0 - e.timeStamp;
    if (d >= 0 && d < 5000) {
      dgS.delaySum += d;
      dgS.delayN++;
      dgS.delayMax = Math.max(dgS.delayMax, d);
    }
    dgS.hSum += t1 - t0;
    dgS.hMax = Math.max(dgS.hMax, t1 - t0);
  }

  function diagFrame(t) {
    if (!diagOn) return;
    if (dgT.fLast) {
      const d = t - dgT.fLast;
      dgT.fN++;
      dgT.fSum += d;
      dgT.fMax = Math.max(dgT.fMax, d);
      if (act && act.kind === 'draw') {
        dgS.frames++;
        dgS.fMax = Math.max(dgS.fMax, d);
        if (d > 25) dgS.fLong++;
      }
    }
    dgT.fLast = t;
    requestAnimationFrame(diagFrame);
  }

  function diagText() {
    const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
    let pts = 0;
    for (const s of nb.strokes) pts += s.p.length / 3;
    const fps = dgT.fN ? 1000 / (dgT.fSum / dgT.fN) : 0;
    const coal = typeof PointerEvent !== 'undefined' && 'getCoalescedEvents' in PointerEvent.prototype;
    const predApi = typeof PointerEvent !== 'undefined' && 'getPredictedEvents' in PointerEvent.prototype;
    const lines = [
      `TimingPad v${APP_VERSION}  診斷`,
      `螢幕 ${cssW}×${cssH} @${dpr}x  畫布 ${canvas.width}×${canvas.height}`,
      `筆畫 ${nb.strokes.length}  點 ${pts}  整頁重畫 ${f1(lastRebuildMs)} ms`,
      `存檔 ${useIdb ? 'IndexedDB' : 'localStorage'}${storageFull ? '（存不進去）' : ''}`,
      `合併事件 ${coal ? '有' : '無'}  系統預測 ${predApi ? '有' : '無'}  預測 ${ui.predict ? '開' : '關'}`,
      `畫面更新 ${Math.round(fps)} Hz，最慢一格 ${Math.round(dgT.fMax)} ms`,
      ...(fps > 0 && fps <= 40 ? ['⚠ 畫面更新偏低：低耗電模式會限制在 30 Hz'] : []),
      `開啟方式 ${navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ? '主畫面 App' : '瀏覽器分頁'}  下筆時量到每格 ${f1(frameMs)} ms`,
      `主畫面重畫 ${dgT.draws} 次，平均 ${f1(dgT.draws ? dgT.dSum / dgT.draws : 0)} 最慢 ${f1(dgT.dMax)} ms`,
    ];
    const s = dgLast;
    if (s) {
      const dur = Math.max(1, s.t1 - s.t0);
      lines.push(
        `── 上一筆（${s.type}）──`,
        `時間 ${Math.round(dur)} ms  事件 ${s.moves}（${Math.round((s.moves * 1000) / dur)}/秒）  取樣 ${s.pts}（${Math.round((s.pts * 1000) / dur)}/秒）`,
        s.delayN ? `事件延遲 平均 ${f1(s.delaySum / s.delayN)} 最大 ${f1(s.delayMax)} ms` : '事件延遲 量不到',
        `每次處理 平均 ${f1(s.moves ? s.hSum / s.moves : 0)} 最大 ${f1(s.hMax)} ms`,
        `畫面 最慢一格 ${Math.round(s.fMax)} ms，超過 25 ms 的有 ${s.fLong} 格`,
        `預測來源 ${s.predSrc || '沒用到'}`,
        `形狀校正 ${ui.shapeSnap ? '開' : '關'}  上一次：${snapLast || '還沒有'}`,
        `座標 ${s.cN ? (s.cFrac ? `有小數（${Math.round((s.cFrac * 100) / s.cN)}%）` : '全是整數') : '沒有'}  防抖 ${ui.smooth ? '開' : '關'}`,
        s.prN ? `壓力 平均 ${(s.prSum / s.prN).toFixed(2)} 最大 ${s.prMax.toFixed(2)}` : '壓力 沒有（不是 Pencil）',
      );
    }
    lines.push(
      '── 累計 ──',
      `預測 系統 ${dgT.predSys}  自算 ${dgT.predOwn}  沒預測 ${dgT.predNone}  系統給的點 ${dgT.sysN}`,
      `下筆 ${dgT.down}  抬筆 ${dgT.up}  取消 ${dgT.cancel}  手掌忽略 ${dgT.palm}  擋觸控預設 ${dgT.touchPd}`,
    );
    return lines.join('\n');
  }

  function diagRender() {
    diagEl.textContent = diagText();
    // 每秒重算一次畫面更新率
    dgT.fN = 0;
    dgT.fSum = 0;
    dgT.fMax = 0;
  }

  function setDiag(on) {
    diagOn = on;
    diagEl.hidden = !on;
    clearInterval(diagTimer);
    if (on) {
      dgT.fLast = 0;
      requestAnimationFrame(diagFrame);
      diagRender();
      diagTimer = setInterval(diagRender, 1000);
    }
  }

  function drawCanvas() {
    drawQueued = false;
    if (!cssW || !cssH) return;
    const tD = diagOn ? performance.now() : 0;
    const cv = V();
    const moved = !baseView || baseView.x !== cv.x || baseView.y !== cv.y || baseView.k !== cv.k;
    // 只有一小塊變了（剛抬筆的那一筆）：主畫面只更新那一塊
    const clip = !drawFull && !baseDirty && !moved ? drawRectPending : null;
    drawFull = false;
    drawRectPending = null;
    sctx.save();
    if (clip) {
      sctx.setTransform(1, 0, 0, 1, 0, 0);
      sctx.beginPath();
      sctx.rect(clip.x0, clip.y0, clip.x1 - clip.x0, clip.y1 - clip.y0);
      sctx.clip();
    }
    // 捲動、縮放中：整頁重畫得快就每一格重畫；重畫慢（字很多）就先把舊底圖平移縮放頂著，停下來才重畫
    let t0 = 0;
    if (baseDirty || (moved && !slowBase())) {
      t0 = performance.now();
      rebuildBase(null);
    } else {
      if (baseDirtyRect) rebuildBase(baseDirtyRect);
      if (moved) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          baseDirty = true;
          scheduleDraw();
        }, 150);
      }
    }
    sctx.setTransform(1, 0, 0, 1, 0, 0);
    const bv = baseView;
    if (bv.x === cv.x && bv.y === cv.y && bv.k === cv.k) {
      sctx.drawImage(base, 0, 0);
    } else {
      const sc = cv.k / bv.k;
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, canvas.width, canvas.height);
      sctx.setTransform(sc, 0, 0, sc, (bv.x - cv.x) * cv.k * dpr, (bv.y - cv.y) * cv.k * dpr);
      sctx.drawImage(base, 0, 0);
    }
    if (t0) lastRebuildMs = performance.now() - t0;
    setPageTransform(sctx);
    const k = V().k;
    if (act && act.kind === 'move') {
      paintItem(sctx, act.item, act.x, act.y, k, true);
      const e = itemVisual(act.item);
      sctx.lineWidth = 2 / k;
      sctx.strokeStyle = '#1f6feb';
      sctx.strokeRect(act.x, act.y, e.w, e.h);
    }
    // 拖曳中的方塊與箭頭畫在上層，底圖不用每一格重畫
    if (drag) {
      const get = getter();
      for (const o of drag.map.values()) {
        if (o.type === 'image') paintImage(sctx, o);
        else if (isVis(o)) paintItem(sctx, o, o.x, o.y, k, true);
      }
      paintDiagram(sctx, get, (it) => drag.hide.has(it.id), null, drag.extra);
    }
    const snapPt = act ? act.snapPt : tool() === 'arrow' ? hoverSnap : null;
    if (snapPt) {
      sctx.beginPath();
      sctx.arc(snapPt.x, snapPt.y, 6 / k, 0, Math.PI * 2);
      sctx.fillStyle = 'rgba(31, 111, 235, 0.25)';
      sctx.fill();
      sctx.lineWidth = 1.5 / k;
      sctx.strokeStyle = '#1f6feb';
      sctx.stroke();
    }
    if (hover && tool() === 'eraser') {
      sctx.beginPath();
      sctx.arc(hover.x, hover.y, eraseR(), 0, Math.PI * 2);
      sctx.lineWidth = 1 / k;
      sctx.strokeStyle = '#6b7785';
      sctx.stroke();
    }
    drawSelection(sctx);
    drawLasso(sctx);
    drawBadges(sctx);
    sctx.restore();
    updateSelBar();
    inkSync();
    if (tD) {
      const d = performance.now() - tD;
      dgT.draws++;
      dgT.dSum += d;
      dgT.dMax = Math.max(dgT.dMax, d);
    }
  }

  let drawFull = true;          // 下一次要重畫整個主畫面
  let drawRectPending = null;   // 否則只重畫這一塊（裝置像素）

  function scheduleDraw() {
    drawFull = true;
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(drawCanvas);
  }

  function scheduleDrawRect(b) {
    drawRectPending = drawRectPending
      ? { x0: Math.min(drawRectPending.x0, b.x0), y0: Math.min(drawRectPending.y0, b.y0), x1: Math.max(drawRectPending.x1, b.x1), y1: Math.max(drawRectPending.y1, b.y1) }
      : { ...b };
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(drawCanvas);
  }

  // 視角變了不必馬上整頁重畫：drawCanvas 會看重畫快慢決定要不要先用舊底圖頂著
  function viewChanged() {
    scheduleDraw();
    zoomBtn.textContent = `${Math.round(V().k * 100)}%`;
  }

  // 以畫面中心為準縮放到指定倍率
  function setZoom(k) {
    const v = V();
    const cx = v.x + cssW / v.k / 2;
    const cy = v.y + cssH / v.k / 2;
    v.k = clamp(k, SK_MIN_K, SK_MAX_K);
    v.x = cx - cssW / v.k / 2;
    v.y = cy - cssH / v.k / 2;
    viewChanged();
    saveUISoon();
  }

  function resizeStage() {
    const r = stage.getBoundingClientRect();
    cssW = Math.round(r.width);
    cssH = Math.round(r.height);
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(cssW * dpr));
    canvas.height = Math.max(1, Math.round(cssH * dpr));
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    ink.width = canvas.width;
    ink.height = canvas.height;
    ink.style.width = `${cssW}px`;
    ink.style.height = `${cssH}px`;
    tip.width = Math.round(TIP * dpr);
    tip.height = Math.round(TIP * dpr);
    tip.style.width = `${TIP}px`;
    tip.style.height = `${TIP}px`;
    // 改大小會清空畫布：寫到一半的那一筆由 inkSync 重畫
    inkBox = null;
    tipShown = false;
    if (live) inkStale = true;
    baseDirty = true;
    drawFull = true;
    drawCanvas();
  }

  function contentBounds() {
    let b = null;
    const add = (x0, y0, x1, y1) => {
      if (!b) b = { x0, y0, x1, y1 };
      else b = { x0: Math.min(b.x0, x0), y0: Math.min(b.y0, y0), x1: Math.max(b.x1, x1), y1: Math.max(b.y1, y1) };
    };
    for (const s of nb.strokes) {
      const sb = strokeBounds(s);
      add(sb.x0, sb.y0, sb.x1, sb.y1);
    }
    const get = getter();
    for (const it of nb.items) {
      const ib = itemBox(it, get);
      add(ib.x0, ib.y0, ib.x1, ib.y1);
    }
    return b;
  }

  function fitView() {
    const b = contentBounds();
    const v = V();
    if (!b) {
      v.x = 0;
      v.y = 0;
      v.k = 1;
    } else {
      const pad = 30;
      const w = b.x1 - b.x0 + pad * 2;
      const h = b.y1 - b.y0 + pad * 2;
      const k = clamp(Math.min(cssW / w, cssH / h), SK_MIN_K, 2);
      v.k = k;
      v.x = b.x0 - pad - (cssW / k - w) / 2;
      v.y = b.y0 - pad - (cssH / k - h) / 2;
    }
    viewChanged();
    saveUI();
  }

  // =====================================================================
  //  筆記：方塊、元件與箭頭（block diagram、狀態機）
  //   shape：{ id, type:'shape', k, x, y, w, h, c, t, n, dbl, qn, rst }
  //     k 是種類；t 是文字；n 是邏輯閘的輸入數、MUX／DEMUX 的路數；
  //     dbl：狀態畫雙圈；qn、rst：DFF 多畫 Q̅ 輸出與重置腳
  //   arrow：{ id, type:'arrow', a1, a2, x1, y1, x2, y2, c, t, hd, rt, b, la, dash }
  //     a1／a2 是兩端黏著的位置：
  //       { id, u, v, p }：黏在方塊上的相對位置（0～1），p 是接腳名稱
  //       { id, f:1 }    ：黏在狀態圓圈上，自動找圓周上的點
  //       null           ：沒黏，停在 (x, y)
  //     hd：箭頭在哪端；rt：'line' 直線（b 是拉彎量）或 'elbow' 直角（b 是中段位移）；
  //     la：自迴圈在圓圈上的角度
  // =====================================================================
  const SHAPES = {
    rect: { name: '方框', w: 140, h: 70, inside: true },
    round: { name: '圓角方框', w: 140, h: 70, inside: true },
    diamond: { name: '菱形', w: 120, h: 80, inside: true },
    text: { name: '文字', w: 120, h: 34, inside: true },
    sticky: { name: '便利貼', w: 170, h: 170, inside: true },
    state: { name: '狀態', w: 88, h: 88, inside: true, bubble: true },
    and: { name: 'AND', w: 84, h: 56, gate: true },
    or: { name: 'OR', w: 84, h: 56, gate: true },
    xor: { name: 'XOR', w: 84, h: 56, gate: true },
    nand: { name: 'NAND', w: 90, h: 56, gate: true },
    nor: { name: 'NOR', w: 90, h: 56, gate: true },
    xnor: { name: 'XNOR', w: 90, h: 56, gate: true },
    not: { name: 'NOT', w: 78, h: 44, gate: true },
    buf: { name: 'BUF', w: 72, h: 44, gate: true },
    dff: { name: 'DFF', w: 108, h: 112 },
    mux: { name: 'MUX', w: 60, h: 112 },
    demux: { name: 'DEMUX', w: 60, h: 112 },
  };
  const MULTI_IN = ['and', 'or', 'xor', 'nand', 'nor', 'xnor'];
  const INV = ['nand', 'nor', 'xnor', 'not'];
  const SH_LW = 1.6;
  const AR_LW = 1.8;
  const GALLERY = [
    ['基本', [{ k: 'rect' }, { k: 'round' }, { k: 'diamond' }, { k: 'text' }]],
    ['連線', [
      { arrow: 'end', label: '箭頭' },
      { arrow: 'both', label: '雙向箭頭' },
      { arrow: 'none', label: '連線' },
      { arrow: 'end', rt: 'elbow', label: '直角箭頭' },
    ]],
    ['狀態機', [{ k: 'state' }, { k: 'state', o: { dbl: 1 }, label: '雙圈狀態' }]],
    ['邏輯閘', [
      { k: 'and' }, { k: 'or' }, { k: 'xor' }, { k: 'not' },
      { k: 'nand' }, { k: 'nor' }, { k: 'xnor' }, { k: 'buf' },
    ]],
    ['元件', [{ k: 'dff' }, { k: 'mux' }, { k: 'mux', o: { n: 4 }, label: 'MUX 4:1' }, { k: 'demux' }]],
  ];

  let selId = null;   // 選取中的方塊或箭頭
  let drag = null;    // 拖曳中的暫時物件：{ map: id→暫時物件, hide: 底圖不畫的 id, extra: 還沒加進筆記的新箭頭 }

  // 依 id 找物件；拖曳中的以暫時物件為準
  function getter() {
    const m = new Map();
    for (const it of nb.items) m.set(it.id, it);
    if (drag) for (const [id, o] of drag.map) m.set(id, o);
    return (id) => m.get(id);
  }

  const unit = (dx, dy) => {
    const l = Math.hypot(dx, dy) || 1;
    return { x: dx / l, y: dy / l };
  };

  function nearestOnSeg(px, py, ax, ay, bx, by) {
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
    return { x: ax + t * dx, y: ay + t * dy };
  }

  function roundRectPath(c, x, y, w, h, r) {
    c.moveTo(x + r, y);
    c.arcTo(x + w, y, x + w, y + h, r);
    c.arcTo(x + w, y + h, x, y + h, r);
    c.arcTo(x, y + h, x, y, r);
    c.arcTo(x, y, x + w, y, r);
    c.closePath();
  }

  // 元件的接腳：u、v 是在外框裡的相對位置
  function pinsOf(s) {
    const k = s.k;
    const out = [];
    if (MULTI_IN.includes(k)) {
      const n = s.n || 2;
      for (let i = 0; i < n; i++) out.push({ p: `in${i}`, u: 0, v: (i + 1) / (n + 1) });
      out.push({ p: 'out', u: 1, v: 0.5 });
    } else if (k === 'not' || k === 'buf') {
      out.push({ p: 'in', u: 0, v: 0.5 }, { p: 'out', u: 1, v: 0.5 });
    } else if (k === 'mux' || k === 'demux') {
      const n = s.n || 2;
      const bh = 0.85;
      for (let i = 0; i < n; i++) {
        out.push({ p: k === 'mux' ? `in${i}` : `out${i}`, u: k === 'mux' ? 0 : 1, v: (bh * (i + 1)) / (n + 1) });
      }
      out.push({ p: k === 'mux' ? 'out' : 'in', u: k === 'mux' ? 1 : 0, v: bh / 2 });
      out.push({ p: 'sel', u: 0.5, v: 1 });
    } else if (k === 'dff') {
      const bh = s.rst ? 0.86 : 1;
      out.push({ p: 'D', u: 0, v: 0.3 * bh }, { p: 'CLK', u: 0, v: 0.72 * bh }, { p: 'Q', u: 1, v: 0.3 * bh });
      if (s.qn) out.push({ p: 'QN', u: 1, v: 0.72 * bh });
      if (s.rst) out.push({ p: 'RST', u: 0.5, v: 1 });
    }
    return out;
  }

  const labelSize = (s) => (s.k === 'sticky' ? 17 : s.k === 'text' ? 16 : SHAPES[s.k].inside ? 14 : 12);
  const STICKY_PAD = 14;

  // 便利貼的文字照寬度自動換行（中文逐字、英文盡量在空白處斷）
  function wrapLines(t, maxW, size) {
    sctx.save();
    sctx.font = `${size}px ${FONT}`;
    const out = [];
    for (const para of t.split('\n')) {
      let line = '';
      for (const ch of para) {
        const next = line + ch;
        if (line && sctx.measureText(next).width > maxW) {
          const sp = line.lastIndexOf(' ');
          if (ch !== ' ' && sp > 0 && /[\x21-\x7e]$/.test(line)) {
            out.push(line.slice(0, sp));
            line = line.slice(sp + 1) + ch;
          } else {
            out.push(line);
            line = ch === ' ' ? '' : ch;
          }
        } else {
          line = next;
        }
      }
      out.push(line);
    }
    sctx.restore();
    return out;
  }

  function drawText(c, lines, cx, cy, color, size, bg) {
    c.save();
    c.font = `${size}px ${FONT}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    const lh = size * 1.3;
    const y0 = cy - ((lines.length - 1) * lh) / 2;
    if (bg) {
      const wmax = Math.max(...lines.map((l) => c.measureText(l).width));
      c.fillStyle = 'rgba(255, 255, 255, 0.92)';
      c.fillRect(cx - wmax / 2 - 4, y0 - lh / 2, wmax + 8, lh * lines.length);
    }
    c.fillStyle = color;
    lines.forEach((l, i) => c.fillText(l, cx, y0 + i * lh));
    c.restore();
  }

  function measureLabel(t, size) {
    sctx.save();
    sctx.font = `${size}px ${FONT}`;
    const lines = t.split('\n');
    const w = Math.max(0, ...lines.map((l) => sctx.measureText(l).width));
    sctx.restore();
    return { w, h: lines.length * size * 1.3 };
  }

  // 文字放在哪：方框類在裡面，邏輯閘在下方，MUX／DEMUX 在上方，DFF 在框內中間
  function drawShapeLabel(c, s) {
    const col = s.c || INK;
    if (!s.t) {
      if (s.k === 'text') drawText(c, ['（文字）'], s.x + s.w / 2, s.y + s.h / 2, '#9aa5b1', 14, false);
      return;
    }
    if (s.k === 'sticky') {
      const size = labelSize(s);
      drawText(c, wrapLines(s.t, s.w - STICKY_PAD * 2, size), s.x + s.w / 2, s.y + s.h / 2, INK, size, false);
      return;
    }
    const lines = s.t.split('\n');
    const size = labelSize(s);
    const blockH = lines.length * size * 1.3;
    let cy = s.y + s.h / 2;
    if (SHAPES[s.k].gate) cy = s.y + s.h + 4 + blockH / 2;
    else if (s.k === 'mux' || s.k === 'demux') cy = s.y - 4 - blockH / 2;
    else if (s.k === 'dff') cy = s.y + (s.rst ? s.h * 0.86 : s.h) * 0.5;
    drawText(c, lines, s.x + s.w / 2, cy, col, size, false);
  }

  function drawShape(c, s, lw = SH_LW, fill = '#ffffff') {
    const { x, y, w, h } = s;
    const kind = s.k;
    const col = s.c || INK;
    c.save();
    c.lineWidth = lw;
    c.strokeStyle = col;
    c.lineJoin = 'round';
    c.lineCap = 'round';
    const line = (x1, y1, x2, y2) => {
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(x2, y2);
      c.stroke();
    };
    const body = () => {
      c.fillStyle = fill;
      c.fill();
      c.stroke();
    };
    const txt = (t, tx, ty, align, size) => {
      c.fillStyle = col;
      c.font = `${size}px ${FONT}`;
      c.textAlign = align;
      c.textBaseline = 'middle';
      c.fillText(t, tx, ty);
    };
    c.beginPath();
    if (kind === 'rect') {
      c.rect(x, y, w, h);
      body();
    } else if (kind === 'sticky') {
      // 便利貼：有陰影的色塊，沒有外框
      c.shadowColor = 'rgba(0, 0, 0, 0.2)';
      c.shadowBlur = 10;
      c.shadowOffsetY = 3;
      c.fillStyle = HEX.test(s.c) && s.c !== INK ? s.c : STICKY_COLORS[0];
      c.fillRect(x, y, w, h);
      c.shadowColor = 'transparent';
    } else if (kind === 'round') {
      roundRectPath(c, x, y, w, h, Math.min(14, h / 3, w / 3));
      body();
    } else if (kind === 'diamond') {
      c.moveTo(x + w / 2, y);
      c.lineTo(x + w, y + h / 2);
      c.lineTo(x + w / 2, y + h);
      c.lineTo(x, y + h / 2);
      c.closePath();
      body();
    } else if (kind === 'state') {
      c.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      body();
      if (s.dbl && w > 16 && h > 16) {
        c.beginPath();
        c.ellipse(x + w / 2, y + h / 2, w / 2 - 5, h / 2 - 5, 0, 0, Math.PI * 2);
        c.stroke();
      }
    } else if (kind === 'mux' || kind === 'demux') {
      const n = s.n || 2;
      const bh = h * 0.85;
      const st = w * 0.22;
      const bx0 = x + st;
      const bx1 = x + w - st;
      const sl = bh * 0.2;
      if (kind === 'mux') {
        c.moveTo(bx0, y);
        c.lineTo(bx1, y + sl);
        c.lineTo(bx1, y + bh - sl);
        c.lineTo(bx0, y + bh);
      } else {
        c.moveTo(bx0, y + sl);
        c.lineTo(bx1, y);
        c.lineTo(bx1, y + bh);
        c.lineTo(bx0, y + bh - sl);
      }
      c.closePath();
      body();
      for (let i = 0; i < n; i++) {
        const yy = y + (bh * (i + 1)) / (n + 1);
        if (kind === 'mux') {
          line(x, yy, bx0, yy);
          txt(String(i), bx0 + 3, yy, 'left', 10);
        } else {
          line(bx1, yy, x + w, yy);
          txt(String(i), bx1 - 3, yy, 'right', 10);
        }
      }
      const ym = y + bh / 2;
      if (kind === 'mux') line(bx1, ym, x + w, ym);
      else line(x, ym, bx0, ym);
      const xm = x + w / 2;
      const f = (xm - bx0) / (bx1 - bx0);
      const yb = kind === 'mux' ? y + bh - sl * f : y + bh - sl + sl * f;
      line(xm, yb, xm, y + h);
    } else if (kind === 'dff') {
      const bh = s.rst ? h * 0.86 : h;
      const st = w * 0.16;
      const bx0 = x + st;
      const bx1 = x + w - st;
      c.rect(bx0, y, bx1 - bx0, bh);
      body();
      const yD = y + bh * 0.3;
      const yC = y + bh * 0.72;
      line(x, yD, bx0, yD);
      line(x, yC, bx0, yC);
      line(bx1, yD, x + w, yD);
      txt('D', bx0 + 5, yD, 'left', 12);
      txt('Q', bx1 - 5, yD, 'right', 12);
      const tw = Math.min(10, (bx1 - bx0) * 0.15);
      c.beginPath();
      c.moveTo(bx0, yC - tw * 0.7);
      c.lineTo(bx0 + tw, yC);
      c.lineTo(bx0, yC + tw * 0.7);
      c.stroke();
      if (s.qn) {
        line(bx1, yC, x + w, yC);
        txt('Q', bx1 - 5, yC, 'right', 12);
        const qw = c.measureText('Q').width;
        c.save();
        c.lineWidth = lw * 0.7;
        line(bx1 - 5 - qw, yC - 8, bx1 - 5, yC - 8);
        c.restore();
      }
      if (s.rst) {
        line(x + w / 2, y + bh, x + w / 2, y + h);
        txt('R', x + w / 2, y + bh - 9, 'center', 11);
      }
    } else if (SHAPES[kind] && SHAPES[kind].gate) {
      drawGate(c, s, line, body);
    }
    c.restore();
    drawShapeLabel(c, s);
  }

  // 邏輯閘：左邊是輸入腳，右邊是輸出腳，取反的在輸出前畫小圓圈
  function drawGate(c, s, line, body) {
    const { x, y, w, h } = s;
    const kind = s.k;
    const inv = INV.includes(kind);
    const n = kind === 'not' || kind === 'buf' ? 1 : s.n || 2;
    const r = inv ? Math.max(3, Math.min(w, h) * 0.08) : 0;
    const bx0 = x + w * 0.16;
    const bx1 = x + w - w * 0.14 - 2 * r;
    const top = y + h * 0.08;
    const bot = y + h * 0.92;
    const cy = y + h / 2;
    const L = bx1 - bx0;
    let backX = () => bx0;
    let extra = null;
    c.beginPath();
    if (kind === 'and' || kind === 'nand') {
      const mx = bx0 + L * 0.42;
      c.moveTo(bx0, top);
      c.lineTo(mx, top);
      c.ellipse(mx, cy, bx1 - mx, (bot - top) / 2, 0, -Math.PI / 2, Math.PI / 2);
      c.lineTo(bx0, bot);
      c.closePath();
    } else if (kind === 'not' || kind === 'buf') {
      c.moveTo(bx0, top);
      c.lineTo(bx1, cy);
      c.lineTo(bx0, bot);
      c.closePath();
    } else {
      const isX = kind === 'xor' || kind === 'xnor';
      const b0 = bx0 + (isX ? L * 0.12 : 0);
      const LL = bx1 - b0;
      const bend = LL * 0.28;
      c.moveTo(b0, top);
      c.quadraticCurveTo(b0 + LL * 0.62, top, bx1, cy);
      c.quadraticCurveTo(b0 + LL * 0.62, bot, b0, bot);
      c.quadraticCurveTo(b0 + bend, cy, b0, top);
      c.closePath();
      // 輸入腳要接到弧形的背上
      backX = (yy) => {
        const t = clamp((yy - top) / (bot - top), 0, 1);
        return bx0 + 2 * t * (1 - t) * bend;
      };
      if (isX) {
        extra = () => {
          c.beginPath();
          c.moveTo(bx0, top);
          c.quadraticCurveTo(bx0 + bend, cy, bx0, bot);
          c.stroke();
        };
      }
    }
    body();
    if (extra) extra();
    for (let i = 0; i < n; i++) {
      const yy = y + (h * (i + 1)) / (n + 1);
      line(x, yy, backX(yy), yy);
    }
    if (inv) {
      c.beginPath();
      c.arc(bx1 + r, cy, r, 0, Math.PI * 2);
      body();
    }
    line(bx1 + 2 * r, cy, x + w, cy);
  }

  // ---------- 箭頭的幾何 ----------
  function endRaw(att, fx, fy, get) {
    const s = att && get(att.id);
    if (!s || s.type !== 'shape') return { x: fx, y: fy, s: null, f: false };
    if (att.f) return { x: s.x + s.w / 2, y: s.y + s.h / 2, s, f: true };
    return { x: s.x + att.u * s.w, y: s.y + att.v * s.h, s, f: false };
  }

  // 從圓圈中心朝 (tx, ty) 的方向，找圓周上的點
  function clipEllipse(s, tx, ty) {
    const cx = s.x + s.w / 2;
    const cy = s.y + s.h / 2;
    const dx = tx - cx;
    const dy = ty - cy;
    const t = 1 / Math.sqrt((dx / (s.w / 2)) ** 2 + (dy / (s.h / 2)) ** 2 || 1);
    return { x: cx + dx * t, y: cy + dy * t };
  }

  function endDir(pts, atEnd) {
    const list = atEnd ? pts : pts.slice().reverse();
    const tip = list[list.length - 1];
    for (let i = list.length - 2; i >= 0; i--) {
      if (Math.hypot(tip.x - list[i].x, tip.y - list[i].y) > 0.5) return unit(tip.x - list[i].x, tip.y - list[i].y);
    }
    return { x: 1, y: 0 };
  }

  function arrowGeom(a, get) {
    const e1 = endRaw(a.a1, a.x1, a.y1, get);
    const e2 = endRaw(a.a2, a.x2, a.y2, get);
    if (e1.f && e2.f && e1.s === e2.s) {
      // 自迴圈：從圓圈上方（或 la 指的方向）繞出去再回來
      const s = e1.s;
      const cx = s.x + s.w / 2;
      const cy = s.y + s.h / 2;
      const rx = s.w / 2;
      const ry = s.h / 2;
      const la = Number.isFinite(a.la) ? a.la : -Math.PI / 2;
      const P = (ang) => ({ x: cx + rx * Math.cos(ang), y: cy + ry * Math.sin(ang) });
      const g1 = la - 0.6;
      const g2 = la + 0.6;
      const p1 = P(g1);
      const p2 = P(g2);
      const out = Math.max(rx, ry) * 1.25 + 16;
      const c1 = { x: p1.x + Math.cos(g1) * out, y: p1.y + Math.sin(g1) * out };
      const c2 = { x: p2.x + Math.cos(g2) * out, y: p2.y + Math.sin(g2) * out };
      const mid = { x: (p1.x + 3 * c1.x + 3 * c2.x + p2.x) / 8, y: (p1.y + 3 * c1.y + 3 * c2.y + p2.y) / 8 };
      return { kind: 'loop', p1, p2, c1, c2, mid, t1: unit(p1.x - c1.x, p1.y - c1.y), t2: unit(p2.x - c2.x, p2.y - c2.y) };
    }
    const b = a.b || 0;
    if (a.rt === 'elbow') {
      const horiz = Math.abs(e2.x - e1.x) >= Math.abs(e2.y - e1.y);
      const p1 = { x: e1.x, y: e1.y };
      const p2 = { x: e2.x, y: e2.y };
      let pts;
      if (horiz) {
        const xm = (p1.x + p2.x) / 2 + b;
        pts = [p1, { x: xm, y: p1.y }, { x: xm, y: p2.y }, p2];
      } else {
        const ym = (p1.y + p2.y) / 2 + b;
        pts = [p1, { x: p1.x, y: ym }, { x: p2.x, y: ym }, p2];
      }
      if (e1.f) pts[0] = clipEllipse(e1.s, pts[1].x, pts[1].y);
      if (e2.f) pts[3] = clipEllipse(e2.s, pts[2].x, pts[2].y);
      const mid = { x: (pts[1].x + pts[2].x) / 2, y: (pts[1].y + pts[2].y) / 2 };
      return { kind: 'poly', pts, p1: pts[0], p2: pts[3], mid, horiz, t1: endDir(pts, false), t2: endDir(pts, true) };
    }
    // 直線或拉彎的曲線（二次曲線，b 是曲線中點離開弦的距離）
    const len = Math.hypot(e2.x - e1.x, e2.y - e1.y) || 1;
    const nx = -(e2.y - e1.y) / len;
    const ny = (e2.x - e1.x) / len;
    const ctrlOf = (p, q) => ({ x: (p.x + q.x) / 2 + nx * b * 2, y: (p.y + q.y) / 2 + ny * b * 2 });
    let p1 = { x: e1.x, y: e1.y };
    let p2 = { x: e2.x, y: e2.y };
    let ctrl = ctrlOf(p1, p2);
    if (e1.f) p1 = clipEllipse(e1.s, ctrl.x, ctrl.y);
    if (e2.f) p2 = clipEllipse(e2.s, ctrl.x, ctrl.y);
    ctrl = ctrlOf(p1, p2);
    const mid = { x: (p1.x + 2 * ctrl.x + p2.x) / 4, y: (p1.y + 2 * ctrl.y + p2.y) / 4 };
    const t2 = b ? unit(p2.x - ctrl.x, p2.y - ctrl.y) : unit(p2.x - p1.x, p2.y - p1.y);
    const t1 = b ? unit(p1.x - ctrl.x, p1.y - ctrl.y) : unit(p1.x - p2.x, p1.y - p2.y);
    return { kind: 'quad', p1, p2, ctrl, mid, nx, ny, t1, t2 };
  }

  function arrowPoints(g) {
    if (g.kind === 'poly') return g.pts;
    const out = [];
    for (let i = 0; i <= 20; i++) {
      const t = i / 20;
      const u = 1 - t;
      if (g.kind === 'quad') {
        out.push({
          x: u * u * g.p1.x + 2 * u * t * g.ctrl.x + t * t * g.p2.x,
          y: u * u * g.p1.y + 2 * u * t * g.ctrl.y + t * t * g.p2.y,
        });
      } else {
        out.push({
          x: u * u * u * g.p1.x + 3 * u * u * t * g.c1.x + 3 * u * t * t * g.c2.x + t * t * t * g.p2.x,
          y: u * u * u * g.p1.y + 3 * u * u * t * g.c1.y + 3 * u * t * t * g.c2.y + t * t * t * g.p2.y,
        });
      }
    }
    return out;
  }

  function drawArrow(c, a, get, lw = AR_LW) {
    const g = arrowGeom(a, get);
    const col = a.c || INK;
    c.save();
    c.strokeStyle = col;
    c.fillStyle = col;
    c.lineWidth = lw;
    c.lineJoin = 'round';
    c.lineCap = 'round';
    if (a.dash) c.setLineDash([7, 5]);
    c.beginPath();
    c.moveTo(g.p1.x, g.p1.y);
    if (g.kind === 'quad') c.quadraticCurveTo(g.ctrl.x, g.ctrl.y, g.p2.x, g.p2.y);
    else if (g.kind === 'loop') c.bezierCurveTo(g.c1.x, g.c1.y, g.c2.x, g.c2.y, g.p2.x, g.p2.y);
    else for (let i = 1; i < g.pts.length; i++) c.lineTo(g.pts[i].x, g.pts[i].y);
    c.stroke();
    c.setLineDash([]);
    const sc = lw / AR_LW;
    const head = (p, t) => {
      const L = 11 * sc;
      const W = 4.5 * sc;
      c.beginPath();
      c.moveTo(p.x, p.y);
      c.lineTo(p.x - t.x * L - t.y * W, p.y - t.y * L + t.x * W);
      c.lineTo(p.x - t.x * L + t.y * W, p.y - t.y * L - t.x * W);
      c.closePath();
      c.fill();
    };
    if (a.hd === 'end' || a.hd === 'both') head(g.p2, g.t2);
    if (a.hd === 'start' || a.hd === 'both') head(g.p1, g.t1);
    c.restore();
    if (a.t) drawText(c, a.t.split('\n'), g.mid.x, g.mid.y, col, 13, true);
  }

  function paintDiagram(c, get, filter, view, extra) {
    const list = [];
    for (const it of nb.items) if (!isVis(it) && filter(it)) list.push(get(it.id) || it);
    for (const it of extra || []) list.push(it);
    for (const s of list) {
      if (s.type !== 'shape') continue;
      if (view && (s.x > view.x1 || s.x + s.w < view.x0 || s.y - 60 > view.y1 || s.y + s.h + 60 < view.y0)) continue;
      drawShape(c, s);
    }
    for (const a of list) if (a.type === 'arrow') drawArrow(c, a, get);
  }

  // 外框（含文字），給選取、捲動到全部、匯出用
  function diagramBounds(it, get) {
    if (it.type === 'shape') {
      const lab = it.t ? it.t.split('\n').length * labelSize(it) * 1.3 + 6 : 0;
      const above = it.k === 'mux' || it.k === 'demux' ? lab : 0;
      const below = SHAPES[it.k].gate ? lab : 0;
      let x0 = it.x - 4;
      let x1 = it.x + it.w + 4;
      if (lab && !SHAPES[it.k].inside) {
        const lw = measureLabel(it.t, labelSize(it)).w;
        x0 = Math.min(x0, it.x + it.w / 2 - lw / 2 - 4);
        x1 = Math.max(x1, it.x + it.w / 2 + lw / 2 + 4);
      }
      return { x0, y0: it.y - 4 - above, x1, y1: it.y + it.h + 4 + below };
    }
    const g = arrowGeom(it, get);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of arrowPoints(g)) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
    if (it.t) {
      const m = measureLabel(it.t, 13);
      x0 = Math.min(x0, g.mid.x - m.w / 2 - 4);
      x1 = Math.max(x1, g.mid.x + m.w / 2 + 4);
      y0 = Math.min(y0, g.mid.y - m.h / 2);
      y1 = Math.max(y1, g.mid.y + m.h / 2);
    }
    return { x0: x0 - 8, y0: y0 - 8, x1: x1 + 8, y1: y1 + 8 };
  }

  // 點到哪個方塊或箭頭；箭頭線細，先找箭頭
  function hitDiagram(q, get) {
    const tol = 9 / V().k;
    for (let i = nb.items.length - 1; i >= 0; i--) {
      const it = nb.items[i];
      if (it.type !== 'arrow') continue;
      const g = arrowGeom(it, get);
      const pts = arrowPoints(g);
      for (let j = 1; j < pts.length; j++) {
        if (distToSeg(q.x, q.y, pts[j - 1].x, pts[j - 1].y, pts[j].x, pts[j].y) <= tol) return it;
      }
      if (it.t && Math.hypot(q.x - g.mid.x, q.y - g.mid.y) <= 14 / V().k) return it;
    }
    for (let i = nb.items.length - 1; i >= 0; i--) {
      const it = nb.items[i];
      if (it.type !== 'shape') continue;
      const b = diagramBounds(it, get);
      if (q.x >= b.x0 && q.x <= b.x1 && q.y >= b.y0 && q.y <= b.y1) return it;
    }
    return null;
  }

  // 箭頭端點吸附：狀態圓圈整個黏住、元件吸到最近的接腳、方框吸到最近的邊
  function snapEnd(q, other) {
    const k = V().k;
    const tol = 14 / k;
    for (let i = nb.items.length - 1; i >= 0; i--) {
      const s = nb.items[i];
      if (s.type !== 'shape') continue;
      if (q.x < s.x - tol || q.x > s.x + s.w + tol || q.y < s.y - tol || q.y > s.y + s.h + tol) continue;
      const cx = s.x + s.w / 2;
      const cy = s.y + s.h / 2;
      if (SHAPES[s.k].bubble) return { att: { id: s.id, f: 1 }, x: cx, y: cy };
      const pins = pinsOf(s);
      if (pins.length) {
        let best = null;
        let bd = Infinity;
        for (const p of pins) {
          const px = s.x + p.u * s.w;
          const py = s.y + p.v * s.h;
          const d = Math.hypot(px - q.x, py - q.y);
          if (d < bd) {
            bd = d;
            best = { att: { id: s.id, u: p.u, v: p.v, p: p.p }, x: px, y: py };
          }
        }
        return best;
      }
      const poly = s.k === 'diamond'
        ? [[cx, s.y], [s.x + s.w, cy], [cx, s.y + s.h], [s.x, cy]]
        : [[s.x, s.y], [s.x + s.w, s.y], [s.x + s.w, s.y + s.h], [s.x, s.y + s.h]];
      let best = null;
      let bd = Infinity;
      for (let j = 0; j < 4; j++) {
        const [ax, ay] = poly[j];
        const [bx, by] = poly[(j + 1) % 4];
        const p = nearestOnSeg(q.x, q.y, ax, ay, bx, by);
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (d < bd) {
          bd = d;
          best = { ...p, j };
        }
      }
      // 跟另一端對齊，畫出水平或垂直的線
      if (other && s.k !== 'diamond') {
        const vertEdge = best.j === 1 || best.j === 3;
        if (vertEdge && other.y > s.y + 2 && other.y < s.y + s.h - 2 && Math.abs(best.y - other.y) < 24 / k) best.y = other.y;
        if (!vertEdge && other.x > s.x + 2 && other.x < s.x + s.w - 2 && Math.abs(best.x - other.x) < 24 / k) best.x = other.x;
      }
      return { att: { id: s.id, u: (best.x - s.x) / s.w, v: (best.y - s.y) / s.h }, x: best.x, y: best.y };
    }
    const out = { att: null, x: q.x, y: q.y };
    if (other) {
      if (Math.abs(q.y - other.y) < 10 / k) out.y = other.y;
      else if (Math.abs(q.x - other.x) < 10 / k) out.x = other.x;
    }
    return out;
  }

  // ---------- 選取 ----------
  function selHandles(o, get) {
    if (o.type !== 'arrow') {
      return [[o.x, o.y], [o.x + o.w, o.y], [o.x + o.w, o.y + o.h], [o.x, o.y + o.h]]
        .map(([x, y], i) => ({ kind: 'corner', i, x, y }));
    }
    const g = arrowGeom(o, get);
    return [
      { kind: 'end', which: 1, x: g.p1.x, y: g.p1.y },
      { kind: 'end', which: 2, x: g.p2.x, y: g.p2.y },
      { kind: 'bend', x: g.mid.x, y: g.mid.y },
    ];
  }

  function handleAt(o, q, get) {
    let best = null;
    let bd = 18 / V().k;
    for (const h of selHandles(o, get)) {
      const d = Math.hypot(h.x - q.x, h.y - q.y);
      if (d <= bd) {
        bd = d;
        best = h;
      }
    }
    return best;
  }

  function drawSelection(c) {
    if (!selId || tool() !== 'select') return;
    const get = getter();
    const o = get(selId);
    if (!o || isVis(o)) return;
    const k = V().k;
    c.save();
    c.strokeStyle = '#1f6feb';
    if (o.type !== 'arrow') {
      c.lineWidth = 1.2 / k;
      c.setLineDash([5 / k, 4 / k]);
      c.strokeRect(o.x - 3 / k, o.y - 3 / k, o.w + 6 / k, o.h + 6 / k);
      c.setLineDash([]);
    }
    for (const h of selHandles(o, get)) {
      c.beginPath();
      c.arc(h.x, h.y, (h.kind === 'bend' ? 5.5 : 6.5) / k, 0, Math.PI * 2);
      c.fillStyle = h.kind === 'bend' ? '#1f6feb' : '#ffffff';
      c.fill();
      c.lineWidth = 1.6 / k;
      c.stroke();
    }
    c.restore();
  }

  const selBar = $('#selBar');

  // 選取的東西上方顯示「文字、樣式、複製、刪除」
  function updateSelBar() {
    // 套索選取：只有拷貝圖片、複製、刪除
    const lassoOn = !!lasso && !act && tool() === 'lasso';
    for (const btn of selBar.querySelectorAll('[data-la]')) if (btn.hidden === lassoOn) btn.hidden = !lassoOn;
    if (lassoOn) {
      for (const btn of selBar.querySelectorAll('[data-sa]')) if (!btn.hidden) btn.hidden = true;
      placeSelBar(lassoBounds(), 8 / V().k);
      return;
    }
    const o = selId && !act && tool() === 'select' ? nb.items.find((x) => x.id === selId) : null;
    if (!o || isVis(o)) {
      if (!selBar.hidden) selBar.hidden = true;
      return;
    }
    // 圖片沒有文字與樣式；箭頭沒有上下層
    for (const btn of selBar.querySelectorAll('[data-sa]')) {
      const sa = btn.dataset.sa;
      const hide = sa === 'text' || sa === 'style' ? o.type === 'image'
        : sa === 'front' || sa === 'back' ? o.type === 'arrow' : false;
      if (btn.hidden !== hide) btn.hidden = hide;
    }
    placeSelBar(itemBox(o), 0);
  }

  // 按鈕列放在外框上方，放不下就放下方
  function placeSelBar(b, pad) {
    if (!b) {
      selBar.hidden = true;
      return;
    }
    b = { x0: b.x0 - pad, y0: b.y0 - pad, x1: b.x1 + pad, y1: b.y1 + pad };
    const v = V();
    const sx0 = (b.x0 - v.x) * v.k;
    const sx1 = (b.x1 - v.x) * v.k;
    const sy0 = (b.y0 - v.y) * v.k;
    const sy1 = (b.y1 - v.y) * v.k;
    selBar.hidden = false;
    const bw = selBar.offsetWidth;
    const bh = selBar.offsetHeight;
    let top = sy0 - bh - 12;
    if (top < 8) top = sy1 + 12;
    selBar.style.left = `${clamp((sx0 + sx1) / 2 - bw / 2, 8, Math.max(8, cssW - bw - 8))}px`;
    selBar.style.top = `${clamp(top, 8, Math.max(8, cssH - bh - 8))}px`;
  }

  function beginDrag(objs) {
    const map = new Map(objs.map((o) => [o.id, o]));
    const hide = new Set(map.keys());
    for (const it of nb.items) {
      if (it.type === 'arrow' && ((it.a1 && map.has(it.a1.id)) || (it.a2 && map.has(it.a2.id)))) hide.add(it.id);
    }
    drag = { map, hide };
    baseDirty = true;
  }

  function replaceItems(list) {
    const m = new Map(list.map((o) => [o.id, o]));
    nbCommit({ items: nb.items.map((x) => m.get(x.id) || x) });
  }

  // 方塊刪掉時，黏在上面的箭頭改成停在原地
  function detachFrom(a, id, get) {
    if (a.type !== 'arrow') return a;
    const h1 = a.a1 && a.a1.id === id;
    const h2 = a.a2 && a.a2.id === id;
    if (!h1 && !h2) return a;
    const g = arrowGeom(a, get);
    const n = { ...a };
    if (h1) Object.assign(n, { a1: null, x1: g.p1.x, y1: g.p1.y });
    if (h2) Object.assign(n, { a2: null, x2: g.p2.x, y2: g.p2.y });
    return n;
  }

  function deleteSelected() {
    const o = nb.items.find((x) => x.id === selId);
    if (!o || isVis(o)) return;
    const get = getter();
    let items = nb.items.filter((x) => x.id !== o.id);
    if (o.type === 'shape') items = items.map((a) => detachFrom(a, o.id, get));
    selId = null;
    nbCommit({ items });
  }

  function duplicateSelected() {
    const o = nb.items.find((x) => x.id === selId);
    if (!o || isVis(o)) return;
    let copy;
    if (o.type !== 'arrow') {
      copy = { ...o, id: uid(), x: o.x + 24, y: o.y + 24 };
    } else {
      const g = arrowGeom(o, getter());
      copy = { ...o, id: uid(), a1: null, a2: null, x1: g.p1.x + 24, y1: g.p1.y + 24, x2: g.p2.x + 24, y2: g.p2.y + 24 };
    }
    nbCommit({ items: nb.items.concat([copy]) });
    selId = copy.id;
    scheduleDraw();
  }

  // 移到最上層／最下層（同一類之間：時序圖與圖片一層，方塊一層）
  function reorderSelected(where) {
    const o = nb.items.find((x) => x.id === selId);
    if (!o) return;
    const rest = nb.items.filter((x) => x !== o);
    nbCommit({ items: where === 'front' ? rest.concat([o]) : [o].concat(rest) });
  }

  function movedCopy(o, dx, dy) {
    if (o.type === 'arrow') return { ...o, x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy };
    return { ...o, x: Math.round(o.x + dx), y: Math.round(o.y + dy) };
  }

  // 拖箭頭的一端：吸附到方塊、接腳或狀態圓圈
  function endMoved(a, which, q, get) {
    const g = arrowGeom(a, get);
    const other = which === 1 ? g.p2 : g.p1;
    const otherAtt = which === 1 ? a.a2 : a.a1;
    let sn = snapEnd(q, otherAtt && otherAtt.f ? null : other);
    // 同一個方塊（狀態圓圈以外）兩端不能黏在一起
    if (sn.att && otherAtt && sn.att.id === otherAtt.id && !sn.att.f) sn = { att: null, x: q.x, y: q.y };
    if (act) act.snapPt = sn.att ? { x: sn.x, y: sn.y } : null;
    return which === 1
      ? { ...a, a1: sn.att, x1: r1(sn.x), y1: r1(sn.y) }
      : { ...a, a2: sn.att, x2: r1(sn.x), y2: r1(sn.y) };
  }

  // 拖箭頭中間的藍點：直線拉成弧線、直角線移動中段、自迴圈繞著圓圈轉
  function bentCopy(a, q, get) {
    const e1 = endRaw(a.a1, a.x1, a.y1, get);
    const e2 = endRaw(a.a2, a.x2, a.y2, get);
    if (e1.f && e2.f && e1.s === e2.s) {
      const s = e1.s;
      return { ...a, la: Math.atan2((q.y - s.y - s.h / 2) / (s.h / 2), (q.x - s.x - s.w / 2) / (s.w / 2)) };
    }
    if (a.rt === 'elbow') {
      const horiz = Math.abs(e2.x - e1.x) >= Math.abs(e2.y - e1.y);
      return { ...a, b: Math.round(horiz ? q.x - (e1.x + e2.x) / 2 : q.y - (e1.y + e2.y) / 2) };
    }
    // 端點黏在狀態圓圈上時，拉彎會讓端點沿著圓周移動，所以多修正幾次，讓藍點停在手指下
    let b = 0;
    for (let i = 0; i < 5; i++) {
      const g = arrowGeom({ ...a, b }, get);
      b += (q.x - g.mid.x) * g.nx + (q.y - g.mid.y) * g.ny;
    }
    if (Math.abs(b) < 6 / V().k) b = 0;   // 靠近中線就拉直
    return { ...a, b: Math.round(b) };
  }

  // 拖一個角改大小，對角不動；圖片維持長寬比
  function resizedCopy(o, corner, q) {
    const left = corner === 0 || corner === 3;
    const top = corner === 0 || corner === 1;
    const ax = left ? o.x + o.w : o.x;
    const ay = top ? o.y + o.h : o.y;
    let w = Math.max(12, left ? ax - q.x : q.x - ax);
    let h = Math.max(12, top ? ay - q.y : q.y - ay);
    if (o.type === 'image') {
      const f = Math.max(w / o.w, h / o.h);
      w = o.w * f;
      h = o.h * f;
    }
    w = Math.max(8, Math.round(w));
    h = Math.max(8, Math.round(h));
    return { ...o, x: left ? ax - w : ax, y: top ? ay - h : ay, w, h };
  }

  // 改了輸入數之後，黏在接腳上的箭頭跟著換到同名（或最近）的接腳
  function remapPins(s, items) {
    const pins = pinsOf(s);
    if (!pins.length) return items;
    return items.map((a) => {
      if (a.type !== 'arrow') return a;
      let n = a;
      for (const key of ['a1', 'a2']) {
        const at = n[key];
        if (!at || at.id !== s.id || at.f) continue;
        let p = at.p && pins.find((q) => q.p === at.p);
        if (!p) {
          let bd = Infinity;
          for (const q of pins) {
            const d = Math.hypot(q.u - at.u, q.v - at.v);
            if (d < bd) {
              bd = d;
              p = q;
            }
          }
        }
        n = { ...n, [key]: { id: s.id, u: p.u, v: p.v, p: p.p } };
      }
      return n;
    });
  }

  // 文字放不下時把方框撐大（只放大，不縮小）
  function fitLabel(s) {
    if (s.k === 'sticky') {
      // 寬度不變，字太多就往下長
      const size = labelSize(s);
      const n = wrapLines(s.t || '', s.w - STICKY_PAD * 2, size).length;
      s.h = Math.round(Math.max(s.h, n * size * 1.3 + STICKY_PAD * 2));
      return;
    }
    if (s.k === 'text') {
      const m = measureLabel(s.t || '（文字）', labelSize(s));
      s.w = Math.round(Math.max(40, m.w + 16));
      s.h = Math.round(Math.max(28, m.h + 10));
      return;
    }
    if (!s.t) return;
    const m = measureLabel(s.t, labelSize(s));
    if (s.k === 'rect' || s.k === 'round') {
      s.w = Math.round(Math.max(s.w, m.w + 24));
      s.h = Math.round(Math.max(s.h, m.h + 16));
    } else if (s.k === 'state') {
      s.w = Math.round(Math.max(s.w, m.w + 30));
    } else if (s.k === 'diamond') {
      s.w = Math.round(Math.max(s.w, m.w * 2 + 16));
    }
  }

  function openLabelDialog(id, opt = {}) {
    const o = nb.items.find((x) => x.id === id);
    if (!o || isVis(o) || o.type === 'image') return;
    const what = o.type === 'arrow' ? '箭頭' : SHAPES[o.k].name;
    openDialog({
      title: `${what}的文字`,
      html: `<textarea id="lblText" class="short mono" rows="3" placeholder="例如 axi_rs、IDLE、valid && ready"
          autocapitalize="off" autocorrect="off" spellcheck="false">${esc(o.t || '')}</textarea>
        <div class="muted small">Enter 完成，Shift＋Enter 換行。${o.type === 'arrow' ? '狀態機的轉移條件、訊號名稱寫在這裡。' : ''}</div>`,
      focus: '#lblText',
      // 剛插入的文字方塊沒打字就關掉：當作沒插入
      onClose: () => {
        if (!opt.dropIfEmpty) return;
        const cur = nb.items.find((x) => x.id === id);
        if (cur && !cur.t && nbHistory.length) {
          nbUndo();
          nbFuture.pop();
          selId = null;
          renderRail();
        }
      },
      actions: [
        { label: '取消' },
        {
          label: '確定',
          primary: true,
          cls: 'primary',
          run: (root) => {
            const cur = nb.items.find((x) => x.id === id);
            if (!cur) return;
            const t = root.querySelector('#lblText').value.replace(/\s+$/, '');
            if (t === (cur.t || '')) return;
            // 文字方塊的字清空了，就把方塊刪掉
            if (cur.type === 'shape' && cur.k === 'text' && !t.trim()) {
              const get = getter();
              selId = null;
              nbCommit({ items: nb.items.filter((x) => x.id !== id).map((a) => detachFrom(a, id, get)) });
              return;
            }
            const n = { ...cur, t };
            if (n.type === 'shape') fitLabel(n);
            replaceItems([n]);
          },
        },
      ],
    });
  }

  function openStyleDialog(id) {
    const o = nb.items.find((x) => x.id === id);
    if (!o || isVis(o)) return;
    const palette = o.k === 'sticky' ? STICKY_COLORS : COLORS;
    let color = o.c || palette[0];
    let straighten = false;
    const swatches = palette.map((c) => `<button type="button" class="sw${c === color ? ' on' : ''}" ` +
      `data-color="${c}" style="background:${c}" aria-label="顏色 ${c}"></button>`).join('');
    let html = `<div class="field"><label>顏色</label><div class="swatches">${swatches}</div></div>`;
    if (o.type === 'shape') {
      if (MULTI_IN.includes(o.k)) {
        html += '<div class="field"><label for="stN">輸入數</label><select id="stN">' +
          '<option value="2">2</option><option value="3">3</option><option value="4">4</option></select></div>';
      } else if (o.k === 'mux' || o.k === 'demux') {
        html += `<div class="field"><label for="stN">${o.k === 'mux' ? '輸入數' : '輸出數'}</label><select id="stN">` +
          '<option value="2">2</option><option value="4">4</option></select></div>';
      } else if (o.k === 'dff') {
        html += '<div class="field"><label>接腳</label><div class="btn-row">' +
          `<label class="check"><input id="stQn" type="checkbox"${o.qn ? ' checked' : ''}> Q̅ 輸出</label>` +
          `<label class="check"><input id="stRst" type="checkbox"${o.rst ? ' checked' : ''}> 重置 RST</label></div></div>`;
      } else if (o.k === 'state') {
        html += '<div class="field"><label>外觀</label>' +
          `<label class="check"><input id="stDbl" type="checkbox"${o.dbl ? ' checked' : ''}> 雙圈</label></div>`;
      }
    } else {
      html += `<div class="field"><label for="stHd">箭頭</label><select id="stHd">
          <option value="end">單向 →</option><option value="start">反向 ←</option>
          <option value="both">雙向 ↔</option><option value="none">無箭頭（連線）</option></select></div>
        <div class="field"><label for="stRt">線形</label><select id="stRt">
          <option value="line">直線（可拉彎）</option><option value="elbow">直角</option></select></div>
        <div class="field"><label>其他</label><div class="btn-row">
          <label class="check"><input id="stDash" type="checkbox"${o.dash ? ' checked' : ''}> 虛線</label>
          <button type="button" data-act="straight">拉直</button></div></div>`;
    }
    openDialog({
      title: o.type === 'arrow' ? '箭頭樣式' : `${SHAPES[o.k].name}樣式`,
      html,
      init: (root) => {
        const nSel = root.querySelector('#stN');
        if (nSel) nSel.value = String(o.n || 2);
        if (o.type === 'arrow') {
          root.querySelector('#stHd').value = o.hd || 'end';
          root.querySelector('#stRt').value = o.rt || 'line';
          root.querySelector('[data-act="straight"]').addEventListener('click', (e) => {
            straighten = true;
            e.currentTarget.classList.add('on');
          });
        }
        root.querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => {
          color = b.dataset.color;
          root.querySelectorAll('[data-color]').forEach((x) => x.classList.toggle('on', x === b));
        }));
      },
      actions: [
        { label: '取消' },
        {
          label: '套用',
          primary: true,
          cls: 'primary',
          run: (root) => {
            const cur = nb.items.find((x) => x.id === id);
            if (!cur) return;
            const n = { ...cur, c: color };
            const val = (sel) => root.querySelector(sel);
            if (cur.type === 'shape') {
              if (val('#stN')) n.n = Number(val('#stN').value);
              if ((n.k === 'mux' || n.k === 'demux') && n.n === 4 && n.h < 150) n.h = 156;
              if (val('#stQn')) n.qn = val('#stQn').checked ? 1 : 0;
              if (val('#stRst')) n.rst = val('#stRst').checked ? 1 : 0;
              if (val('#stDbl')) n.dbl = val('#stDbl').checked ? 1 : 0;
              const items = nb.items.map((x) => (x.id === id ? n : x));
              nbCommit({ items: remapPins(n, items) });
            } else {
              n.hd = val('#stHd').value;
              n.rt = val('#stRt').value;
              n.dash = val('#stDash').checked ? 1 : 0;
              if (straighten || n.rt !== cur.rt) n.b = 0;
              replaceItems([n]);
            }
          },
        },
      ],
    });
  }

  selBar.addEventListener('click', (e) => {
    const l = e.target.closest('[data-la]');
    if (l && lasso) {
      const la = l.dataset.la;
      if (la === 'copy') copyPageImage(lasso);
      else if (la === 'dup') duplicateLasso();
      else if (la === 'del') deleteLasso();
      return;
    }
    const b = e.target.closest('[data-sa]');
    if (!b || !selId) return;
    const sa = b.dataset.sa;
    if (sa === 'text') openLabelDialog(selId);
    else if (sa === 'style') openStyleDialog(selId);
    else if (sa === 'dup') duplicateSelected();
    else if (sa === 'front' || sa === 'back') reorderSelected(sa);
    else if (sa === 'del') deleteSelected();
  });

  function insertShape(kind, opt = {}) {
    const S = SHAPES[kind];
    const s = {
      id: uid(), type: 'shape', k: kind, x: 0, y: 0, w: S.w, h: S.h, c: kind === 'sticky' ? STICKY_COLORS[0] : INK,
      t: '', n: 2, dbl: 0, qn: 0, rst: 0, ...opt,
    };
    if ((kind === 'mux' || kind === 'demux') && s.n === 4) s.h = 156;
    const v = V();
    s.x = Math.round(v.x + cssW / v.k / 2 - s.w / 2);
    s.y = Math.round(v.y + cssH / v.k / 2 - s.h / 2);
    // 連續插入時錯開，不要疊在別的方塊上（大小不同也算）
    const overlap = (it) => {
      const w = Math.min(it.x + it.w, s.x + s.w) - Math.max(it.x, s.x);
      const h = Math.min(it.y + it.h, s.y + s.h) - Math.max(it.y, s.y);
      return w > 0 && h > 0 && w * h > 0.2 * Math.min(it.w * it.h, s.w * s.h);
    };
    for (let i = 0; i < 40 && nb.items.some((it) => it.type === 'shape' && overlap(it)); i++) {
      s.x += 28;
      s.y += 28;
    }
    nbCommit({ items: nb.items.concat([s]) });
    setMode('select');
    selId = s.id;
    scheduleDraw();
    if (kind === 'text') openLabelDialog(s.id, { dropIfEmpty: true });
    else if (kind === 'sticky') openLabelDialog(s.id);
    else flash(`已加入${S.name}：拖曳移動、拖四角縮放，再點一下可以打字。要連起來，按右下角的連線圖示。`, 5000);
  }

  // 新箭頭；兩個狀態之間已經有反方向的箭頭時，兩條都拉彎，避免疊在一起
  function commitNewArrow(n) {
    let items = nb.items;
    if (n.a1 && n.a2 && n.a1.f && n.a2.f && n.a1.id !== n.a2.id && n.rt === 'line') {
      const opp = items.find((x) => x.type === 'arrow' && x.a1 && x.a2 && x.a1.id === n.a2.id &&
        x.a2.id === n.a1.id && !x.b && x.rt === 'line');
      if (opp) {
        n = { ...n, b: 20 };
        items = items.map((x) => (x === opp ? { ...x, b: 20 } : x));
      }
    }
    nbCommit({ items: items.concat([n]) });
  }

  // 形狀圖庫（從頂部工具列打開）
  function openShapeGallery(anchor) {
    showPop(anchor, (root) => {
      root.classList.add('gallery');
      for (const [title, list] of GALLERY) {
        const h = document.createElement('div');
        h.className = 'gal-title';
        h.textContent = title;
        root.append(h);
        const grid = document.createElement('div');
        grid.className = 'gal-grid';
        for (const g of list) {
          const b = document.createElement('button');
          b.type = 'button';
          const cv = document.createElement('canvas');
          const sp = document.createElement('span');
          sp.textContent = g.label || SHAPES[g.k].name;
          b.append(cv, sp);
          b.addEventListener('click', () => {
            closePop();
            if (g.arrow) {
              ui.arrowHd = g.arrow;
              ui.arrowRt = g.rt || 'line';
              saveUI();
              setMode('arrow');
              flash(notebookHint(), 5000);
            } else {
              insertShape(g.k, g.o);
            }
          });
          grid.append(b);
          drawPreview(cv, g);
        }
        root.append(grid);
      }
    });
  }

  function drawPreview(cv, g) {
    const W = 64;
    const H = 42;
    const r = window.devicePixelRatio || 1;
    cv.width = W * r;
    cv.height = H * r;
    cv.style.width = `${W}px`;
    cv.style.height = `${H}px`;
    const c = cv.getContext('2d');
    c.scale(r, r);
    const ink = '#f2f2f7';
    if (g.arrow) {
      const a = { type: 'arrow', a1: null, a2: null, x1: 8, y1: g.rt ? 34 : 32, x2: 56, y2: g.rt ? 8 : 10,
        c: ink, hd: g.arrow, rt: g.rt || 'line', b: 0, t: '' };
      drawArrow(c, a, () => null, 1.6);
      return;
    }
    if (g.k === 'text') {
      drawText(c, ['Aa'], W / 2, H / 2, ink, 18, false);
      return;
    }
    const S = SHAPES[g.k];
    const s = { type: 'shape', k: g.k, x: 0, y: 0, w: S.w, h: S.h, c: ink, t: '', n: 2, dbl: 0, ...(g.o || {}) };
    if ((g.k === 'mux' || g.k === 'demux') && s.n === 4) s.h = 156;
    const f = Math.min((W - 8) / s.w, (H - 6) / s.h);
    c.translate((W - s.w * f) / 2, (H - s.h * f) / 2);
    c.scale(f, f);
    drawShape(c, s, 1.3 / f, '#2c2c2e');
  }

  // 方塊與連線轉成文字，貼給 Claude 比截圖精準
  function kindDesc(s) {
    if (MULTI_IN.includes(s.k)) return `${SHAPES[s.k].name}${s.n > 2 ? s.n : ''}`;
    if (s.k === 'mux') return `MUX ${s.n || 2}:1`;
    if (s.k === 'demux') return `DEMUX 1:${s.n || 2}`;
    if (s.k === 'dff') return `DFF${s.qn ? '，含 Q̅' : ''}${s.rst ? '，含 RST' : ''}`;
    if (s.k === 'state') return s.dbl ? '狀態（雙圈）' : '狀態';
    return SHAPES[s.k].name;
  }

  function diagramText() {
    const all = nb.items.filter((x) => x.type === 'shape').sort((a, b) => (a.y - b.y) || (a.x - b.x));
    const shapes = all.filter((x) => x.k !== 'text');
    const notes = all.filter((x) => x.k === 'text' && x.t);
    const arrows = nb.items.filter((x) => x.type === 'arrow');
    const minds = nb.items.filter((x) => x.type === 'mindmap').sort((a, b) => (a.y - b.y) || (a.x - b.x));
    if (!shapes.length && !arrows.length && !notes.length && !minds.length) return '';
    const names = new Map();
    const count = {};
    for (const s of all) {
      count[s.k] = (count[s.k] || 0) + 1;
      names.set(s.id, s.t ? s.t.replace(/\n/g, ' ') : `${SHAPES[s.k].name}#${count[s.k]}`);
    }
    const end = (att) => (att && names.has(att.id) ? names.get(att.id) + (att.p ? `.${att.p}` : '') : '（空白處）');
    const sym = { end: '→', start: '←', both: '↔', none: '—' };
    const out = [];
    const section = (t) => {
      if (out.length) out.push('');
      out.push(t);
    };
    if (nb.title) out.push(`# ${nb.title}`);
    if (shapes.length) {
      section('方塊與元件（由上到下、由左到右）：');
      for (const s of shapes) out.push(`- [${kindDesc(s)}] ${names.get(s.id)}`);
    }
    if (arrows.length) {
      section('連線（箭頭方向照圖上畫的）：');
      for (const a of arrows) {
        const loop = a.a1 && a.a2 && a.a1.f && a.a2.f && a.a1.id === a.a2.id;
        out.push(`- ${end(a.a1)} ${sym[a.hd] || '→'} ${end(a.a2)}${loop ? '（自迴圈）' : ''}` +
          `${a.t ? `：${a.t.replace(/\n/g, ' ')}` : ''}${a.dash ? '（虛線）' : ''}`);
      }
    }
    if (notes.length) {
      section('文字標註：');
      for (const s of notes) out.push(`- ${s.t.replace(/\n/g, ' ')}`);
    }
    for (const m of minds) {
      section('心智圖（第一行是中央主題，往下每縮一層多兩格）：');
      out.push(mmOutline(m.doc));
    }
    const timing = nb.items.filter((x) => x.type === 'timing').length;
    if (timing) section(`另有 ${timing} 張時序圖；在時序圖編輯器按「複製文字」可以取得 WaveDrom。`);
    if (nb.items.some((x) => x.type === 'image')) section('另有匯入的圖片，文字裡看不到；需要時請一起附上「拷貝整頁圖片」。');
    if (nb.strokes.length) section('另有手寫筆跡，文字裡看不到；需要時請一起附上「拷貝整頁圖片」。');
    return out.join('\n');
  }

  async function copyText(text, okMsg, title) {
    try {
      await navigator.clipboard.writeText(text);
      flash(okMsg);
    } catch {
      openDialog({
        title,
        html: '<div class="muted small">自動複製失敗，請全選後手動複製。</div>' +
          `<textarea class="mono" readonly>${esc(text)}</textarea>`,
        actions: [{ label: '關閉', primary: true, cls: 'primary' }],
        focus: 'textarea',
      });
    }
  }

  function copyDiagramText() {
    const text = diagramText();
    if (!text) {
      flash('筆記裡還沒有方塊、箭頭或心智圖。');
      return;
    }
    copyText(text, '已複製方塊、連線與心智圖的文字，可以直接貼給 Claude。', '方塊、連線與心智圖');
  }

  // =====================================================================
  //  筆記：匯入圖片
  //   圖片以 data URL 存在筆記裡（筆記檔也就自帶圖片）。瀏覽器的儲存空間有限，
  //   所以點陣圖的長邊縮到 MAX_IMG_SIDE 以內；SVG 不大就保留原樣，放大也清楚。
  // =====================================================================
  const MAX_IMG_SIDE = 1600;
  const imageInput = $('#imageInput');
  const dropHint = $('#dropHint');

  const readAs = (blob, how) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = () => rej(new Error('讀不到這個檔案'));
    if (how === 'text') r.readAsText(blob);
    else r.readAsDataURL(blob);
  });

  const loadImg = (src) => new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('瀏覽器打不開這張圖片'));
    img.src = src;
  });

  // SVG 沒寫 width／height 時，瀏覽器不知道它原本多大；從 viewBox 補上
  function svgWithSize(text) {
    const m = text.match(/<svg\b[^>]*>/i);
    if (!m) throw new Error('不是有效的 SVG');
    const tag = m[0];
    const attr = (n) => {
      const r = tag.match(new RegExp(`\\s${n}\\s*=\\s*["']([^"']*)["']`, 'i'));
      return r ? r[1] : '';
    };
    const vb = attr('viewBox').trim().split(/[\s,]+/).map(Number);
    let w = parseFloat(attr('width'));
    let h = parseFloat(attr('height'));
    const pct = /%/.test(attr('width') + attr('height'));
    if ((!(w > 0) || !(h > 0) || pct) && vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
      w = vb[2];
      h = vb[3];
      const t2 = tag.replace(/\s(width|height)\s*=\s*["'][^"']*["']/gi, '').replace(/^<svg\b/i, `<svg width="${w}" height="${h}"`);
      text = text.replace(tag, t2);
    }
    if (!(w > 0 && h > 0)) {
      w = 800;
      h = 600;
    }
    return { text, w, h };
  }

  async function prepareImage(blob) {
    const type = blob.type || '';
    if (type === 'image/svg+xml' || /\.svg$/i.test(blob.name || '')) {
      const sv = svgWithSize(await readAs(blob, 'text'));
      const src = svgURL(sv.text);
      const img = await loadImg(src);
      if (src.length <= 600e3) return { src, w: sv.w, h: sv.h };
      return rasterize(img, sv.w, sv.h);   // 太大的 SVG 改存成點陣圖
    }
    if (!type.startsWith('image/')) throw new Error('不是圖片檔');
    const src0 = await readAs(blob, 'url');
    const img = await loadImg(src0);
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) throw new Error('讀不到圖片大小');
    if (Math.max(w, h) <= MAX_IMG_SIDE && blob.size <= 450e3 && IMG_SRC.test(src0)) return { src: src0, w, h };
    return rasterize(img, w, h);
  }

  // 縮小後重新存檔：先試 PNG（線條圖清楚），太大就改 JPEG（照片）
  function rasterize(img, w, h) {
    const s = Math.min(1, MAX_IMG_SIDE / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * s));
    const ch = Math.max(1, Math.round(h * s));
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0, cw, ch);
    let src = c.toDataURL('image/png');
    if (src.length > 900e3) {
      g.globalCompositeOperation = 'destination-over';
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, cw, ch);
      src = c.toDataURL('image/jpeg', 0.85);
    }
    return { src, w: cw, h: ch };
  }

  // 放到畫面中央（或放開滑鼠的位置），太大就縮到畫面裝得下
  function placeImages(list, at) {
    const v = V();
    const maxW = (cssW / v.k) * 0.8;
    const maxH = (cssH / v.k) * 0.7;
    let cx = at ? at.x : v.x + cssW / v.k / 2;
    let cy = at ? at.y : v.y + cssH / v.k / 2;
    const added = [];
    for (const im of list) {
      const f = Math.min(1, maxW / im.w, maxH / im.h);
      const w = Math.max(4, Math.round(im.w * f));
      const h = Math.max(4, Math.round(im.h * f));
      let x = Math.round(cx - w / 2);
      let y = Math.round(cy - h / 2);
      if (!at) {
        // 從畫面中央開始，跟既有的東西重疊就往下挪到空位
        x = Math.round(Math.max(v.x + 20 / v.k, x));
        y = Math.round(Math.max(v.y + 20 / v.k, y));
        const all = nb.items.concat(added);
        for (let guard = 0; guard < 200; guard++) {
          const hit = all.find((it) => {
            const ib = itemBox(it);
            return x < ib.x1 && x + w > ib.x0 && y < ib.y1 && y + h > ib.y0;
          });
          if (!hit) break;
          y = Math.round(itemBox(hit).y1 + 24);
        }
      }
      while (nb.items.concat(added).some((it) => it.type === 'image' && Math.abs(it.x - x) < 6 && Math.abs(it.y - y) < 6)) {
        x += 28;
        y += 28;
      }
      added.push({ id: uid(), type: 'image', x, y, w, h, src: im.src });
      cx += 28;
      cy += 28;
    }
    nbCommit({ items: nb.items.concat(added) });
    setMode('select');
    selId = added[added.length - 1].id;
    // 新圖片若在畫面外，捲過去讓它看得到
    const last = added[added.length - 1];
    if (last.y + last.h > v.y + cssH / v.k) {
      v.y = Math.min(last.y + last.h + 20 / v.k - cssH / v.k, last.y - 60 / v.k);
      viewChanged();
      saveUISoon();
    }
    scheduleDraw();
    flash(`已加入${added.length > 1 ? ` ${added.length} 張` : ''}圖片。拖曳移動、拖四角縮放；要在圖上畫，點上方的筆圖示。`, 7000);
  }

  async function importImageFiles(files, at) {
    const list = [];
    for (const f of files) {
      try {
        list.push(await prepareImage(f));
      } catch (err) {
        alert(`${f.name ? `${f.name}：` : ''}${err && err.message ? err.message : err}`);
      }
    }
    if (list.length) placeImages(list, at);
  }

  async function pasteImageFromClipboard() {
    try {
      for (const ci of await navigator.clipboard.read()) {
        const type = ci.types.find((t) => t.startsWith('image/'));
        if (type) {
          await importImageFiles([await ci.getType(type)]);
          return;
        }
      }
      flash('剪貼簿裡沒有圖片。', 4000);
    } catch {
      flash('讀不到剪貼簿。請改用「從照片或檔案選擇」，或按 ⌘V／Ctrl＋V 貼上。', 6000);
    }
  }

  function openImageMenu(anchor) {
    const items = [{ label: '從照片或檔案選擇', run: () => imageInput.click() }];
    if (navigator.clipboard && navigator.clipboard.read) items.push({ label: '貼上剪貼簿裡的圖片', run: pasteImageFromClipboard });
    items.push({ label: '加入筆記檔（.timingpad.json）', run: () => mergeInput.click() });
    openPop(anchor, items, '也可以直接把圖片拖進筆記（iPad 分割畫面時，可以從 Claude App 拖過來），或按 ⌘V／Ctrl＋V 貼上。');
  }

  imageInput.addEventListener('change', () => {
    const files = [...imageInput.files];
    imageInput.value = '';
    if (files.length) importImageFiles(files);
  });

  document.addEventListener('paste', (e) => {
    if (isEditing() || mmOpen() || dlg.open || galleryOpen) return;
    if (e.target && e.target.matches && e.target.matches('input, textarea, select')) return;
    const files = [...((e.clipboardData && e.clipboardData.items) || [])]
      .filter((i) => i.kind === 'file' && i.type.startsWith('image/'))
      .map((i) => i.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    importImageFiles(files);
  });

  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  stage.addEventListener('dragover', (e) => {
    if (isEditing() || mmOpen() || !hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dropHint.hidden = false;
  });
  stage.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || !stage.contains(e.relatedTarget)) dropHint.hidden = true;
  });
  stage.addEventListener('drop', (e) => {
    dropHint.hidden = true;
    if (isEditing() || mmOpen() || !hasFiles(e)) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith('image/') || /\.svg$/i.test(f.name));
    if (!files.length) {
      flash('只能拖圖片檔進來（PNG、JPEG、SVG 等）。', 5000);
      return;
    }
    importImageFiles(files, toPage(e.clientX, e.clientY));
  });

  // =====================================================================
  //  筆記：套索（照無邊記：圈住手寫就選起來，可以移動、複製、刪除、改顏色）
  // =====================================================================
  // 選起來的東西：strokes 是筆畫物件，ids 是方塊、箭頭、時序圖、圖片的 id
  let lasso = null;

  function pointInPoly(x, y, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
      const xi = pts[i];
      const yi = pts[i + 1];
      const xj = pts[j];
      const yj = pts[j + 1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // 圈完：筆畫有一半以上的點在圈內就算；方塊、時序圖、圖片要整個圈進去才算，
  // 避免圈時序圖上的手寫註記時，連時序圖一起選到。箭頭看兩端。
  function selectLasso(pts) {
    lasso = null;
    if (pts.length < 6) return;
    const strokes = new Set();
    for (const s of nb.strokes) {
      const p = s.p;
      const n = p.length / 3;
      const step = Math.max(1, Math.floor(n / 40));
      let hit = 0;
      let all = 0;
      for (let i = 0; i < n; i += step) {
        all++;
        if (pointInPoly(p[i * 3], p[i * 3 + 1], pts)) hit++;
      }
      if (hit && hit * 2 >= all) strokes.add(s);
    }
    const ids = new Set();
    const get = getter();
    for (const it of nb.items) {
      if (it.type === 'arrow') {
        const g = arrowGeom(it, get);
        if (pointInPoly(g.p1.x, g.p1.y, pts) && pointInPoly(g.p2.x, g.p2.y, pts)) ids.add(it.id);
      } else {
        const b = itemBox(it, get);
        if ([[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]].every(([x, y]) => pointInPoly(x, y, pts))) ids.add(it.id);
      }
    }
    if (strokes.size || ids.size) lasso = { strokes, ids };
  }

  // 選取範圍的外框；拖曳中加上位移
  function lassoBounds() {
    if (!lasso) return null;
    let b = null;
    const add = (x0, y0, x1, y1) => {
      if (!b) b = { x0, y0, x1, y1 };
      else b = { x0: Math.min(b.x0, x0), y0: Math.min(b.y0, y0), x1: Math.max(b.x1, x1), y1: Math.max(b.y1, y1) };
    };
    for (const s of lasso.strokes) {
      const sb = strokeBounds(s);
      add(sb.x0, sb.y0, sb.x1, sb.y1);
    }
    const get = getter();
    for (const it of nb.items) {
      if (!lasso.ids.has(it.id)) continue;
      const ib = itemBox(it, get);
      add(ib.x0, ib.y0, ib.x1, ib.y1);
    }
    if (b && act && act.kind === 'lmove') {
      b = { x0: b.x0 + act.dx, y0: b.y0 + act.dy, x1: b.x1 + act.dx, y1: b.y1 + act.dy };
    }
    return b;
  }

  function lassoHit(q) {
    const b = lassoBounds();
    if (!b) return false;
    const pad = 10 / V().k;
    return q.x >= b.x0 - pad && q.x <= b.x1 + pad && q.y >= b.y0 - pad && q.y <= b.y1 + pad;
  }

  const shiftStroke = (s, dx, dy) => ({
    ...s, p: s.p.map((v, i) => (i % 3 === 0 ? r1(v + dx) : i % 3 === 1 ? r1(v + dy) : v)),
  });

  // 移動後的副本；時序圖沿用原本畫好的圖，不用每一格重畫
  function shiftItem(o, dx, dy) {
    const n = movedCopy(o, dx, dy);
    if (isVis(o)) {
      const cached = itemImgs.get(o);
      if (cached) itemImgs.set(n, cached);
    }
    return n;
  }

  function lassoItems() {
    return lasso ? nb.items.filter((it) => lasso.ids.has(it.id)) : [];
  }

  function commitLassoMove(dx, dy) {
    const moved = new Set();
    const strokes = nb.strokes.map((s) => {
      if (!lasso.strokes.has(s)) return s;
      const n = shiftStroke(s, dx, dy);
      moved.add(n);
      return n;
    });
    const items = nb.items.map((it) => (lasso.ids.has(it.id) ? shiftItem(it, dx, dy) : it));
    const ids = lasso.ids;
    nbCommit({ strokes, items });
    lasso = { strokes: moved, ids };
  }

  function deleteLasso() {
    if (!lasso) return;
    const get = getter();
    let items = nb.items.filter((it) => !lasso.ids.has(it.id));
    for (const id of lasso.ids) items = items.map((a) => detachFrom(a, id, get));
    const strokes = nb.strokes.filter((s) => !lasso.strokes.has(s));
    lasso = null;
    nbCommit({ strokes, items });
  }

  // 複製一份放在右下方，選取改到副本上；副本之間的箭頭照樣黏著
  function duplicateLasso() {
    if (!lasso) return;
    const D = 24;
    const get = getter();
    const idMap = new Map();
    for (const id of lasso.ids) idMap.set(id, uid());
    const copies = [];
    for (const it of nb.items) {
      if (!lasso.ids.has(it.id)) continue;
      if (it.type === 'arrow') {
        const g = arrowGeom(it, get);
        const n = { ...it, id: idMap.get(it.id) };
        if (it.a1 && idMap.has(it.a1.id)) n.a1 = { ...it.a1, id: idMap.get(it.a1.id) };
        else Object.assign(n, { a1: null, x1: r1(g.p1.x + D), y1: r1(g.p1.y + D) });
        if (it.a2 && idMap.has(it.a2.id)) n.a2 = { ...it.a2, id: idMap.get(it.a2.id) };
        else Object.assign(n, { a2: null, x2: r1(g.p2.x + D), y2: r1(g.p2.y + D) });
        copies.push(n);
      } else {
        const n = { ...movedCopy(it, D, D), id: idMap.get(it.id) };
        if (isVis(it)) n.doc = deepCopy(it.doc);
        copies.push(n);
      }
    }
    const strokes = [...lasso.strokes].map((s) => shiftStroke(s, D, D));
    nbCommit({ strokes: nb.strokes.concat(strokes), items: nb.items.concat(copies) });
    lasso = { strokes: new Set(strokes), ids: new Set(idMap.values()) };
    renderRail();
  }

  // 有選到手寫時，點筆盒的顏色就改選取的手寫顏色
  function recolorLasso(c) {
    const changed = new Set();
    const strokes = nb.strokes.map((s) => {
      if (!lasso.strokes.has(s)) return s;
      const n = { ...s, c };
      changed.add(n);
      return n;
    });
    const ids = lasso.ids;
    nbCommit({ strokes });
    lasso = { strokes: changed, ids };
  }

  function clearLasso() {
    if (!lasso) return;
    lasso = null;
    renderRail();
    scheduleDraw();
  }

  // 套索的線、選起來的手寫（藍色光暈）與虛線框
  function drawLasso(c) {
    const k = V().k;
    if (act && act.kind === 'lasso' && act.pts.length >= 4) {
      const p = act.pts;
      c.save();
      c.beginPath();
      c.moveTo(p[0], p[1]);
      for (let i = 2; i < p.length; i += 2) c.lineTo(p[i], p[i + 1]);
      c.lineWidth = 1.5 / k;
      c.setLineDash([6 / k, 5 / k]);
      c.strokeStyle = '#0a84ff';
      c.stroke();
      c.restore();
      return;
    }
    if (!lasso || tool() !== 'lasso') return;
    const moving = act && act.kind === 'lmove' && act.moved;
    c.save();
    if (moving) c.translate(act.dx, act.dy);
    for (const s of lasso.strokes) {
      c.save();
      c.globalAlpha = 0.35;
      paintStroke(c, { ...s, t: 'pen', c: '#0a84ff', w: (s.pr ? s.w * 1.5 : s.w) + 6 / k, pr: 0 });
      c.restore();
      paintStroke(c, s);
    }
    c.restore();
    const b = lassoBounds();
    if (!b) return;
    const pad = 8 / k;
    c.save();
    c.lineWidth = 1.5 / k;
    c.setLineDash([6 / k, 4 / k]);
    c.strokeStyle = '#0a84ff';
    c.strokeRect(b.x0 - pad, b.y0 - pad, b.x1 - b.x0 + pad * 2, b.y1 - b.y0 + pad * 2);
    c.restore();
  }

  // =====================================================================
  //  筆記：指標事件
  // =====================================================================
  const cp = new Map();   // 畫布上按著的 pointer
  let act = null;         // 單一 pointer 的動作：draw／erase／move／pan
  let pan = null;         // 手指捲動、縮放
  let tapCand = null;     // 手指點一下（點開時序圖）
  let hover = null;       // 橡皮擦游標位置
  let badgeDown = null;   // 按著時序圖的「編輯」按鈕：{ pid, id }
  let hoverSnap = null;   // 箭頭模式下滑鼠停在哪個可以黏的點

  // 手掌：Pencil 下筆時已經碰著螢幕的手指，或下筆中、剛抬筆時碰到的手指，一律不拿來捲動
  const PALM_MS = 600;
  let lastPenUp = -1e9;
  let panOrigin = null;   // 這次捲動開始前的視角；Pencil 下筆時用來把手掌拖動的畫面退回去
  const touchPts = () => [...cp.values()].filter((p) => p.type === 'touch' && !p.palm);
  // 手指要不要直接拿來捲動：開了「只用 Pencil」而且不是選取工具
  const fingersPan = () => ui.penOnly && tool() !== 'select';

  // =====================================================================
  //  形狀校正：畫完筆停住約半秒，手畫的形狀換成工整的版本（照 iPad 備忘錄、無邊記）。
  //   認得：直線、弧線、折線、三角形、長方形、正方形、菱形、四邊形、正多邊形、多邊形、星形、圓、橢圓。
  //   認不出來就不動。門檻都跟整個形狀的大小（外框對角線 D）比，放大縮小都一樣
  // =====================================================================
  const DEG = Math.PI / 180;
  const SHAPE_NAME = {
    line: '直線', arc: '弧線', polyline: '折線', triangle: '三角形', rect: '長方形', square: '正方形',
    diamond: '菱形', quad: '四邊形', polygon: '多邊形', star: '星形', circle: '圓形', ellipse: '橢圓',
  };

  // 上一次辨識的結果或認不出來的原因（效能診斷會顯示）
  let shpWhy = '';
  const shpMean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const shpStd = (a) => {
    const m = shpMean(a);
    return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length);
  };
  const shpWrap = (d) => {
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d <= -Math.PI) d += 2 * Math.PI;
    return d;
  };
  const shpPolar = (x, y, r, a) => ({ x: x + r * Math.cos(a), y: y + r * Math.sin(a) });

  // 點到線段的距離
  function shpDist(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    let t = l2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
  }

  // 沿著路徑等距取 n 個點；closed：最後一點接回第一點也算一段
  function shpResample(P, n, closed) {
    const pts = closed ? P.concat([P[0]]) : P;
    const cum = [0];
    let L = 0;
    for (let i = 1; i < pts.length; i++) {
      L += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      cum.push(L);
    }
    const out = [];
    const m = closed ? n : n - 1;
    let j = 1;
    for (let i = 0; i < n; i++) {
      const d = (L * i) / m;
      while (j < pts.length - 1 && cum[j] < d) j++;
      const seg = cum[j] - cum[j - 1] || 1;
      const t = Math.max(0, Math.min(1, (d - cum[j - 1]) / seg));
      out.push({ x: pts[j - 1].x + (pts[j].x - pts[j - 1].x) * t, y: pts[j - 1].y + (pts[j].y - pts[j - 1].y) * t });
    }
    return { pts: out, L };
  }

  // 最小平方配一條直線：通過重心、方向是主軸
  function shpLineFit(Q) {
    let cx = 0;
    let cy = 0;
    for (const q of Q) {
      cx += q.x;
      cy += q.y;
    }
    cx /= Q.length;
    cy /= Q.length;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (const q of Q) {
      const dx = q.x - cx;
      const dy = q.y - cy;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { cx, cy, dx: Math.cos(th), dy: Math.sin(th) };
  }

  // 兩條直線的交點；夾角小於 10 度當成平行
  function shpCross(a, b) {
    const den = a.dx * b.dy - a.dy * b.dx;
    if (Math.abs(den) < Math.sin(10 * DEG)) return null;
    const t = ((b.cx - a.cx) * b.dy - (b.cy - a.cy) * b.dx) / den;
    return { x: a.cx + a.dx * t, y: a.cy + a.dy * t };
  }

  // Ramer–Douglas–Peucker：找出離弦最遠、超過 eps 的點當頂點。索引可以超過長度（封閉時繞回來）
  function shpRdp(Q, i0, i1, eps, out) {
    const n = Q.length;
    const A = Q[i0 % n];
    const B = Q[i1 % n];
    let best = -1;
    let bi = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = shpDist(Q[i % n], A, B);
      if (d > best) {
        best = d;
        bi = i;
      }
    }
    if (best > eps) {
      shpRdp(Q, i0, bi, eps, out);
      out.push(bi);
      shpRdp(Q, bi, i1, eps, out);
    }
  }

  // 在 b 點轉了幾度（帶正負）
  function shpTurn(a, b, c) {
    return shpWrap(Math.atan2(c.y - b.y, c.x - b.x) - Math.atan2(b.y - a.y, b.x - a.x)) / DEG;
  }

  // 頂點整理：轉不到 25 度的拿掉；沿路徑靠得太近（手畫的圓角被拆成兩個角）的拿掉轉得少的那個
  function shpClean(Q, idx, closed, minGap, minDist) {
    const n = Q.length;
    const V = idx.slice();
    for (let guard = 0; guard < 60; guard++) {
      const m = V.length;
      if (m <= (closed ? 3 : 2)) break;
      let worst = -1;
      let ws = Infinity;
      for (let j = closed ? 0 : 1; j < (closed ? m : m - 1); j++) {
        const t = Math.abs(shpTurn(Q[V[(j - 1 + m) % m]], Q[V[j]], Q[V[(j + 1) % m]]));
        const gp = (V[j] - V[(j - 1 + m) % m] + n) % n;
        const gn = (V[(j + 1) % m] - V[j] + n) % n;
        const dp = Math.hypot(Q[V[j]].x - Q[V[(j - 1 + m) % m]].x, Q[V[j]].y - Q[V[(j - 1 + m) % m]].y);
        const dn = Math.hypot(Q[V[j]].x - Q[V[(j + 1) % m]].x, Q[V[j]].y - Q[V[(j + 1) % m]].y);
        const near = (closed || j > 1 ? Math.min(gp, dp < minDist ? 0 : Infinity) : Infinity) < minGap ||
          (closed || j < m - 2 ? Math.min(gn, dn < minDist ? 0 : Infinity) : Infinity) < minGap;
        const sc = near && t < 65 ? t - 1000 : t;
        if (sc < ws) {
          ws = sc;
          worst = j;
        }
      }
      if (worst < 0 || ws >= 25) break;
      V.splice(worst, 1);
    }
    return V;
  }

  // 角要夠尖：手畫的角在很短一段路裡就轉完；圓、S 形是慢慢轉的，RDP 切出來的頂點不算角。
  // 在頂點前後各 w 點量轉角，跟相鄰頂點連線的轉角比，不到 55% 就拿掉這個頂點
  function shpSharp(Q, V, closed, w, need = 0.55) {
    const n = Q.length;
    const at = (i) => Q[closed ? ((i % n) + n) % n : Math.max(0, Math.min(n - 1, i))];
    const local = (v) => {
      let best = 0;
      for (let i = v - 2; i <= v + 2; i++) {
        if (!closed && (i - w < 0 || i + w > n - 1)) continue;
        best = Math.max(best, Math.abs(shpTurn(at(i - w), at(i), at(i + w))));
      }
      return best;
    };
    const out = V.slice();
    for (let guard = 0; guard < 40; guard++) {
      const m = out.length;
      if (m <= (closed ? 3 : 2)) break;
      let worst = -1;
      let wr = need;
      for (let j = closed ? 0 : 1; j < (closed ? m : m - 1); j++) {
        const T = Math.abs(shpTurn(Q[out[(j - 1 + m) % m]], Q[out[j]], Q[out[(j + 1) % m]]));
        const r = local(out[j]) / Math.max(T, 1);
        if (r < wr) {
          wr = r;
          worst = j;
        }
      }
      if (worst < 0) break;
      out.splice(worst, 1);
    }
    return out;
  }

  // 每條邊取中間 60% 的點配直線，角落改用相鄰兩條直線的交點：手畫的圓角也會變成尖角
  function shpCorners(Q, V, closed, D) {
    const n = Q.length;
    const m = V.length;
    const edges = closed ? m : m - 1;
    const fits = [];
    for (let j = 0; j < edges; j++) {
      const a = V[j];
      let b = V[(j + 1) % m];
      if (b <= a) b += n;
      const cut = Math.floor((b - a) * 0.2);
      const pts = [];
      for (let i = a + cut; i <= b - cut; i++) pts.push(Q[i % n]);
      fits.push(pts.length >= 2 ? shpLineFit(pts) : null);
    }
    const out = [];
    for (let j = 0; j < m; j++) {
      const raw = Q[V[j]];
      let p = null;
      if (closed || (j > 0 && j < m - 1)) {
        const f1 = fits[(j - 1 + edges) % edges];
        const f2 = fits[j % edges];
        if (f1 && f2) p = shpCross(f1, f2);
        if (p && Math.hypot(p.x - raw.x, p.y - raw.y) > 0.12 * D) p = null;
      } else {
        // 折線的兩端：投影到第一條、最後一條直線上
        const f = fits[j === 0 ? 0 : edges - 1];
        if (f) {
          const t = (raw.x - f.cx) * f.dx + (raw.y - f.cy) * f.dy;
          p = { x: f.cx + f.dx * t, y: f.cy + f.dy * t };
        }
      }
      out.push(p || { x: raw.x, y: raw.y });
    }
    return out;
  }

  // 每條邊要夠直：屬於這條邊的點（兩端各略過 25%，那是圓角）離邊最遠不超過邊長的 10% 加整體大小的 3%
  function shpStraight(Q, V, C, closed, slack, D) {
    const n = Q.length;
    const m = V.length;
    for (let j = 0; j < (closed ? m : m - 1); j++) {
      const a = C[j];
      const b = C[(j + 1) % m];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      let i1 = V[(j + 1) % m];
      if (i1 <= V[j]) i1 += n;
      const cut = Math.floor((i1 - V[j]) * 0.25);
      for (let i = V[j] + cut; i <= i1 - cut; i++) if (shpDist(Q[i % n], a, b) > 0.1 * len + 0.03 * D + slack) return false;
    }
    return true;
  }

  // 所有點到多邊形（折線）的距離，取均方根
  function shpPolyErr(Q, C, closed) {
    const m = C.length;
    const edges = closed ? m : m - 1;
    let s = 0;
    for (const q of Q) {
      let d = Infinity;
      for (let j = 0; j < edges; j++) d = Math.min(d, shpDist(q, C[j], C[(j + 1) % m]));
      s += d * d;
    }
    return Math.sqrt(s / Q.length);
  }

  // 接近水平、垂直（6 度以內）的邊擺正
  function shpAlign(C, closed) {
    const V = C.map((p) => ({ x: p.x, y: p.y }));
    const m = V.length;
    const tol = Math.tan(6 * DEG);
    for (let j = 0; j < (closed ? m : m - 1); j++) {
      const a = V[j];
      const b = V[(j + 1) % m];
      const dx = Math.abs(b.x - a.x);
      const dy = Math.abs(b.y - a.y);
      if (dy <= dx * tol) {
        a.y = b.y = (a.y + b.y) / 2;
      } else if (dx <= dy * tol) {
        a.x = b.x = (a.x + b.x) / 2;
      }
    }
    return V;
  }

  // 正多邊形、星形的轉向：差 8 度以內就讓一個尖角朝正上方，或讓上面那條邊水平
  function shpUpright(a, stepDeg) {
    const st = stepDeg * DEG;
    for (const target of [-Math.PI / 2, -Math.PI / 2 + st / 2]) {
      let d = (a - target) % st;
      if (d < 0) d += st;
      if (d > st / 2) d -= st;
      if (Math.abs(d) < 8 * DEG) return a - d;
    }
    return a;
  }

  // 圓（Kåsa 最小平方法）：給弧線用
  function shpCircle(Q) {
    const n = Q.length;
    let mx = 0;
    let my = 0;
    for (const q of Q) {
      mx += q.x;
      my += q.y;
    }
    mx /= n;
    my /= n;
    let suu = 0;
    let svv = 0;
    let suv = 0;
    let r1 = 0;
    let r2 = 0;
    for (const q of Q) {
      const u = q.x - mx;
      const v = q.y - my;
      suu += u * u;
      svv += v * v;
      suv += u * v;
      r1 += u * u * u + u * v * v;
      r2 += v * v * v + v * u * u;
    }
    const det = suu * svv - suv * suv;
    if (Math.abs(det) < 1e-9) return null;
    r1 *= 0.5;
    r2 *= 0.5;
    const uc = (r1 * svv - r2 * suv) / det;
    const vc = (suu * r2 - suv * r1) / det;
    const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
    const x = mx + uc;
    const y = my + vc;
    let err = 0;
    for (const q of Q) err += (Math.hypot(q.x - x, q.y - y) - r) ** 2;
    return { x, y, r, err: Math.sqrt(err / n) };
  }

  // 橢圓：主軸方向用共變異數，大小用外框再縮到平均剛好落在橢圓上（外框會被手抖往外撐）
  function shpEllipse(Q) {
    const n = Q.length;
    let cx = 0;
    let cy = 0;
    for (const q of Q) {
      cx += q.x;
      cy += q.y;
    }
    cx /= n;
    cy /= n;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    for (const q of Q) {
      sxx += (q.x - cx) ** 2;
      syy += (q.y - cy) ** 2;
      sxy += (q.x - cx) * (q.y - cy);
    }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const c = Math.cos(th);
    const s = Math.sin(th);
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    const UV = Q.map((q) => {
      const u = (q.x - cx) * c + (q.y - cy) * s;
      const v = -(q.x - cx) * s + (q.y - cy) * c;
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
      return [u, v];
    });
    const uc = (u0 + u1) / 2;
    const vc = (v0 + v1) / 2;
    let a = (u1 - u0) / 2;
    let b = (v1 - v0) / 2;
    if (a < 1e-6 || b < 1e-6) return null;
    let f = 0;
    for (const [u, v] of UV) f += Math.hypot((u - uc) / a, (v - vc) / b);
    f /= n;
    a *= f;
    b *= f;
    let err = 0;
    for (const [u, v] of UV) {
      const du = u - uc;
      const dv = v - vc;
      const rho = Math.hypot(du / a, dv / b) || 1;
      err += ((Math.abs(rho - 1) * Math.hypot(du, dv)) / rho) ** 2;
    }
    return { x: cx + uc * c - vc * s, y: cy + uc * s + vc * c, a, b, th, err: Math.sqrt(err / n) };
  }

  function shpEllipsePts(e, step) {
    let { a, b, th } = e;
    let kind = 'ellipse';
    if (Math.abs(a - b) < 0.12 * Math.max(a, b)) {
      a = b = (a + b) / 2;
      th = 0;
      kind = 'circle';
    } else {
      // 軸差 10 度以內就擺正
      let d = th % (Math.PI / 2);
      if (d > Math.PI / 4) d -= Math.PI / 2;
      if (d < -Math.PI / 4) d += Math.PI / 2;
      if (Math.abs(d) < 10 * DEG) th -= d;
    }
    const per = Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
    const n = Math.max(24, Math.ceil(per / step));
    const c = Math.cos(th);
    const s = Math.sin(th);
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const t = (i / n) * 2 * Math.PI;
      const u = a * Math.cos(t);
      const v = b * Math.sin(t);
      pts.push({ x: e.x + u * c - v * s, y: e.y + u * s + v * c });
    }
    return { kind, closed: true, pts };
  }

  // 直線：接近水平、垂直（6 度內）或 45 度（4 度內）就擺正，起點不動、長度不變
  function shpLine(A, B) {
    const len = Math.hypot(B.x - A.x, B.y - A.y);
    let a = Math.atan2(B.y - A.y, B.x - A.x);
    const q = Math.round(a / (Math.PI / 4));
    const d = Math.abs(a - (q * Math.PI) / 4);
    if (d < (q % 2 ? 4 : 6) * DEG) a = (q * Math.PI) / 4;
    return [{ x: A.x, y: A.y }, { x: A.x + len * Math.cos(a), y: A.y + len * Math.sin(a) }];
  }

  // 四個角：長方形（正方形）或菱形；都不像就回 null，交給一般多邊形
  function shpQuad(C, T) {
    const dia = shpDiamond(C);
    if (dia) return dia;
    const dev = T.map((t) => Math.abs(Math.abs(t) - 90));
    if (shpMean(dev) < 15 && Math.max(...dev) < 28) {
      // 方向：四條邊的角度乘 4 再平均，得到 mod 90 度的方向
      let cs = 0;
      let sn = 0;
      for (let j = 0; j < 4; j++) {
        const a = C[j];
        const b = C[(j + 1) % 4];
        const l = Math.hypot(b.x - a.x, b.y - a.y);
        const t = Math.atan2(b.y - a.y, b.x - a.x);
        cs += l * Math.cos(4 * t);
        sn += l * Math.sin(4 * t);
      }
      let th = Math.atan2(sn, cs) / 4;
      if (Math.abs(th) < 8 * DEG) th = 0;
      const c = Math.cos(th);
      const s = Math.sin(th);
      const UV = C.map((p) => ({ u: p.x * c + p.y * s, v: -p.x * s + p.y * c }));
      const us = UV.map((p) => p.u).sort((a, b) => a - b);
      const vs = UV.map((p) => p.v).sort((a, b) => a - b);
      let u0 = (us[0] + us[1]) / 2;
      let u1 = (us[2] + us[3]) / 2;
      let v0 = (vs[0] + vs[1]) / 2;
      let v1 = (vs[2] + vs[3]) / 2;
      let kind = 'rect';
      const w = u1 - u0;
      const h = v1 - v0;
      if (Math.abs(w - h) < 0.08 * Math.max(w, h)) {
        const e = (w + h) / 4;
        const uc = (u0 + u1) / 2;
        const vc = (v0 + v1) / 2;
        u0 = uc - e;
        u1 = uc + e;
        v0 = vc - e;
        v1 = vc + e;
        kind = 'square';
      }
      // 照原本畫的順序：每個手畫的角換成最近的長方形角
      const box = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
      const used = new Set();
      const V = UV.map((p) => {
        let bi = 0;
        let bd = Infinity;
        box.forEach((q, i) => {
          const d = (q[0] - p.u) ** 2 + (q[1] - p.v) ** 2;
          if (d < bd) {
            bd = d;
            bi = i;
          }
        });
        used.add(bi);
        return { x: box[bi][0] * c - box[bi][1] * s, y: box[bi][0] * s + box[bi][1] * c };
      });
      if (used.size === 4) return { kind, closed: true, V };
    }
    return null;
  }

  // 菱形：四個角大致在中心的正上、正下、正左、正右
  function shpDiamond(C) {
    const gx = shpMean(C.map((p) => p.x));
    const gy = shpMean(C.map((p) => p.y));
    const side = C.map((p) => {
      const a = Math.atan2(p.y - gy, p.x - gx);
      const q = Math.round(a / (Math.PI / 2));
      return { q: ((q % 4) + 4) % 4, off: Math.abs(a - (q * Math.PI) / 2) };
    });
    if (new Set(side.map((s) => s.q)).size === 4 && side.every((s) => s.off < 14 * DEG)) {
      const at = (q) => C[side.findIndex((s) => s.q === q)];
      const R = at(0);
      const B = at(1);
      const Lf = at(2);
      const T = at(3);
      const cx = (Lf.x + R.x) / 2;
      const cy = (T.y + B.y) / 2;
      let hw = (R.x - Lf.x) / 2;
      let hh = (B.y - T.y) / 2;
      if (Math.abs(hw - hh) < 0.08 * Math.max(hw, hh)) hw = hh = (hw + hh) / 2;
      const pos = [{ x: cx + hw, y: cy }, { x: cx, y: cy + hh }, { x: cx - hw, y: cy }, { x: cx, y: cy - hh }];
      return { kind: 'diamond', closed: true, V: side.map((s) => pos[s.q]) };
    }
    return null;
  }

  function shpTriangle(C) {
    const V = shpAlign(C, true);
    // 底邊擺正後，頂點接近底邊中點的正上（下）方就對正：等腰三角形
    for (let j = 0; j < 3; j++) {
      const a = V[j];
      const b = V[(j + 1) % 3];
      const c = V[(j + 2) % 3];
      if (a.y === b.y && Math.abs(c.x - (a.x + b.x) / 2) < 0.06 * Math.abs(b.x - a.x)) c.x = (a.x + b.x) / 2;
      if (a.x === b.x && Math.abs(c.y - (a.y + b.y) / 2) < 0.06 * Math.abs(b.y - a.y)) c.y = (a.y + b.y) / 2;
    }
    return V;
  }

  // 封閉的多邊形：依角數、繞的圈數決定是哪一種
  function shpPolygon(C) {
    const m = C.length;
    const T = C.map((c, j) => shpTurn(C[(j - 1 + m) % m], c, C[(j + 1) % m]));
    const wind = Math.round(T.reduce((s, t) => s + t, 0) / 360);
    const gx = shpMean(C.map((p) => p.x));
    const gy = shpMean(C.map((p) => p.y));
    const rad = C.map((p) => Math.hypot(p.x - gx, p.y - gy));
    const ang = C.map((p) => Math.atan2(p.y - gy, p.x - gx));
    // 一筆畫的五角星：五個尖角、繞兩圈
    if (m > 5 && m <= 7 && Math.abs(wind) === 2) {
      const keep = T.map((t, j) => [Math.abs(t), j]).sort((a, b) => b[0] - a[0]).slice(0, 5).map((x) => x[1]).sort((a, b) => a - b);
      return shpPolygon(keep.map((j) => C[j]));
    }
    if (m === 5 && Math.abs(wind) === 2) {
      const R = shpMean(rad);
      if (shpStd(rad) > 0.3 * R) return null;
      const phi = shpUpright(ang[0], 72);
      const s = shpWrap(ang[1] - ang[0]) > 0 ? 1 : -1;
      const V = [];
      for (let j = 0; j < 5; j++) V.push(shpPolar(gx, gy, R, phi + s * j * 144 * DEG));
      return { kind: 'star', closed: true, V };
    }
    if (Math.abs(wind) !== 1) return null;
    // 星形外框：尖角和凹角交替
    if (m >= 8 && m % 2 === 0) {
      const ev = rad.filter((_, j) => j % 2 === 0);
      const od = rad.filter((_, j) => j % 2 === 1);
      const off = shpMean(ev) > shpMean(od) ? 0 : 1;
      const outer = off ? od : ev;
      const inner = off ? ev : od;
      if (Math.max(...inner) < 0.85 * Math.min(...outer)) {
        const np = m / 2;
        const R = shpMean(outer);
        const r = shpMean(inner);
        const step = 360 / np;
        const phi = shpUpright(ang[off], step);
        const s = shpWrap(ang[(off + 2) % m] - ang[off]) > 0 ? 1 : -1;
        const V = [];
        for (let j = 0; j < np; j++) {
          V.push(shpPolar(gx, gy, R, phi + s * j * step * DEG));
          V.push(shpPolar(gx, gy, r, phi + s * (j + 0.5) * step * DEG));
        }
        return { kind: 'star', closed: true, V };
      }
    }
    if (m > 8) return null;
    if (m === 3) return { kind: 'triangle', closed: true, V: shpTriangle(C) };
    if (m === 4) {
      const q = shpQuad(C, T);
      if (q) return q;
    }
    // 正多邊形：每個角到中心一樣遠、角度平均分開
    if (m >= 5) {
      const R = shpMean(rad);
      const step = 360 / m;
      const s = shpWrap(ang[1] - ang[0]) > 0 ? 1 : -1;
      let regular = shpStd(rad) < 0.1 * R;
      for (let j = 0; j < m && regular; j++) {
        if (Math.abs((shpWrap(ang[(j + 1) % m] - ang[j]) * s) / DEG - step) > 12) regular = false;
      }
      if (regular) {
        const phi = shpUpright(ang[0], step);
        const V = [];
        for (let j = 0; j < m; j++) V.push(shpPolar(gx, gy, R, phi + s * j * step * DEG));
        return { kind: 'polygon', closed: true, V };
      }
    }
    return { kind: m === 4 ? 'quad' : 'polygon', closed: true, V: shpAlign(C, true) };
  }

  // 長方形另外用外框來配：角畫成大圓弧（例如一頭是半圓的長條），找角的方法會漏掉角，用這個補。
  // 外框轉到面積最小的方向，四邊用 1%、99% 分位數（起筆的小鉤、畫過頭的尾巴不會把框撐大）
  function shpRectFit(Q) {
    let bt = 0;
    let ba = Infinity;
    for (let d = -45; d < 45; d++) {
      const c = Math.cos(d * DEG);
      const s = Math.sin(d * DEG);
      let u0 = Infinity;
      let u1 = -Infinity;
      let v0 = Infinity;
      let v1 = -Infinity;
      for (const q of Q) {
        const u = q.x * c + q.y * s;
        const v = -q.x * s + q.y * c;
        if (u < u0) u0 = u;
        if (u > u1) u1 = u;
        if (v < v0) v0 = v;
        if (v > v1) v1 = v;
      }
      const a = (u1 - u0) * (v1 - v0);
      if (a < ba) {
        ba = a;
        bt = d * DEG;
      }
    }
    const c = Math.cos(bt);
    const s = Math.sin(bt);
    const U = Q.map((q) => q.x * c + q.y * s);
    const W = Q.map((q) => -q.x * s + q.y * c);
    const su = U.slice().sort((a, b) => a - b);
    const sw = W.slice().sort((a, b) => a - b);
    const pick = (a, f) => a[Math.round(f * (a.length - 1))];
    const u0 = pick(su, 0.01);
    const u1 = pick(su, 0.99);
    const v0 = pick(sw, 0.01);
    const v1 = pick(sw, 0.99);
    let err = 0;
    for (let i = 0; i < Q.length; i++) {
      const u = U[i];
      const v = W[i];
      const du = Math.max(u0 - u, 0, u - u1);
      const dv = Math.max(v0 - v, 0, v - v1);
      const d = du || dv ? Math.hypot(du, dv) : Math.min(u - u0, u1 - u, v - v0, v1 - v);
      err += d * d;
    }
    return { t: bt, u0, u1, v0, v1, err: Math.sqrt(err / Q.length) };
  }

  function shpRectOut(rf) {
    let { t, u0, u1, v0, v1 } = rf;
    if (Math.abs(t) < 8 * DEG) {
      // 擺正：外框在原本的座標重算
      const c0 = Math.cos(t);
      const s0 = Math.sin(t);
      const P = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]].map(([u, v]) => ({ x: u * c0 - v * s0, y: u * s0 + v * c0 }));
      t = 0;
      u0 = shpMean([P[0].x, P[3].x]);
      u1 = shpMean([P[1].x, P[2].x]);
      v0 = shpMean([P[0].y, P[1].y]);
      v1 = shpMean([P[2].y, P[3].y]);
    }
    let kind = 'rect';
    const w = u1 - u0;
    const h = v1 - v0;
    if (Math.abs(w - h) < 0.08 * Math.max(w, h)) {
      const e = (w + h) / 4;
      const uc = (u0 + u1) / 2;
      const vc = (v0 + v1) / 2;
      [u0, u1, v0, v1] = [uc - e, uc + e, vc - e, vc + e];
      kind = 'square';
    }
    const c = Math.cos(t);
    const s = Math.sin(t);
    const V = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]].map(([u, v]) => ({ x: u * c - v * s, y: u * s + v * c }));
    return { kind, closed: true, V };
  }

  function shpClosed(P, D, step, k) {
    const { pts: Q, L } = shpResample(P, 128, true);
    const n = Q.length;
    const gx = shpMean(Q.map((p) => p.x));
    const gy = shpMean(Q.map((p) => p.y));
    let i0 = 0;
    let bd = -1;
    Q.forEach((q, i) => {
      const d = Math.hypot(q.x - gx, q.y - gy);
      if (d > bd) {
        bd = d;
        i0 = i;
      }
    });
    let i1 = 0;
    bd = -1;
    Q.forEach((q, i) => {
      const d = Math.hypot(q.x - Q[i0].x, q.y - Q[i0].y);
      if (d > bd) {
        bd = d;
        i1 = i;
      }
    });
    if (i1 < i0) i1 += n;
    const idx = [i0];
    shpRdp(Q, i0, i1, 0.035 * D, idx);
    idx.push(i1);
    shpRdp(Q, i1, i0 + n, 0.035 * D, idx);
    // 量角夠不夠尖：前後各看路徑的 3%，而且至少 8 個畫面像素（小的形狀、被防抖磨圓的角才量得完整）
    const w = Math.max(4, Math.round(8 / ((L * k) / n)));
    const V = shpSharp(Q, shpClean(Q, idx.map((i) => i % n), true, Math.round(n * 0.03), 0.12 * D), true, w);
    let poly = null;
    let why = `找到 ${V.length} 個角`;
    if (V.length >= 3 && V.length <= 16) {
      const C = shpCorners(Q, V, true, D);
      if (shpStraight(Q, V, C, true, 2 / k, D)) poly = { C, err: shpPolyErr(Q, C, true) };
      else why = `找到 ${V.length} 個角，但邊不夠直`;
    }
    const ell = shpEllipse(Q);
    const polyOk = poly && poly.err < 0.022 * D;
    const ellOk = ell && ell.err < 0.03 * D;
    if (poly && !polyOk) why = `找到 ${V.length} 個角，但線離直線太遠`;
    const rf = shpRectFit(Q);
    const rectOk = rf.err < 0.04 * D && (!ell || rf.err < ell.err * 0.9);
    if (polyOk && (!ellOk || poly.err < ell.err * 0.6)) {
      const r = shpPolygon(poly.C);
      // 找角的結果是一般的四邊形、多邊形，但外框配得一樣好：潦草的方框（多切出一個角，或一條邊歪了）
      // 四邊形的角平均歪超過 22 度（例如流程圖的平行四邊形）就照原樣
      const m4 = poly.C.length;
      const skew = m4 === 4 ? shpMean(poly.C.map((c, j) => Math.abs(Math.abs(shpTurn(poly.C[(j + 3) % 4], c, poly.C[(j + 1) % 4])) - 90))) : 0;
      if (r && (r.kind === 'quad' || r.kind === 'polygon') && skew < 22 && rectOk && rf.err < poly.err * 1.5 + 0.02 * D) return shpRectOut(rf);
      if (r) return r;
      why = `找到 ${V.length} 個角，但認不出是哪種形狀`;
    }
    if (rectOk) return shpRectOut(rf);
    if (ellOk) return shpEllipsePts(ell, step);
    shpWhy = `封閉的形狀，${why}，也不像方框或圓`;
    return null;
  }

  function shpOpen(P, D, step, k) {
    const { pts: Q, L } = shpResample(P, 64, false);
    const n = Q.length;
    const A = Q[0];
    const B = Q[n - 1];
    const c = Math.hypot(B.x - A.x, B.y - A.y);
    let dmax = 0;
    for (const q of Q) dmax = Math.max(dmax, shpDist(q, A, B));
    if (c > 0.9 * L && dmax < 0.05 * c) return { kind: 'line', closed: false, V: shpLine(A, B) };
    // 弧線：配一個圓，誤差小、沿著圓一路往同一個方向轉
    let arc = null;
    const cf = shpCircle(Q);
    if (cf && cf.r < 3 * D) {
      let sw = 0;
      let swa = 0;
      for (let i = 1; i < n; i++) {
        const d = shpWrap(Math.atan2(Q[i].y - cf.y, Q[i].x - cf.x) - Math.atan2(Q[i - 1].y - cf.y, Q[i - 1].x - cf.x));
        sw += d;
        swa += Math.abs(d);
      }
      const deg = Math.abs(sw) / DEG;
      if (deg > 25 && deg < 345 && swa < Math.abs(sw) * 1.15 && cf.err < 0.035 * cf.r && cf.err < 0.02 * D) {
        arc = { ...cf, a0: Math.atan2(A.y - cf.y, A.x - cf.x), sw };
      }
    }
    // 折線：二到四段直線
    let poly = null;
    const idx = [0];
    shpRdp(Q, 0, n - 1, 0.04 * D, idx);
    idx.push(n - 1);
    const V = shpSharp(Q, shpClean(Q, idx, false, 4, 0.1 * D), false, Math.max(3, Math.round(8 / ((L * k) / n))), 0.7);
    if (V.length >= 3 && V.length <= 5) {
      const C = shpCorners(Q, V, false, D);
      const err = shpPolyErr(Q, C, false);
      let ok = err < 0.02 * D && shpStraight(Q, V, C, false, 2 / k, D);
      for (let j = 1; j < C.length; j++) if (Math.hypot(C[j].x - C[j - 1].x, C[j].y - C[j - 1].y) < 0.08 * L) ok = false;
      if (ok) poly = { C, err };
    }
    if (arc && (!poly || arc.err <= poly.err)) {
      const cnt = Math.max(8, Math.ceil((Math.abs(arc.sw) * arc.r) / step));
      const pts = [];
      for (let i = 0; i <= cnt; i++) pts.push(shpPolar(arc.x, arc.y, arc.r, arc.a0 + (arc.sw * i) / cnt));
      return { kind: 'arc', closed: false, pts };
    }
    if (poly) return { kind: 'polyline', closed: false, V: shpAlign(poly.C, false) };
    shpWhy = `沒有閉合（頭尾差 ${Math.round((c / D) * 100)}%），也不是直線、弧線或折線`;
    return null;
  }

  // raw：頁面座標的點；k：畫面縮放（太小的形狀不校正，用畫面像素判斷）；step：輸出點的間距（頁面座標）
  function recognizeShape(raw, k, step) {
    const P = [];
    for (const q of raw) {
      const l = P[P.length - 1];
      if (!l || Math.hypot(q.x - l.x, q.y - l.y) > 0.05) P.push(q);
    }
    if (P.length < 5) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    let L = 0;
    P.forEach((q, i) => {
      x0 = Math.min(x0, q.x);
      y0 = Math.min(y0, q.y);
      x1 = Math.max(x1, q.x);
      y1 = Math.max(y1, q.y);
      if (i) L += Math.hypot(q.x - P[i - 1].x, q.y - P[i - 1].y);
    });
    const D = Math.hypot(x1 - x0, y1 - y0);
    shpWhy = '太小';
    if (D * k < 24) return null;   // 太小，多半是手寫的字
    let r = null;
    // 頭尾接近：當成封閉的形狀。畫過頭（尾巴越過起點）或起點前多畫的一小段先修掉
    if (L > 1.8 * D) {
      const n = P.length;
      let bj = n - 1;
      let bd = Math.hypot(P[n - 1].x - P[0].x, P[n - 1].y - P[0].y);
      for (let j = Math.floor(n * 0.7); j < n; j++) {
        const d = Math.hypot(P[j].x - P[0].x, P[j].y - P[0].y);
        if (d < bd) {
          bd = d;
          bj = j;
        }
      }
      let bi = 0;
      for (let i = 1; i < Math.floor(n * 0.3); i++) {
        const d = Math.hypot(P[i].x - P[bj].x, P[i].y - P[bj].y);
        if (d < bd) {
          bd = d;
          bi = i;
        }
      }
      if (bd < 0.18 * D && bj - bi >= 8) r = shpClosed(P.slice(bi, bj + 1), D, step, k);
    }
    const closedWhy = r ? '' : shpWhy;
    if (!r) r = shpOpen(P, D, step, k);
    if (!r) {
      if (closedWhy.startsWith('封閉')) shpWhy = closedWhy;
      return null;
    }
    if (!r.pts) r.pts = shpDense(r.V, r.closed, step);
    r.name = SHAPE_NAME[r.kind];
    if (r.kind === 'polygon') r.name = r.V.length <= 8 ? `${'三四五六七八'[r.V.length - 3]}邊形` : '多邊形';
    return r;
  }

  // 頂點連成密的點：每隔 step 一點；角落前後各多放一個很近的點，畫出來才是尖角（畫線是用二次曲線接中點）。
  // 封閉的形狀從第一條邊的中點起筆、也在那裡收筆，頭尾接起來的地方不會落在角上
  function shpDense(V, closed, step) {
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    const W = closed ? [mid(V[0], V[1]), ...V.slice(1), V[0], mid(V[0], V[1])] : V;
    const out = [];
    for (let i = 0; i < W.length - 1; i++) {
      const a = W[i];
      const b = W[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 1e-6) continue;
      const ux = (b.x - a.x) / len;
      const uy = (b.y - a.y) / len;
      const e = Math.min(Math.max(step * 0.1, 0.2), len * 0.1);
      out.push({ x: a.x, y: a.y });
      if (i > 0) out.push({ x: a.x + ux * e, y: a.y + uy * e });
      const cnt = Math.floor(len / step);
      for (let j = 1; j < cnt; j++) out.push({ x: a.x + (ux * j * len) / cnt, y: a.y + (uy * j * len) / cnt });
      if (i < W.length - 2) out.push({ x: b.x - ux * e, y: b.y - uy * e });
    }
    out.push({ ...W[W.length - 1] });
    return out;
  }

  // 畫完停住：筆在畫面上幾乎不動（3 個畫面像素內）超過這麼久，就試著校正成標準形狀
  const HOLD_MS = 550;
  let snapLast = '';   // 上一次停住時的辨識結果（效能診斷顯示）
  const HOLD_MOVE = 3;

  function snapShape(a) {
    if (act !== a || a.kind !== 'draw' || a.snapped || !ui.shapeSnap || !live || live.s !== a.s) return;
    addTail(a);
    const s = a.s;
    const p = s.p;
    const n = p.length / 3;
    if (n < 5) return;
    const pts = [];
    let prs = 0;
    for (let i = 0; i < n; i++) {
      pts.push({ x: p[i * 3], y: p[i * 3 + 1] });
      prs += p[i * 3 + 2];
    }
    const k = live.view.k;
    const r = recognizeShape(pts, k, 6 / k);
    snapLast = r ? `校正成${r.name}` : `認不出：${shpWhy}`;
    if (!r) {
      // 大的形狀停住了卻認不出來：告訴使用者原因（寫字時的小停頓不顯示）
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const q of pts) {
        x0 = Math.min(x0, q.x);
        y0 = Math.min(y0, q.y);
        x1 = Math.max(x1, q.x);
        y1 = Math.max(y1, q.y);
      }
      if (Math.hypot(x1 - x0, y1 - y0) * k >= 100) flash(`停住了，但認不出形狀：${shpWhy}。照手畫的樣子保留。`, 3000);
      return;
    }
    // 校正後粗細一致：用這一筆的平均壓力
    const pr = Math.round((prs / n) * 100) / 100;
    const np = [];
    for (const q of r.pts) {
      const x = r1(q.x);
      const y = r1(q.y);
      const m = np.length;
      if (m && np[m - 3] === x && np[m - 2] === y) continue;
      np.push(x, y, pr);
    }
    if (np.length < 6) return;
    a.rough = { ...s, p };
    s.p = np;
    a.snapped = r.kind;
    // 墨水層改畫校正後的樣子；之後筆再動也不會加線，抬筆就定案
    tipClear();
    inkClear();
    inkStart(s, live.view);
    inkAdvance(true);
    if (ui.snapHint < 3) {
      ui.snapHint++;
      saveUI();
      flash(`已校正成${r.name}。按一次復原可以回到手畫的樣子；不想要可以到筆盒「…」關掉「畫完停住校正形狀」。`, 5000);
    }
  }

  // 手寫防抖：Safari 給的 Pencil 座標是整數（一格 1 個 CSS 像素），慢慢寫的時候線會一格一格地抖。
  // 用 One Euro filter（Casiez 2012）：慢的時候濾得多（抖動最明顯），快的時候截止頻率跟著拉高，幾乎不延遲
  const SMOOTH_MIN_HZ = 5;
  const SMOOTH_BETA = 0.05;   // 速度每多 1 像素／秒，截止頻率加幾 Hz
  const SMOOTH_D_HZ = 1.5;    // 估速度用的截止頻率
  function makeSmoother() {
    let x = 0;
    let y = 0;
    let vx = 0;
    let vy = 0;
    let t = -1;
    const alpha = (hz, dt) => {
      const r = 2 * Math.PI * hz * dt;
      return r / (1 + r);
    };
    return (cx, cy, ts) => {
      if (t < 0) {
        x = cx;
        y = cy;
        t = ts || 0;
        return [x, y];
      }
      // 合併事件的時間有時候一樣：當成 Pencil 的 240 Hz
      let dt = (ts - t) / 1000;
      if (!(dt > 0)) dt = 1 / 240;
      dt = Math.min(dt, 0.05);
      if (ts > t) t = ts;
      const ad = alpha(SMOOTH_D_HZ, dt);
      vx += ad * ((cx - x) / dt - vx);
      vy += ad * ((cy - y) / dt - vy);
      const a = alpha(SMOOTH_MIN_HZ + SMOOTH_BETA * Math.hypot(vx, vy), dt);
      x += a * (cx - x);
      y += a * (cy - y);
      return [x, y];
    };
  }

  function addPoint(ev, type) {
    let cx = ev.clientX;
    let cy = ev.clientY;
    act.raw = { x: cx, y: cy };
    if (diagOn) {
      dgS.cN++;
      if (cx % 1 || cy % 1) dgS.cFrac++;
    }
    if (act.f) [cx, cy] = act.f(cx, cy, ev.timeStamp);
    let pr = type === 'pen' && ev.pressure > 0 ? ev.pressure : 0.5;
    if (diagOn && type === 'pen') {
      dgS.prN++;
      dgS.prSum += pr;
      dgS.prMax = Math.max(dgS.prMax, pr);
    }
    // 壓力也平滑：Pencil 的壓力一個取樣一個取樣地跳，直接拿來算粗細，筆畫邊緣會一鼓一鼓的
    if (act.s.pr === 2) {
      act.prS = act.prS == null ? pr : act.prS + (pr - act.prS) * 0.3;
      pr = act.prS;
    }
    const q = toPage(cx, cy);
    const p = act.s.p;
    const n = p.length;
    if (n >= 3) {
      const dx = q.x - p[n - 3];
      const dy = q.y - p[n - 2];
      if (dx * dx + dy * dy < (0.7 / V().k) ** 2) return;
    }
    p.push(r1(q.x), r1(q.y), Math.round(pr * 100) / 100);
  }

  // 抬筆：防抖會讓線稍微落後筆尖（快的時候約 2～3 像素），補上最後真正的位置
  function addTail(a) {
    if (!a.f || !a.raw) return;
    const p = a.s.p;
    const n = p.length;
    if (!n) return;
    const q = toPage(a.raw.x, a.raw.y);
    const dx = q.x - p[n - 3];
    const dy = q.y - p[n - 2];
    if (dx * dx + dy * dy < (0.7 / V().k) ** 2) return;
    p.push(r1(q.x), r1(q.y), p[n - 1]);
  }

  const eraseR = () => ERASE_SIZES[ui.eraser.s] / V().k;

  // 橡皮擦從上一個位置掃到 q：物件橡皮擦整條刪除，像素橡皮擦只切掉碰到的部分
  function eraseAt(q) {
    hover = q;
    const a = act.last || q;
    act.last = q;
    const r = eraseR();
    let out;
    let changed = false;
    if (ui.eraser.m === 'object') {
      out = [];
      for (const s of nb.strokes) {
        if (strokeTouched(s, a, q, r)) {
          changed = true;
          markDirtyRect(strokeBounds(s));
        } else {
          out.push(s);
        }
      }
    } else {
      out = [];
      for (const s of nb.strokes) {
        const parts = cutStroke(s, a, q, r);
        if (parts === s) {
          out.push(s);
        } else {
          out.push(...parts);
          changed = true;
          markDirtyRect(strokeBounds(s));
        }
      }
    }
    if (changed) {
      nb.strokes = out;
      act.changed = true;
    }
    scheduleDraw();
  }

  function startAct(e) {
    const q = toPage(e.clientX, e.clientY);
    const common = { pid: e.pointerId, pointerType: e.pointerType, sx: e.clientX, sy: e.clientY };
    const t = tool();
    if (t === 'arrow') {
      hoverSnap = null;
      const sn = snapEnd(q, null);
      const a = {
        id: uid(), type: 'arrow', a1: sn.att, a2: null, x1: r1(sn.x), y1: r1(sn.y), x2: r1(sn.x), y2: r1(sn.y),
        c: INK, t: '', hd: ui.arrowHd, rt: ui.arrowRt, b: 0, la: -Math.PI / 2, dash: 0,
      };
      act = { ...common, kind: 'arrow', a, q0: q, moved: false, left: !sn.att, snapPt: sn.att ? { x: sn.x, y: sn.y } : null };
      drag = { map: new Map(), hide: new Set(), extra: [a] };
      scheduleDraw();
      return;
    }
    if (t === 'select') {
      const get = getter();
      // 先看是不是按在選取物件的控制點：四角、箭頭兩端、箭頭中間
      const cur = selId && nb.items.find((x) => x.id === selId);
      if (cur && !isVis(cur)) {
        const h = handleAt(cur, q, get);
        if (h && h.kind === 'corner' && cur.type !== 'arrow') {
          act = { ...common, kind: 'resize', item: cur, corner: h.i, moved: false };
          return;
        }
        if (h && cur.type === 'arrow' && (h.kind === 'end' || h.kind === 'bend')) {
          act = { ...common, kind: h.kind === 'end' ? 'aend' : 'bend', item: cur, which: h.which, moved: false };
          return;
        }
      }
      const it = hitDiagram(q, get) || cardAt(q.x, q.y);
      if (it && isVis(it)) {
        selId = null;
        act = { ...common, kind: 'move', item: it, ox: it.x, oy: it.y, qx: q.x, qy: q.y, x: it.x, y: it.y, moved: false };
        baseDirty = true;
      } else if (it) {
        const wasSel = selId === it.id;
        selId = it.id;
        act = { ...common, kind: 'drag', item: it, qx: q.x, qy: q.y, moved: false, wasSel };
      } else {
        selId = null;
        act = { ...common, kind: 'pan', vx: V().x, vy: V().y };
      }
      scheduleDraw();
      return;
    }
    if (t === 'lasso') {
      // 按在選取框裡就是拖曳；按在外面就重新圈
      if (lasso && lassoHit(q)) {
        act = { ...common, kind: 'lmove', qx: q.x, qy: q.y, dx: 0, dy: 0, moved: false };
      } else {
        lasso = null;
        act = { ...common, kind: 'lasso', pts: [r1(q.x), r1(q.y)] };
        renderRail();
      }
      scheduleDraw();
      return;
    }
    if (t === 'eraser') {
      act = { ...common, kind: 'erase', before: nb.strokes, changed: false };
      eraseAt(q);
      return;
    }
    const hl = t === 'hl';
    const ts = ui[t];
    act = {
      ...common,
      kind: 'draw',
      // 只有「筆」會隨 Pencil 的力道變粗細；單線筆和螢光筆粗細固定
      s: { t, c: ts.c, w: hl ? HL_SIZES[ts.s] : SK_SIZES[ts.s], pr: t === 'pen' && e.pointerType === 'pen' ? 2 : 0, p: [] },
      // 防抖只給 Pencil 和手指；滑鼠的座標本來就穩
      f: ui.smooth && e.pointerType !== 'mouse' ? makeSmoother() : null,
      prS: null,
      hold: null,       // 停住偵測：最近一次明顯移動的位置
      holdT: 0,
      snapped: null,    // 已校正成哪一種形狀
      rough: null,      // 校正前手畫的那一筆（復原一次回到它）
    };
    act.hist = [{ x: e.clientX, y: e.clientY, t: e.timeStamp }];
    addPoint(e, e.pointerType);
    if (diagOn) diagStrokeStart(e.pointerType);
    inkBegin(act.s);
    probeFrames(e.pointerType);
  }

  function moveAct(e) {
    const v = V();
    if (act.kind === 'draw') {
      if (act.snapped) return;
      const evs = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      for (const ce of evs) addPoint(ce, e.pointerType);
      // 合併事件不一定包含最新的位置，補上這個事件本身（重複的點會被濾掉）
      addPoint(e, e.pointerType);
      // 預測用的歷史：一個事件記一筆
      const h = act.hist;
      h.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
      if (h.length > 8) h.shift();
      dgS.pts += evs.length || 1;
      // 不重畫主畫面：新的線段疊上墨水層，尾巴和預測畫在筆尖小畫布
      if (live) {
        inkAdvance(false);
        live.pred = predictTail(e);
        tipDraw(live.pred);
      }
      // 停住偵測：明顯移動就重新計時
      if (ui.shapeSnap && (!act.hold || Math.hypot(e.clientX - act.hold.x, e.clientY - act.hold.y) > HOLD_MOVE)) {
        const a = act;
        a.hold = { x: e.clientX, y: e.clientY };
        clearTimeout(a.holdT);
        a.holdT = setTimeout(() => snapShape(a), HOLD_MS);
      }
    } else if (act.kind === 'erase') {
      eraseAt(toPage(e.clientX, e.clientY));
    } else if (act.kind === 'lasso') {
      const q = toPage(e.clientX, e.clientY);
      const p = act.pts;
      if (Math.hypot(q.x - p[p.length - 2], q.y - p[p.length - 1]) > 2 / v.k) p.push(r1(q.x), r1(q.y));
      scheduleDraw();
    } else if (act.kind === 'lmove') {
      if (!act.moved && Math.hypot(e.clientX - act.sx, e.clientY - act.sy) <= 4) return;
      const q = toPage(e.clientX, e.clientY);
      // 整數位移：手寫和方塊、時序圖一起移動時才不會差半個像素
      act.dx = Math.round(q.x - act.qx);
      act.dy = Math.round(q.y - act.qy);
      const objs = lassoItems().map((o) => shiftItem(o, act.dx, act.dy));
      if (!act.moved) {
        act.moved = true;
        baseDirty = true;
        if (objs.length) beginDrag(objs);
      } else if (drag) {
        for (const o of objs) drag.map.set(o.id, o);
      }
      scheduleDraw();
    } else if (act.kind === 'move') {
      const q = toPage(e.clientX, e.clientY);
      act.x = act.ox + (q.x - act.qx);
      act.y = act.oy + (q.y - act.qy);
      if (Math.hypot(e.clientX - act.sx, e.clientY - act.sy) > 5) act.moved = true;
      scheduleDraw();
    } else if (act.kind === 'arrow') {
      const q = toPage(e.clientX, e.clientY);
      if (!act.moved && Math.hypot(e.clientX - act.sx, e.clientY - act.sy) <= 4) return;
      act.moved = true;
      const get = getter();
      const a0 = act.a;
      const start = a0.a1 ? get(a0.a1.id) : null;
      // 從方塊拖出去之後才算數，避免一按下就變成自迴圈
      if (start && !act.left) {
        const tol = 6 / v.k;
        if (q.x < start.x - tol || q.x > start.x + start.w + tol || q.y < start.y - tol || q.y > start.y + start.h + tol) act.left = true;
      }
      const p1 = endRaw(a0.a1, a0.x1, a0.y1, get);
      let sn = snapEnd(q, a0.a1 && a0.a1.f ? null : p1);
      const same = sn.att && a0.a1 && sn.att.id === a0.a1.id;
      if (same && (!act.left || !sn.att.f)) sn = { att: null, x: q.x, y: q.y };
      const a = { ...a0, a2: sn.att, x2: r1(sn.x), y2: r1(sn.y) };
      act.a = a;
      drag.extra = [a];
      act.snapPt = sn.att ? { x: sn.x, y: sn.y } : null;
      scheduleDraw();
    } else if (act.kind === 'drag' || act.kind === 'resize' || act.kind === 'aend' || act.kind === 'bend') {
      if (!act.moved && Math.hypot(e.clientX - act.sx, e.clientY - act.sy) <= 4) return;
      if (!act.moved) {
        act.moved = true;
        beginDrag([act.item]);
      }
      const q = toPage(e.clientX, e.clientY);
      const get = getter();
      let o;
      if (act.kind === 'drag') o = movedCopy(act.item, q.x - act.qx, q.y - act.qy);
      else if (act.kind === 'resize') o = resizedCopy(act.item, act.corner, q);
      else if (act.kind === 'aend') o = endMoved(act.item, act.which, q, get);
      else o = bentCopy(act.item, q, get);
      drag.map.set(o.id, o);
      scheduleDraw();
    } else if (act.kind === 'pan') {
      v.x = act.vx - (e.clientX - act.sx) / v.k;
      v.y = act.vy - (e.clientY - act.sy) / v.k;
      viewChanged();
    }
  }

  function endAct(cancelled) {
    const a = act;
    act = null;
    if (a.kind === 'draw') {
      clearTimeout(a.holdT);
      if (!(cancelled && a.pointerType === 'touch') && a.s.p.length) {
        if (!cancelled && !a.snapped) addTail(a);
        inkFinish();
        commitStroke(a.s, a.rough);
      } else {
        inkAbort();
        scheduleDraw();
      }
      if (diagOn) {
        dgS.t1 = performance.now();
        dgLast = dgS;
      }
    } else if (a.kind === 'lasso') {
      if (!cancelled) selectLasso(a.pts);
      renderRail();
      scheduleDraw();
      if (lasso) flash('拖曳框內可以移動；上方按鈕可以拷貝成圖片、複製、刪除；點筆盒的顏色可以改手寫的顏色。', 4000);
    } else if (a.kind === 'lmove') {
      drag = null;
      baseDirty = true;
      if (a.moved && !cancelled && (a.dx || a.dy)) commitLassoMove(a.dx, a.dy);
      scheduleDraw();
    } else if (a.kind === 'erase') {
      if (a.changed) {
        // 底圖在擦的時候已經一塊一塊更新好了，不用整頁重畫
        const now = nb.strokes;
        nb.strokes = a.before;
        nbCommit({ strokes: now }, true);
      }
      scheduleDraw();
    } else if (a.kind === 'move') {
      if (a.moved && !cancelled) {
        const moved = { ...a.item, x: Math.round(a.x), y: Math.round(a.y) };
        const cached = itemImgs.get(a.item);
        if (cached) itemImgs.set(moved, cached);
        nbCommit({ items: nb.items.map((x) => (x === a.item ? moved : x)) });
      } else {
        baseDirty = true;
        scheduleDraw();
        if (!cancelled) openCard(a.item.id);
      }
    } else if (a.kind === 'arrow') {
      drag = null;
      const n = a.a;
      const loop = n.a1 && n.a2 && n.a1.f && n.a1.id === n.a2.id;
      const get = getter();
      const g = arrowGeom(n, get);
      // 沒拖出起點的方塊就放開，不算一條箭頭
      const s1 = n.a1 && get(n.a1.id);
      const inside = !n.a2 && s1 && n.x2 >= s1.x && n.x2 <= s1.x + s1.w && n.y2 >= s1.y && n.y2 <= s1.y + s1.h;
      if (!cancelled && a.moved && !inside && (loop || Math.hypot(g.p2.x - g.p1.x, g.p2.y - g.p1.y) >= 12 / V().k)) {
        commitNewArrow(n);
      } else {
        scheduleDraw();
        // 點一下（沒拖）：幫點到的方塊或箭頭加文字
        if (!cancelled && !a.moved) {
          const hit = hitDiagram(a.q0, getter());
          if (hit) openLabelDialog(hit.id);
        }
      }
    } else if (a.kind === 'drag' || a.kind === 'resize' || a.kind === 'aend' || a.kind === 'bend') {
      const o = drag && drag.map.get(a.item.id);
      drag = null;
      baseDirty = true;
      if (a.moved && o && !cancelled) replaceItems([o]);
      else scheduleDraw();
      // 再點一下已選取的方塊或箭頭：改文字
      if (a.kind === 'drag' && !a.moved && !cancelled && a.wasSel && a.item.type !== 'image') openLabelDialog(a.item.id);
    } else if (a.kind === 'pan') {
      saveUISoon();
    }
  }

  // 第二根手指放下時，取消手指剛開始的動作
  function cancelAct() {
    if (!act) return;
    const a = act;
    act = null;
    if (a.kind === 'erase' && a.changed) nb.strokes = a.before;
    if (a.kind === 'draw') inkAbort();
    drag = null;
    baseDirty = true;
    scheduleDraw();
  }

  function startPan() {
    const pts = touchPts();
    if (!pts.length) {
      pan = null;
      return;
    }
    const two = pts.length >= 2;
    const mid = two ? { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 } : { x: pts[0].x, y: pts[0].y };
    const dist = two ? Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)) : 0;
    pan = { dist, k: V().k, page: toPage(mid.x, mid.y) };
  }

  function updatePan() {
    const pts = touchPts();
    if (!pts.length) return;
    const two = pts.length >= 2;
    const mid = two ? { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 } : { x: pts[0].x, y: pts[0].y };
    let k = pan.k;
    if (two && pan.dist) k = clamp((pan.k * Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)) / pan.dist, SK_MIN_K, SK_MAX_K);
    const r = canvas.getBoundingClientRect();
    const v = V();
    v.k = k;
    v.x = pan.page.x - (mid.x - r.left) / k;
    v.y = pan.page.y - (mid.y - r.top) / k;
    viewChanged();
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    if (!nbReady) return;
    usedSinceLoad = true;
    stageRect = canvas.getBoundingClientRect();   // 寫字中沿用這次量到的位置
    if (e.pointerType === 'pen') dgT.down++;
    if (e.pointerType === 'pen' && !ui.penSeen) {
      ui.penSeen = true;
      ui.penOnly = true;
      saveUI();
      renderRail();
      flash('偵測到 Apple Pencil，已開啟「只用 Pencil 畫圖」：手指改成捲動、縮放，點一下時序圖可以編輯。要關掉請按筆盒最下面的「…」。', 7000);
    }
    // Pencil 下筆一律優先：手掌先碰到螢幕會被當成手指捲動，這裡取消捲動、把畫面退回原位，
    // 正在碰螢幕的手指都當成手掌，直到離開螢幕
    if (e.pointerType === 'pen') {
      if (pan) {
        if (panOrigin) {
          Object.assign(V(), panOrigin);
          viewChanged();
          saveUISoon();
        }
        pan = null;
        panOrigin = null;
      }
      tapCand = null;
      for (const q of cp.values()) if (q.type === 'touch') q.palm = true;
      if (act && act.pointerType === 'touch') cancelAct();
    }
    // 時序圖的「編輯」按鈕優先，任何模式、任何輸入都能點（Pencil 不管手掌有沒有碰著螢幕）
    if (!act && !badgeDown && (e.pointerType === 'pen' || (!pan && !cp.size))) {
      const bid = badgeAt(e.clientX, e.clientY);
      if (bid) {
        badgeDown = { pid: e.pointerId, id: bid };
        try { canvas.setPointerCapture(e.pointerId); } catch { /* 略過 */ }
        scheduleDraw();
        return;
      }
    }
    // 同一個 pointer 又按下，表示上一次的放開事件漏接了
    if (cp.has(e.pointerId)) canvasPointerEnd({ pointerId: e.pointerId, type: 'pointercancel' });
    // 用 Pencil 畫的時候，以及剛抬筆的一小段時間（寫字時手掌常常離開又放回去），手掌或手指的接觸一律忽略
    if (e.pointerType === 'touch' && ((act && act.pointerType === 'pen') || performance.now() - lastPenUp < PALM_MS)) {
      dgT.palm++;
      return;
    }
    try { canvas.setPointerCapture(e.pointerId); } catch { /* 略過 */ }
    cp.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), type: e.pointerType });
    if (e.pointerType === 'touch') {
      const n = touchPts().length;
      tapCand = n === 1 && fingersPan() && !act ? { id: e.pointerId } : null;
      if (fingersPan() || n >= 2) {
        if (act && act.pointerType === 'touch') cancelAct();
        if (!pan) panOrigin = { ...V() };
        startPan();
        return;
      }
    }
    if (pan || act) return;
    startAct(e);
  });

  function onCanvasMove(e) {
    const p = cp.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'mouse' && !badgeDown) {
        const c = badgeAt(e.clientX, e.clientY) ? 'pointer' : canvasCursor();
        if (canvas.style.cursor !== c) canvas.style.cursor = c;
      }
      if (tool() === 'arrow' && e.pointerType !== 'touch') {
        const sn = snapEnd(toPage(e.clientX, e.clientY), null);
        const hs = sn.att ? { x: sn.x, y: sn.y } : null;
        if (JSON.stringify(hs) !== JSON.stringify(hoverSnap)) {
          hoverSnap = hs;
          scheduleDraw();
        }
      }
      if (tool() === 'eraser' && e.pointerType !== 'touch') {
        hover = toPage(e.clientX, e.clientY);
        scheduleDraw();
      }
      return;
    }
    if (e.pointerType === 'mouse' && e.buttons === 0) {
      canvasPointerEnd(e);
      return;
    }
    if (p.palm) return;
    p.x = e.clientX;
    p.y = e.clientY;
    if (tapCand && tapCand.id === e.pointerId && Math.hypot(p.x - p.sx, p.y - p.sy) > 8) tapCand = null;
    if (pan && p.type === 'touch') {
      updatePan();
      return;
    }
    if (act && act.pid === e.pointerId) moveAct(e);
  }

  canvas.addEventListener('pointermove', (e) => {
    if (!diagOn) {
      onCanvasMove(e);
      return;
    }
    const drawing = act && act.kind === 'draw' && act.pid === e.pointerId;
    const t0 = performance.now();
    onCanvasMove(e);
    if (drawing) diagMove(e, t0, performance.now());
  });

  // iPad 的「隨手寫」（Scribble）會把 Pencil 的筆畫當成可能的文字輸入攔走，pointer 事件就漏掉或延後；
  // touch-action: none 擋不住，要在 touchmove 上 preventDefault（而且不能是 passive）才行。
  // 只擋 touchmove：擋 touchstart、touchend 會連點一下的 click 一起擋掉
  const stopTouchDefault = (e) => {
    if (e.cancelable) {
      e.preventDefault();
      dgT.touchPd++;
    }
  };
  for (const el of [canvas, wave]) el.addEventListener('touchmove', stopTouchDefault, { passive: false });

  function canvasPointerEnd(e) {
    if (badgeDown && badgeDown.pid === e.pointerId) {
      const b = badgeDown;
      badgeDown = null;
      scheduleDraw();
      if (e.type === 'pointerup' && badgeAt(e.clientX, e.clientY) === b.id) openCard(b.id);
      return;
    }
    const p = cp.get(e.pointerId);
    if (!p) return;
    cp.delete(e.pointerId);
    if (p.type === 'pen') lastPenUp = performance.now();
    if (p.palm) return;
    const cancelled = e.type === 'pointercancel' || e.type === 'lostpointercapture';
    if (p.type === 'pen') {
      if (cancelled) dgT.cancel++;
      else dgT.up++;
    }
    if (act && act.pid === e.pointerId) {
      endAct(cancelled);
      return;
    }
    if (p.type === 'touch' && pan) {
      const isTap = tapCand && tapCand.id === e.pointerId && !cancelled && performance.now() - p.t < 500;
      tapCand = null;
      const left = touchPts().length;
      if (left && (fingersPan() || left >= 2)) startPan();
      else {
        pan = null;
        panOrigin = null;
        saveUISoon();
      }
      if (isTap) {
        const q = toPage(p.x, p.y);
        const hit = tool() === 'arrow' ? hitDiagram(q, getter()) : null;
        const it = hit ? null : itemAt(q.x, q.y);
        if (hit) openLabelDialog(hit.id);
        else if (it) openCard(it.id);
      }
    }
  }
  canvas.addEventListener('pointerup', canvasPointerEnd);
  canvas.addEventListener('pointercancel', canvasPointerEnd);
  canvas.addEventListener('lostpointercapture', canvasPointerEnd);
  canvas.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'touch' && hover && !act) {
      hover = null;
      scheduleDraw();
    }
  });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const v = V();
    if (e.ctrlKey || e.metaKey) {
      const q = toPage(e.clientX, e.clientY);
      const r = canvas.getBoundingClientRect();
      v.k = clamp(v.k * Math.exp(-e.deltaY * 0.0025), SK_MIN_K, SK_MAX_K);
      v.x = q.x - (e.clientX - r.left) / v.k;
      v.y = q.y - (e.clientY - r.top) / v.k;
    } else {
      v.x += (e.shiftKey ? e.deltaY : e.deltaX) / v.k;
      v.y += (e.shiftKey ? 0 : e.deltaY) / v.k;
    }
    viewChanged();
    saveUISoon();
  }, { passive: false });

  // iOS Safari 的捏合手勢事件：擋掉整頁縮放
  document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });

  // =====================================================================
  //  筆記：工具列與選單
  // =====================================================================
  // 依目前狀態更新頂部工具列、筆盒、浮動按鈕
  function renderRail() {
    document.body.classList.toggle('markup', ui.mode === 'draw');
    $('#markupBtn').classList.toggle('active', ui.mode === 'draw');
    $('#arrowBtn').classList.toggle('active', ui.mode === 'arrow');
    // 筆盒：每支筆的筆尖畫成它自己的顏色
    document.querySelectorAll('[data-sk-tool]').forEach((b) => {
      const k = b.dataset.skTool;
      b.classList.toggle('active', k === ui.skTool);
      if (ui[k] && ui[k].c) b.style.setProperty('--tip', ui[k].c);
    });
    // 橡皮擦沒有顏色；套索有選到手寫時，顏色用來改選取的手寫
    const lassoColor = ui.skTool === 'lasso' && lasso && lasso.strokes.size > 0;
    const ts = ui.skTool === 'eraser' || ui.skTool === 'lasso' ? null : ui[ui.skTool];
    $('.pal-colors').classList.toggle('dim', !ts && !lassoColor);
    const preset = ts && SK_COLORS.includes(ts.c);
    document.querySelectorAll('[data-sk-color]').forEach((b) => b.classList.toggle('on', !!ts && b.dataset.skColor === ts.c));
    const wheel = $('#skWheel');
    wheel.classList.toggle('on', !!ts && !preset);
    if (ts) {
      wheel.querySelector('i').style.background = ts.c;
      wheel.querySelector('input').value = ts.c;
    }
    const noUndo = !nbHistory.length;
    $('#skUndo').disabled = noUndo;
    $('#undoTop').disabled = noUndo;
    $('#skRedo').disabled = !nbFuture.length;
    $('#gridBtn').classList.toggle('off', !ui.grid);
    zoomBtn.textContent = `${Math.round(V().k * 100)}%`;
    canvas.style.cursor = canvasCursor();
    $('#nbTitle').textContent = nb.title || '未命名筆記';
    document.title = galleryOpen ? '所有白板 – TimingPad' : `${nb.title || '未命名筆記'} – TimingPad`;
  }

  function canvasCursor() {
    const t = tool();
    return t === 'eraser' ? 'none' : t === 'select' || t === 'lasso' ? 'default' : 'crosshair';
  }

  // 模式：'draw' 畫圖｜'select' 選取、移動｜'arrow' 畫箭頭（箭頭工具還沒啟用）
  function setMode(m) {
    if (ui.mode === m) return;
    ui.mode = m;
    lasso = null;
    hover = null;
    hoverSnap = null;
    if (m !== 'select') selId = null;
    saveUI();
    renderRail();
    scheduleDraw();
    flash(notebookHint(), 4000);
  }

  // 點筆盒裡的筆：沒選中就選它；已經選中再點一下，跳出粗細（橡皮擦是種類與大小）選單，跟無邊記一樣
  function tapSkTool(b) {
    const t = b.dataset.skTool;
    if (ui.mode === 'draw' && ui.skTool === t && t !== 'lasso') openToolPop(b);
    else {
      closePop();
      setSkTool(t);
    }
  }

  const TOOL_NAME = { pen: '筆', mono: '單線筆', hl: '螢光筆', eraser: '橡皮擦', lasso: '套索' };

  function luminance(hex) {
    const n = parseInt(hex.slice(1), 16);
    return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  }

  function openToolPop(anchor) {
    const t = anchor.dataset.skTool;
    showPop(anchor, (root) => {
      root.classList.add('toolpop');
      if (t === 'eraser') {
        const seg = document.createElement('div');
        seg.className = 'tp-seg';
        for (const [m, label] of [['pixel', '像素橡皮擦'], ['object', '物件橡皮擦']]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.dataset.m = m;
          b.classList.toggle('on', ui.eraser.m === m);
          b.addEventListener('click', () => {
            ui.eraser.m = m;
            seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
            saveUI();
            updateHint();
          });
          seg.append(b);
        }
        root.append(seg);
      } else {
        const h = document.createElement('div');
        h.className = 'tp-title';
        h.textContent = `${TOOL_NAME[t]}的粗細`;
        root.append(h);
      }
      const row = document.createElement('div');
      row.className = 'tp-sizes';
      const cur = ui[t];
      for (let i = 0; i < 5; i++) {
        const b = document.createElement('button');
        b.type = 'button';
        b.classList.toggle('on', cur.s === i);
        b.setAttribute('aria-label', `大小 ${i + 1}`);
        const d = t === 'eraser' ? 10 + i * 6 : t === 'hl' ? Math.round(HL_SIZES[i] * 0.75) : Math.round(2 + SK_SIZES[i] * 2.6);
        // 深色的筆在深色選單上看不見：沒選中的改用淺灰，選中的（白底）才用筆的顏色
        const dark = t !== 'eraser' && luminance(cur.c) < 0.35;
        b.innerHTML = t === 'eraser'
          ? `<i class="ring" style="width:${d}px;height:${d}px"></i>`
          : `<i class="dot" style="width:${d}px;height:${d}px;--dc:${dark ? '#e5e5ea' : cur.c};--lc:${cur.c}` +
            `${t === 'hl' ? ';opacity:.6' : ''}"></i>`;
        b.addEventListener('click', () => {
          cur.s = i;
          row.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
          saveUI();
          renderRail();
          scheduleDraw();
        });
        row.append(b);
      }
      root.append(row);
    });
  }

  // 選工具時順便打開畫筆
  // 橡皮擦用完自動換回上一支筆：選了橡皮擦以後，畫布上沒有手指、Pencil 碰著，也沒開選單，
  // 超過 ERASER_BACK_MS 就換回去。擦的時候、捲動或縮放時、開著橡皮擦的選單時都不算
  const ERASER_BACK_MS = 1000;
  let ebPrev = 'pen';
  let ebTimer = 0;
  const ebDown = new Set();

  function ebArm() {
    clearTimeout(ebTimer);
    if (!ui.eraserBack || ui.mode !== 'draw' || ui.skTool !== 'eraser') return;
    ebTimer = setTimeout(ebFire, ERASER_BACK_MS);
  }

  function ebFire() {
    if (!ui.eraserBack || ui.mode !== 'draw' || ui.skTool !== 'eraser') return;
    if (act || ebDown.size || !pop.hidden || galleryOpen || isEditing() || mmOpen()) {
      ebArm();
      return;
    }
    const t = ebPrev;
    setSkTool(t);
    flash(`已換回${TOOL_NAME[t]}`, 1500);
  }

  canvas.addEventListener('pointerdown', (e) => {
    ebDown.add(e.pointerId);
    clearTimeout(ebTimer);
  }, true);
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, (e) => {
      if (!ebDown.delete(e.pointerId)) return;
      if (!ebDown.size) ebArm();
    }, true);
  }

  function setSkTool(t) {
    if (t === 'eraser' && ui.skTool !== 'eraser') ebPrev = ['pen', 'mono', 'hl', 'lasso'].includes(ui.skTool) ? ui.skTool : 'pen';
    if (t !== ui.skTool || ui.mode !== 'draw') lasso = null;
    ui.skTool = t;
    if (t !== 'eraser') hover = null;
    ui.mode = 'draw';
    selId = null;
    saveUI();
    renderRail();
    updateHint();
    scheduleDraw();
    if (t === 'eraser') ebArm();
    else clearTimeout(ebTimer);
  }

  // 改目前這支筆的顏色或粗細；選到橡皮擦時改回筆
  function setToolStyle(key, value) {
    if (key === 'c' && ui.mode === 'draw' && ui.skTool === 'lasso' && lasso && lasso.strokes.size) {
      recolorLasso(value);
      return;
    }
    if (ui.skTool === 'eraser' || ui.skTool === 'lasso' || !ui[ui.skTool]) {
      ui.skTool = 'pen';
      lasso = null;
    }
    ui[ui.skTool][key] = value;
    ui.mode = 'draw';
    selId = null;
    saveUI();
    renderRail();
  }

  // ---------- 彈出選單 ----------
  const pop = $('#pop');
  let popAnchor = null;

  // items：[{ label, run, cls, sw（開關狀態）, keep（點了不關閉） }]；note：選單底部的說明文字
  function openPop(anchor, items, note) {
    showPop(anchor, (root) => fillPop(root, items, note));
  }

  // 通用彈出框：build(root) 負責放內容
  function showPop(anchor, build) {
    if (popAnchor === anchor) {
      closePop();
      return;
    }
    popAnchor = anchor;
    pop.innerHTML = '';
    pop.className = 'pop';
    build(pop);
    pop.hidden = false;
    placePop(anchor);
  }

  function fillPop(root, items, note) {
    const pop = root;
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button';
      if (it.cls) b.className = it.cls;
      b.innerHTML = `<span>${esc(it.label)}</span>` +
        (typeof it.sw === 'boolean' ? `<span class="switch${it.sw ? ' on' : ''}"></span>` : '');
      b.addEventListener('click', () => {
        if (!it.keep) closePop();
        it.run(b);
      });
      pop.append(b);
    }
    if (note) {
      const d = document.createElement('div');
      d.className = 'note';
      d.textContent = note;
      pop.append(d);
    }
  }

  // 位置：工具列按鈕往下開；畫面下半部的按鈕往上開；筆盒往左開
  function placePop(anchor) {
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let x;
    let y;
    if (anchor.closest('#palette')) {
      x = r.left - pw - 14;
      y = r.top + r.height / 2 - ph / 2;
    } else if (r.top > vh / 2) {
      x = r.left + r.width / 2 - pw / 2;
      y = r.top - ph - 10;
    } else {
      x = r.left + r.width / 2 - pw / 2;
      y = r.bottom + 8;
    }
    pop.style.left = `${clamp(x, 8, vw - pw - 8)}px`;
    pop.style.top = `${clamp(y, 8, vh - ph - 8)}px`;
  }

  function closePop() {
    pop.hidden = true;
    popAnchor = null;
  }

  // 點選單以外的地方就關閉（點開它的那顆按鈕交給按鈕自己處理）
  document.addEventListener('pointerdown', (e) => {
    if (pop.hidden) return;
    if (pop.contains(e.target) || (popAnchor && popAnchor.contains(e.target))) return;
    closePop();
  }, true);
  window.addEventListener('resize', closePop);

  function openShareMenu(anchor) {
    openPop(anchor, [
      { label: '拷貝整頁圖片（貼給 Claude）', run: copyPageImage },
      { label: '複製圖的文字（貼給 Claude）', run: copyDiagramText },
      { label: '整頁匯出 PNG', run: guarded(exportPagePNG) },
      { label: '儲存筆記檔', run: guarded(saveNotebookFile) },
      { label: '加入筆記檔到這本白板', run: () => mergeInput.click() },
      { label: '開啟筆記檔（開成新的白板）', run: () => fileInput.click() },
    ], '「複製圖的文字」寫出方塊、連線與心智圖，Claude 不用辨識圖片；時序圖在編輯器裡按「複製文字」。');
  }

  function openZoomMenu(anchor) {
    openPop(anchor, [
      { label: '縮放到看得見全部', run: fitView },
      { label: '50%', run: () => setZoom(0.5) },
      { label: '100%', run: () => setZoom(1) },
      { label: '200%', run: () => setZoom(2) },
    ]);
  }

  function openMoreMenu(anchor) {
    const items = () => [
      {
        label: '只用 Pencil 畫圖',
        sw: ui.penOnly,
        keep: true,
        run: (b) => {
          ui.penOnly = !ui.penOnly;
          saveUI();
          b.querySelector('.switch').classList.toggle('on', ui.penOnly);
        },
      },
      {
        label: '橡皮擦用完自動換回上一支筆（約 1 秒）',
        sw: ui.eraserBack,
        keep: true,
        run: (b) => {
          ui.eraserBack = !ui.eraserBack;
          saveUI();
          b.querySelector('.switch').classList.toggle('on', ui.eraserBack);
          if (ui.eraserBack) ebArm();
          else clearTimeout(ebTimer);
        },
      },
      {
        label: '畫完停住校正形狀（直線、方框、圓、星形…）',
        sw: ui.shapeSnap,
        keep: true,
        run: (b) => {
          ui.shapeSnap = !ui.shapeSnap;
          saveUI();
          b.querySelector('.switch').classList.toggle('on', ui.shapeSnap);
        },
      },
      {
        label: '手寫防抖（濾掉筆跡的細小抖動）',
        sw: ui.smooth,
        keep: true,
        run: (b) => {
          ui.smooth = !ui.smooth;
          saveUI();
          b.querySelector('.switch').classList.toggle('on', ui.smooth);
        },
      },
      {
        label: '筆尖預測（墨水更貼近筆尖）',
        sw: ui.predict,
        keep: true,
        run: (b) => {
          ui.predict = !ui.predict;
          saveUI();
          b.querySelector('.switch').classList.toggle('on', ui.predict);
        },
      },
      {
        label: '效能診斷',
        sw: diagOn,
        keep: true,
        run: (b) => {
          setDiag(!diagOn);
          b.querySelector('.switch').classList.toggle('on', diagOn);
        },
      },
      { label: '關閉畫筆（選取、移動）', run: () => setMode('select') },
    ];
    openPop(anchor, items(), `開啟「只用 Pencil 畫圖」後，手指只用來捲動、縮放與點開時序圖。版本 v${APP_VERSION}`);
  }

  // 存不了多本白板的瀏覽器：新筆記就是清空這一本
  function clearNotebook() {
    if (!nb.strokes.length && !nb.items.length && !nb.title) return;
    if (!confirm('開一份新筆記？目前的筆記會被清空（可以按復原找回來）。要保留的話，先用分享圖示的「儲存筆記檔」備份。')) return;
    nbCommit({ strokes: [], items: [] });
    nb.title = '';
    nbSaveSoon();
    fitView();
    renderRail();
  }

  function openCard(id) {
    const it = nb.items.find((x) => x.id === id);
    if (it && it.type === 'mindmap') openMind(id);
    else openEditor(id);
  }

  const insertTiming = () => insertCard({ id: uid(), type: 'timing', x: 0, y: 0, doc: blankDoc() });
  const insertMind = () => insertCard({ id: uid(), type: 'mindmap', x: 0, y: 0, doc: mmBlank() });

  // 在畫面中間放一張新卡片（時序圖或心智圖），打開編輯器
  function insertCard(probe) {
    const e = itemVisual(probe);
    const v = V();
    const cx = v.x + cssW / v.k / 2;
    const cy = v.y + cssH / v.k / 2;
    const x = Math.round(Math.max(v.x + 20 / v.k, cx - e.w / 2));
    let y = Math.round(Math.max(v.y + 20 / v.k, cy - e.h / 2));
    // 跟既有的時序圖重疊就往下挪，直到找到空位
    for (let guard = 0; guard < 200; guard++) {
      const hitItem = nb.items.find((it) => {
        const ib = itemBox(it);
        return x < ib.x1 && x + e.w > ib.x0 && y < ib.y1 && y + e.h > ib.y0;
      });
      if (!hitItem) break;
      y = Math.round(itemBox(hitItem).y1 + 24);
    }
    const item = { ...probe, x, y };
    itemImgs.set(item, e);
    nbCommit({ items: nb.items.concat([item]) });
    // 新卡片若在畫面外，捲過去讓它看得到
    if (y + e.h > v.y + cssH / v.k) {
      v.y = Math.min(y + e.h + 20 / v.k - cssH / v.k, y - 20 / v.k);
      viewChanged();
      saveUISoon();
    }
    openCard(item.id);
  }

  const nbBase = () => safeName(nb.title, 'TimingPad筆記');

  function saveNotebookFile() {
    const blob = new Blob([JSON.stringify(nbData())], { type: 'application/json' });
    return saveBlob(blob, `${nbBase()}.timingpad.json`);
  }

  // only：只畫套索選到的東西（{ strokes, ids }），外框也只算選到的
  async function renderPageBlob(only) {
    const b = only ? lassoBounds() : contentBounds();
    if (!b) throw new Error('筆記還是空的');
    const pick = (it) => !only || only.ids.has(it.id) ||
      (it.type === 'arrow' && it.a1 && it.a2 && only.ids.has(it.a1.id) && only.ids.has(it.a2.id));
    await Promise.all(nb.items.map((it) => (isVis(it) ? itemVisual(it).promise
      : it.type === 'image' ? imageEntry(it.src).promise : null)));
    const pad = 30;
    const w = b.x1 - b.x0 + pad * 2;
    const h = b.y1 - b.y0 + pad * 2;
    const scale = Math.min(2, Math.sqrt(16e6 / (w * h)));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(w * scale));
    c.height = Math.max(1, Math.ceil(h * scale));
    const g = c.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, c.width, c.height);
    g.setTransform(scale, 0, 0, scale, (pad - b.x0) * scale, (pad - b.y0) * scale);
    for (const it of nb.items) {
      if (!pick(it)) continue;
      if (isVis(it)) paintItem(g, it, it.x, it.y, 1, false);
      else if (it.type === 'image') paintImage(g, it);
    }
    paintDiagram(g, getter(), pick, null);
    for (const s of nb.strokes) if (!only || only.strokes.has(s)) paintStroke(g, s);
    return canvasToBlob(c);
  }

  async function exportPagePNG() {
    await saveBlob(await renderPageBlob(), `${nbBase()}.png`);
  }

  // 拷貝成圖片，直接貼到 Claude 的對話框
  function copyPageImage(only) {
    if (only && !only.strokes) only = null;   // 從選單呼叫時會帶進點擊事件
    if (!only && !contentBounds()) {
      alert('筆記還是空的。');
      return;
    }
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
      alert('這個瀏覽器不支援拷貝圖片，請改用「整頁匯出 PNG」。');
      return;
    }
    // Safari 要在點擊當下就呼叫 clipboard.write，所以把產生圖片的 Promise 直接交給 ClipboardItem
    navigator.clipboard.write([new ClipboardItem({ 'image/png': renderPageBlob(only) })])
      .then(() => flash(only ? '已拷貝選取範圍的圖片，可以直接貼到 Claude 的對話框。' : '已拷貝整頁圖片，可以直接貼到 Claude 的對話框。'))
      .catch((err) => alert(`拷貝失敗：${err && err.message ? err.message : err}`));
  }

  // 點標題：改名，以及開檔、存檔
  function openMenu() {
    const applyTitle = (root) => {
      const t = root.querySelector('#nbTitleInput').value.trim();
      if (t !== nb.title) {
        // 改名也算一步，復原時依序退回
        pushNbHistory({ strokes: nb.strokes, items: nb.items, title: nb.title });
        nb.title = t;
        nbChanged();
      }
    };
    openDialog({
      title: '筆記',
      html: `<div class="field"><label for="nbTitleInput">標題</label>
          <input id="nbTitleInput" type="text" value="${esc(nb.title)}" placeholder="未命名筆記" autocomplete="off"></div>
        <div class="menu-list">
          <button type="button" data-m="save">儲存筆記檔（.timingpad.json）</button>
          <button type="button" data-m="merge">加入筆記檔到這本白板</button>
          <button type="button" data-m="open">開啟筆記檔（開成新的白板）</button>
        </div>
        <div class="muted small">筆記會自動存在這台裝置的瀏覽器裡；要備份或換裝置請用「儲存筆記檔」。<br>TimingPad v${APP_VERSION}</div>`,
      init: (root) => {
        root.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => {
          applyTitle(root);
          closeDialog();
          const m = b.dataset.m;
          if (m === 'save') guarded(saveNotebookFile)();
          else if (m === 'merge') mergeInput.click();
          else if (m === 'open') fileInput.click();
        }));
      },
      focus: '#nbTitleInput',
      actions: [{ label: '完成', primary: true, cls: 'primary', run: (root) => applyTitle(root) }],
    });
  }

  fileInput.addEventListener('change', async () => {
    const f = fileInput.files[0];
    fileInput.value = '';
    if (!f) return;
    try {
      const loaded = normalizeNotebook(JSON.parse(await f.text()));
      if (useIdb) {
        // 開成一本新的白板，不蓋掉目前這本
        const name = f.name.replace(/(\.timingpad)?\.json$/i, '');
        await newBoard({ title: loaded.title || name, strokes: loaded.strokes, items: loaded.items });
        if (boardId) flash('已開成一本新的白板。');
        return;
      }
      nbCommit({ strokes: loaded.strokes, items: loaded.items });
      nb.title = loaded.title;
      renderRail();
      nbSaveSoon();
      fitView();
    } catch (err) {
      alert(`無法開啟這個檔案：${err.message}`);
    }
  });

  // 把存在「檔案」裡的筆記檔加進目前這本白板（不開新白板）：
  // 內容放在畫面中間，多個檔案由左到右排開；加進來的東西用套索選好，可以直接拖到想要的位置；
  // 全部算一步，復原一次就拿掉
  async function mergeNotebookFiles(files) {
    if (!nbReady || galleryOpen) return;
    const parts = [];
    for (const f of files) {
      try {
        let raw;
        try {
          raw = JSON.parse(await f.text());
        } catch {
          throw new Error('不是 TimingPad 的筆記檔');
        }
        const loaded = normalizeNotebook(raw);
        // 重新編號，避免跟這本白板原有的項目撞號（例如同一個檔案加兩次）；箭頭黏著的對象跟著換
        const idMap = new Map(loaded.items.map((it) => [it.id, uid()]));
        const items = loaded.items.map((it) => {
          const n = { ...it, id: idMap.get(it.id) };
          if (it.type === 'arrow') {
            if (it.a1) n.a1 = { ...it.a1, id: idMap.get(it.a1.id) };
            if (it.a2) n.a2 = { ...it.a2, id: idMap.get(it.a2.id) };
          }
          return n;
        });
        const m = new Map(items.map((it) => [it.id, it]));
        const get = (id) => m.get(id);
        let b = null;
        const add = (r) => {
          b = b ? { x0: Math.min(b.x0, r.x0), y0: Math.min(b.y0, r.y0), x1: Math.max(b.x1, r.x1), y1: Math.max(b.y1, r.y1) } : { ...r };
        };
        for (const s of loaded.strokes) add(strokeBounds(s));
        for (const it of items) add(itemBox(it, get));
        if (!b) {
          alert(`${f.name}：這個筆記檔是空的。`);
          continue;
        }
        parts.push({ strokes: loaded.strokes, items, b });
      } catch (err) {
        alert(`${f.name}：無法加入（${err && err.message ? err.message : err}）`);
      }
    }
    if (!parts.length) return;
    const GAP = 60;
    const totalW = parts.reduce((w, p) => w + (p.b.x1 - p.b.x0), 0) + GAP * (parts.length - 1);
    const maxH = Math.max(...parts.map((p) => p.b.y1 - p.b.y0));
    const v = V();
    const cx = v.x + cssW / v.k / 2;
    const cy = v.y + cssH / v.k / 2;
    let x = cx - totalW / 2;
    const y = cy - maxH / 2;
    const strokes = [];
    const items = [];
    for (const p of parts) {
      const dx = Math.round(x - p.b.x0);
      const dy = Math.round(y - p.b.y0);
      for (const s of p.strokes) strokes.push(shiftStroke(s, dx, dy));
      for (const it of p.items) items.push(shiftItem(it, dx, dy));
      x += p.b.x1 - p.b.x0 + GAP;
    }
    if (ui.mode !== 'draw' || ui.skTool !== 'lasso') setSkTool('lasso');
    nbCommit({ strokes: nb.strokes.concat(strokes), items: nb.items.concat(items) });
    lasso = { strokes: new Set(strokes), ids: new Set(items.map((it) => it.id)) };
    // 加進來的東西比畫面大：以畫面中心縮小到看得見全部
    const pad = 30;
    const k = clamp(Math.min(cssW / (totalW + pad * 2), cssH / (maxH + pad * 2)), SK_MIN_K, 2);
    if (k < v.k) {
      v.k = k;
      v.x = cx - cssW / k / 2;
      v.y = cy - cssH / k / 2;
      viewChanged();
      saveUI();
    }
    renderRail();
    scheduleDraw();
    flash(`已加入${files.length > 1 ? ` ${parts.length} 個筆記檔` : '筆記檔'}，用套索選好了，可以直接拖到想要的位置；按「復原」可以拿掉。`, 6000);
  }

  mergeInput.addEventListener('change', () => {
    const files = [...mergeInput.files];
    mergeInput.value = '';
    if (files.length) mergeNotebookFiles(files);
  });

  function buildRail() {
    // 五個預設色，加上最後一格自選色（點了叫出系統的調色盤）
    $('#skColors').innerHTML = SK_COLORS.map((c) => `<button type="button" class="sw" data-sk-color="${c}" ` +
      `style="background:${c}" aria-label="顏色 ${c}"></button>`).join('') +
      '<label class="sw wheel" id="skWheel" title="自選顏色"><i></i>' +
      '<input type="color" aria-label="自選顏色"></label>';
    document.querySelectorAll('[data-sk-tool]').forEach((b) => b.addEventListener('click', () => tapSkTool(b)));
    document.querySelectorAll('[data-sk-color]').forEach((b) => b.addEventListener('click', () => {
      setToolStyle('c', b.dataset.skColor);
    }));
    $('#skWheel input').addEventListener('input', (e) => {
      if (HEX.test(e.target.value)) setToolStyle('c', e.target.value.toLowerCase());
    });
    $('#skUndo').addEventListener('click', nbUndo);
    $('#skRedo').addEventListener('click', nbRedo);
    $('#undoTop').addEventListener('click', nbUndo);
    $('#palMore').addEventListener('click', (e) => openMoreMenu(e.currentTarget));
    $('#markupBtn').addEventListener('click', () => setMode(ui.mode === 'draw' ? 'select' : 'draw'));
    $('#addTiming').addEventListener('click', insertTiming);
    $('#addMind').addEventListener('click', insertMind);
    $('#addImage').addEventListener('click', (e) => openImageMenu(e.currentTarget));
    $('#addShape').addEventListener('click', (e) => openShapeGallery(e.currentTarget));
    $('#addSticky').addEventListener('click', () => insertShape('sticky'));
    $('#arrowBtn').addEventListener('click', () => setMode(ui.mode === 'arrow' ? 'select' : 'arrow'));
    $('#titleBtn').addEventListener('click', openMenu);
    $('#shareBtn').addEventListener('click', (e) => openShareMenu(e.currentTarget));
    $('#newBtn').addEventListener('click', () => newBoard());
    $('#backBtn').addEventListener('click', () => showGallery());
    zoomBtn.addEventListener('click', (e) => openZoomMenu(e.currentTarget));
    $('#fitBtn').addEventListener('click', fitView);
    $('#gridBtn').addEventListener('click', () => {
      ui.grid = !ui.grid;
      saveUI();
      renderRail();
      baseDirty = true;   // 格點畫在底圖上
      scheduleDraw();
    });
  }

  // =====================================================================
  //  鍵盤
  // =====================================================================
  document.addEventListener('keydown', (e) => {
    if (dlg.open) return;
    if (e.target && e.target.matches && e.target.matches('input, textarea, select')) return;
    if (galleryOpen) {
      if (e.key === 'Escape') {
        if (!pop.hidden) closePop();
        else if (gSelecting) {
          gSelecting = false;
          gPicked.clear();
          renderGallery();
        }
      }
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 's') {
      e.preventDefault();
      guarded(saveNotebookFile)();
      return;
    }
    if (mmOpen()) {
      mindKey(e);
      return;
    }
    if (isEditing()) {
      if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if (mod && k === 'y') { e.preventDefault(); redo(); return; }
      if (k === 'escape') { if (segSel) clearSeg(); else closeEditor(); return; }
      if (mod || e.altKey) return;
      const tools = { t: 'toggle', 1: '1', 0: '0', z: 'z', x: 'x' };
      if (tools[k]) { setTool(tools[k]); return; }
      if (k === 'delete' && ui.sel) {
        e.preventDefault();
        commit(() => removeSig(ui.sel));
      }
      return;
    }
    // 用快捷鍵時，拿掉工具列按鈕被點過後留下的焦點框
    const ae = document.activeElement;
    if (ae && ae.tagName === 'BUTTON' && !['Enter', ' ', 'Tab'].includes(e.key)) ae.blur();
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) nbRedo(); else nbUndo(); return; }
    if (mod && k === 'y') { e.preventDefault(); nbRedo(); return; }
    if (mod || e.altKey) return;
    if (k === 'escape') {
      closePop();
      if (selId) { selId = null; scheduleDraw(); }
      clearLasso();
      return;
    }
    if ((k === 'delete' || k === 'backspace') && lasso && tool() === 'lasso') {
      e.preventDefault();
      deleteLasso();
      return;
    }
    if ((k === 'delete' || k === 'backspace') && selId && tool() === 'select') {
      e.preventDefault();
      deleteSelected();
      return;
    }
    if (k === 'v') { setMode('select'); return; }
    if (k === 'a') { setMode(ui.mode === 'arrow' ? 'select' : 'arrow'); return; }
    const skTools = { p: 'pen', m: 'mono', h: 'hl', e: 'eraser', l: 'lasso' };
    if (skTools[k]) setSkTool(skTools[k]);
  });

  // =====================================================================
  //  啟動
  // =====================================================================
  loadUI();
  buildRail();
  renderRail();
  updateHint();
  if (firstRun) flash(notebookHint(), 9000);
  new ResizeObserver(resizeStage).observe(stage);
  // 上次停在首頁就先蓋上首頁，免得先閃一下空白的白板
  if (ui.screen === 'gallery') document.body.classList.add('gallery');
  const nbLoaded = loadNotebook().then(async (migrated) => {
    if (useIdb && !boardId) {
      // 回到上次的地方：首頁，或上次打開的那本白板（沒有就開最近改過的那本）
      const recent = [...boards].sort((a, b) => b.updated - a.updated)[0];
      const want = migrated ? boards.find((b) => b.id === migrated)
        : ui.screen === 'gallery' ? null
          : boards.find((b) => b.id === ui.boardId) || recent;
      if (!want || !(await openBoard(want.id, want.id === migrated || want.id === ui.boardId))) await showGallery();
    } else {
      document.body.classList.remove('gallery');
    }
    baseDirty = true;
    scheduleDraw();
    renderRail();
  });

  const flushSave = () => {
    if (isEditing()) syncEditor();
    if (mmOpen()) mmSync();
    nbSaveNow();
    saveUI();
    if (thumbDirty && boardId) saveThumb();
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });
  window.addEventListener('pagehide', () => {
    flushSave();
    commitDeletes();
  });

  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  // 本機開發時預設不註冊 service worker，避免看到舊快取；網址加 ?sw=1 可強制註冊
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    const dev = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && !/[?&]sw=1\b/.test(location.search);
    if (!dev) {
      const hadController = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.register('sw.js').catch(() => {});
      // 新版下載好、新的 service worker 接手：還沒動過筆記就直接重新載入換成新版，已經在用就只提示
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) return;
        let recent = false;
        try {
          recent = Date.now() - Number(sessionStorage.getItem('tp-reloaded') || 0) < 15000;
        } catch { /* 略過 */ }
        if (!usedSinceLoad && !isEditing() && !mmOpen() && !recent) {
          try {
            sessionStorage.setItem('tp-reloaded', String(Date.now()));
          } catch { /* 略過 */ }
          nbLoaded.then(() => location.reload());
        } else {
          flash('已下載新版，把 App 關掉再開一次就會更新。', 8000);
        }
      });
    }
  }

  // 給除錯與測試用
  window.TimingPad = {
    nb,
    ui,
    recognizeShape,
    get doc() { return doc; },
    openEditor,
    closeEditor,
    waveDromText,
    buildExport,
    normalizeNotebook,
    renderPageBlob,
    get selId() { return selId; },
    get lasso() { return lasso; },
    get nbReady() { return nbReady; },
    get useIdb() { return useIdb; },
    nbLoaded,
    saveNow: nbSaveNow,
    paintStroke,
    setDiag,
    diagText,
    get live() { return live; },
    get inkStale() { return inkStale; },
    get inkBox() { return inkBox; },
    get frameMs() { return frameMs; },
    set frameMs(v) { frameMs = v; },
    insertShape,
    diagramText,
    setMode,
    get boards() { return boards; },
    get boardId() { return boardId; },
    get galleryOpen() { return galleryOpen; },
    showGallery,
    openBoard,
    newBoard,
    renameBoard,
    duplicateBoards,
    deleteBoards,
    undoDelete,
    commitDeletes,
    makeThumb,
    fmtWhen,
  };
})();
