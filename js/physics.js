/* ============================================================
   Инженерная модель энергопотребления отделения.
   Все расчёты детерминированы и объяснимы — без «магического ИИ».
   Единицы:
     электроэнергия — кВт·ч
     тепло          — Гкал
     вода и газ     — м³
   ============================================================ */

import { clamp } from "./utils.js";

export const RESOURCE_META = {
  electricity: { name: "Электроэнергия", short: "Эл-во", unit: "кВт·ч", icon: "bolt", color: "#ffc93c", tariff: "₽/кВт·ч" },
  heat: { name: "Тепло", short: "Тепло", unit: "Гкал", icon: "flame", color: "#ff6b6b", tariff: "₽/Гкал" },
  water: { name: "Вода", short: "Вода", unit: "м³", icon: "water", color: "#4fd1c5", tariff: "₽/м³" },
  gas: { name: "Газ", short: "Газ", unit: "м³", icon: "gas", color: "#a98bff", tariff: "₽/м³" },
};

export const SEASONS = [
  { id: "winter", name: "Зима", months: [12, 1, 2], note: "отопление + потери через вход" },
  { id: "spring", name: "Весна", months: [3, 4, 5], note: "переходный режим" },
  { id: "summer", name: "Лето", months: [6, 7, 8], note: "кондиционирование + люди" },
  { id: "autumn", name: "Осень", months: [9, 10, 11], note: "отопление стартует, световой день короче" },
];

export function monthNumber(key) {
  return Number(String(key).slice(5, 7));
}

export function monthYear(key) {
  return String(key).slice(0, 4);
}

export function monthLabel(key, short = true) {
  const months = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
  const n = monthNumber(key) - 1;
  return short ? `${months[n]} ${String(monthYear(key)).slice(2)}` : `${months[n]} ${monthYear(key)}`;
}

export function daysInMonth(key) {
  return new Date(Number(monthYear(key)), monthNumber(key), 0).getDate();
}

export function seasonOf(key) {
  const n = monthNumber(key);
  return SEASONS.find((s) => s.months.includes(n)) || SEASONS[3];
}

/* Климат: фактическая температура и норма (многолетняя) по месяцу. */
export function climate(region, key, tempOffset = 0) {
  const n = monthNumber(key) - 1;
  const temp = (region.temps?.[n] ?? region.normTemps?.[n] ?? 10) + tempOffset;
  const norm = region.normTemps?.[n] ?? temp;
  const days = daysInMonth(key);
  const hdd = Math.max(0, 21 - temp) * days;
  const cdd = Math.max(0, temp - 24) * days;
  const normHdd = Math.max(0, 21 - norm) * days;
  const normCdd = Math.max(0, norm - 24) * days;
  const daylight = clamp(5 + (12 - Math.abs(n - 5)) * 1.15, 6, 17);
  return { temp, norm, hdd, cdd, normHdd, normCdd, days, daylight };
}

export function hoursFromSchedule(schedule) {
  const re = /(\d{1,2}):(\d{2})\s*[–—-]\s*(\d{1,2}):(\d{2})/g;
  let total = 0;
  let m;
  while ((m = re.exec(String(schedule || ""))) !== null) {
    const from = Number(m[1]) * 60 + Number(m[2]);
    const to = Number(m[3]) * 60 + Number(m[4]);
    total += Math.max(0, to - from) / 60;
  }
  return total > 0 ? total : 10;
}

export function visitorsFor(dep, key, opts = {}) {
  const base = dep.visitorsByMonth?.[key] ?? dep.visitorsPerDay ?? 100;
  return Math.max(0, base * (1 + (opts.visitorsDelta || 0)));
}

function doorVolume(dep) {
  if (dep.doorType === "тамбур") return 2.2;
  if (dep.doorType === "открытая") return 8.0;
  return 4.5;
}

/**
 * Ожидаемое потребление ресурса отделением в месяце.
 * opts:
 *   tempOffset, heatSetpointDelta, acSetpointDelta, ledDelta,
 *   doorDelta, visitorsDelta, efficiency (0.8 = на 20% эффективнее)
 */
