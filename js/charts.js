/* SVG-графики без внешних библиотек. */

import { esc, fmt } from "./utils.js";

const C = { grid: "#26334f", text: "#8fa0bf", accent: "#4d8dff" };

export function sparkline(values, color = C.accent, height = 34) {
  const vals = values.map((v) => Number(v) || 0);
  if (vals.length < 2) return `<svg viewBox="0 0 120 ${height}"></svg>`;
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * 118 + 1},${height - 3 - ((v - min) / span) * (height - 8)}`).join(" ");
  return `<svg viewBox="0 0 120 ${height}" preserveAspectRatio="none">
    <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}

export function lineChart(labels, series, opts = {}) {
  const width = 820, height = 282;
  const pad = { l: 56, r: 16, t: 16, b: 38 };
  const innerW = width - pad.l - pad.r;
  const innerH = height - pad.t - pad.b;
  const all = series.flatMap((s) => s.values.map((v) => Number(v) || 0));
  const max = Math.max(1, ...all) * 1.08;
  const min = Math.min(0, ...all);
  const y = (v) => pad.t + innerH - ((v - min) / (max - min || 1)) * innerH;
  const x = (i) => pad.l + (labels.length > 1 ? i / (labels.length - 1) * innerW : innerW / 2);
  const grid = Array.from({ length: 5 }, (_, i) => {
    const val = min + (max - min) * i / 4;
    const gy = y(val);
    return `<line x1="${pad.l}" y1="${gy}" x2="${width - pad.r}" y2="${gy}" stroke="${C.grid}" stroke-width="1" opacity=".55"/>
      <text x="${pad.l - 8}" y="${gy + 4}" text-anchor="end" fill="${C.text}" font-size="10">${compact(val)}</text>`;
  }).join("");
  const xLabels = labels.map((lab, i) => `<text x="${x(i)}" y="${height - 13}" text-anchor="middle" fill="${C.text}" font-size="10">${esc(lab)}</text>`).join("");
  const lines = series.map((s) => {
    const pts = s.values.map((v, i) => `${x(i)},${y(Number(v) || 0)}`).join(" ");
    const dots = s.values.map((v, i) => `<circle cx="${x(i)}" cy="${y(Number(v) || 0)}" r="3" fill="${s.color}" stroke="var(--panel)" stroke-width="1.5"><title>${esc(s.label)} · ${esc(labels[i])}: ${fmt(Number(v) || 0, opts.digits ?? 0)}</title></circle>`).join("");
    return `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2.4}" stroke-linecap="round" stroke-linejoin="round" ${s.dashed ? 'stroke-dasharray="6 5"' : ""}/>${dots}`;
  }).join("");
  const legend = series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join("");
  return `<div class="chart-wrap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="График">
    ${grid}${xLabels}${lines}
  </svg></div><div class="chart-legend">${legend}</div>`;
}

export function barChart(items, opts = {}) {
  const width = 820;
  const rowH = 34;
  const height = Math.max(80, items.length * rowH + 34);
  const labelW = opts.labelWidth || 150;
  const max = Math.max(1, ...items.map((i) => Number(i.value) || 0));
  const rows = items.map((item, i) => {
    const w = ((Number(item.value) || 0) / max) * (width - labelW - 90);
    const yy = 10 + i * rowH;
    return `<text x="0" y="${yy + 14}" fill="${C.text}" font-size="11">${esc(String(item.label).slice(0, 24))}</text>
      <rect x="${labelW}" y="${yy + 2}" width="${Math.max(2, w)}" height="17" rx="5" fill="${item.color || C.accent}" opacity=".88"/>
      <text x="${labelW + w + 8}" y="${yy + 15}" fill="var(--text)" font-size="11">${esc(item.display ?? fmt(item.value, opts.digits ?? 0))}</text>`;
  }).join("");
  return `<div class="chart-wrap"><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Сравнение">${rows}</svg></div>`;
}

export function heatColor(ratio) {
  const r = Math.max(-1, Math.min(1, ratio));
  if (r > 0) return `hsl(${Math.round(38 - Math.min(1, r) * 32)} 88% ${Math.round(52 - Math.min(1, r) * 10)}%)`;
  if (r < 0) return `hsl(${Math.round(195 + Math.min(1, -r) * 20)} 82% ${Math.round(48 - Math.min(1, -r) * 8)}%)`;
  return "hsl(220 24% 42%)";
}

function compact(v) {
  if (Math.abs(v) >= 1e6) return `${fmt(v / 1e6, 1)}М`;
  if (Math.abs(v) >= 1e3) return `${fmt(v / 1e3, 1)}к`;
  return fmt(v, 0);
}