export function expectedConsumption(dep, region, resource, key, opts = {}) {
  const c = climate(region, key, opts.tempOffset || 0);
  const hoursDay = hoursFromSchedule(dep.schedule);
  const hours = hoursDay * c.days;
  const visitors = visitorsFor(dep, key, opts);
  const openings = Math.max(0, (dep.openingsPerDay || 0) * (1 + (opts.doorDelta || 0)));
  const efficiency = clamp(opts.efficiency ?? 1, 0.4, 1.6);
  const winter = clamp(c.hdd / 320, 0, 1);
  const parts = {};

  if (resource === "electricity") {
    const led = clamp((dep.ledShare ?? 0.5) + (opts.ledDelta || 0), 0, 1);
    parts.lighting = dep.area * 9.5 * hours / 1000 * (1 - 0.55 * led) * (1 + 0.22 * winter);
    parts.equipment = (dep.staff * 0.32 + visitors * 0.010) * hours;
    parts.terminals = visitors * c.days * 0.018;
    const acSet = clamp((dep.acSetpoint ?? 24) + (opts.acSetpointDelta || 0), 18, 30);
    parts.cooling = dep.hasAc ? c.cdd * dep.area * 0.011 * (1 + (24 - acSet) * 0.12) : 0;
    parts.peopleCooling = dep.hasAc && c.cdd > 0
      ? (visitors * 35 + dep.staff * 100) * hours / 1000 * 0.35
      : 0;
  } else if (resource === "heat") {
    const heatSet = clamp((dep.heatSetpoint ?? 22) + (opts.heatSetpointDelta || 0), 18, 26);
    const setFactor = 1 + (heatSet - (dep.heatSetpoint ?? 22)) * 0.06;
    parts.envelope = c.hdd * dep.area * 0.000027 * setFactor;
    parts.door = openings * c.days * doorVolume(dep) * Math.max(0, 21 - c.temp) * 0.00033 / 1163;
    parts.internalGains = (visitors * 30 + dep.staff * 100) * hours / 1000 / 1163;
  } else if (resource === "gas") {
    const heat = expectedConsumption(dep, region, "heat", key, opts);
    parts.boiler = heat.value * 112;
  } else if (resource === "water") {
    parts.cleaning = (dep.cleaningsPerWeek || 4) * 0.16 * c.days / 7;
    parts.staff = dep.staff * 0.045 * c.days;
    parts.visitors = visitors * 0.0055 * c.days;
  }

  const raw = Object.values(parts).reduce((sum, v) => sum + v, 0);
  const subtract = resource === "heat" ? (parts.internalGains || 0) * 0.85 : 0;
  const value = Math.max(0, (raw - subtract) * efficiency);
  return { value, parts, meta: { ...c, hours, visitors, openings, hoursDay } };
}

/* Приведение фактического потребления к эталонной погоде и загрузке.
   Это позволяет честно сравнивать январь и июль, а также разные города. */
export function normalizeConsumption(dep, region, resource, key, actual) {
  if (!Number.isFinite(actual)) return actual;
  const actualModel = expectedConsumption(dep, region, resource, key);
  const c = actualModel.meta;
  const planVisitors = dep.visitorsPerDay || 100;
  const vis = Math.max(30, c.visitors || planVisitors);
  const visitorRatio = planVisitors / vis;

  if ((resource === "heat" || resource === "gas") && c.hdd > 20) {
    return actual * (c.normHdd / c.hdd) * Math.pow(visitorRatio, 0.35);
  }
  if (resource === "electricity") {
    const p = actualModel.parts;
    const base = (p.lighting || 0) + (p.equipment || 0) + (p.terminals || 0);
    const cooling = (p.cooling || 0) + (p.peopleCooling || 0);
    const coolRatio = c.cdd > 1 ? c.normCdd / c.cdd : 1;
    return base * Math.pow(visitorRatio, 0.25) + cooling * coolRatio;
  }
  if (resource === "water") return actual * visitorRatio;
  return actual;
}

/* Отклонение от ожидаемого значения с учётом погоды и загрузки. */
export function deviation(dep, region, resource, key, actual) {
  const expected = expectedConsumption(dep, region, resource, key).value;
  if (expected <= 0 || actual == null) return { expected: 0, value: 0, level: "ok" };
  const value = (actual - expected) / expected * 100;
  const level = value > 12 ? "high" : value < -18 ? "low" : "ok";
  return { expected, value, level };
}

export function seasonStats(dep, region, resource, months) {
  const bySeason = SEASONS.map((s) => ({ ...s, total: 0, count: 0 }));
  months.forEach((key) => {
    const season = bySeason.find((s) => s.months.includes(monthNumber(key)));
    if (!season) return;
    season.total += expectedConsumption(dep, region, resource, key).value;
    season.count += 1;
  });
  return bySeason.map((s) => ({ ...s, avg: s.count ? s.total / s.count : 0 }));
}
