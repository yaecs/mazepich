/* ============================================================
   Инженерная модель энергопотребления отделения.
   Все расчёты детерминированы и объяснимы — без «магического ИИ».

   Единицы:
     электроэнергия — кВт·ч
     тепло          — Гкал
     вода и газ     — м³
   Источники констант и допущения MVP — docs/CALCULATIONS.md.
   ============================================================ */

import { clamp } from "./utils.js";

/* Базовые метаданные ресурсов. Пользовательские ресурсы добавляются
   через справочник state.dictionaries.resources и сливаются в UI/API. */
export const RESOURCE_META = {
  electricity: { name: "Электроэнергия", short: "Эл-во", unit: "кВт·ч", icon: "bolt", color: "#ffc93c", tariff: "₽/кВт·ч" },
  heat: { name: "Тепло", short: "Тепло", unit: "Гкал", icon: "flame", color: "#ff6b6b", tariff: "₽/Гкал" },
  water: { name: "Вода", short: "Вода", unit: "м³", icon: "water", color: "#4fd1c5", tariff: "₽/м³" },
  gas: { name: "Газ", short: "Газ", unit: "м³", icon: "gas", color: "#a98bff", tariff: "₽/м³" },
};

export const SEASONS = [
  { id: "winter", name: "Зима", months: [12, 1, 2], note: "отопление и потери через вход" },
  { id: "spring", name: "Весна", months: [3, 4, 5], note: "переходный режим" },
  { id: "summer", name: "Лето", months: [6, 7, 8], note: "охлаждение и внутреннее тепло" },
  { id: "autumn", name: "Осень", months: [9, 10, 11], note: "старт отопления, короткий световой день" },
];

export function monthNumber(key) { return Number(String(key).slice(5, 7)); }
export function monthYear(key) { return String(key).slice(0, 4); }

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
  const norm = region.normTemps?.[n] ?? region.temps?.[n] ?? 10;
  const temp = (region.temps?.[n] ?? norm) + tempOffset;
  const days = daysInMonth(key);
  return {
    temp, norm, days,
    hdd: Math.max(0, 21 - temp) * days,
    cdd: Math.max(0, temp - 24) * days,
    normHdd: Math.max(0, 21 - norm) * days,
    normCdd: Math.max(0, norm - 24) * days,
  };
}

const DAY_ALIASES = {
  пн: 0, понедельник: 0, mon: 0, monday: 0,
  вт: 1, вторник: 1, tue: 1, tuesday: 1,
  ср: 2, среда: 2, wed: 2, wednesday: 2,
  чт: 3, четверг: 3, thu: 3, thursday: 3,
  пт: 4, пятница: 4, fri: 4, friday: 4,
  сб: 5, суббота: 5, sat: 5, saturday: 5,
  вс: 6, воскресенье: 6, sun: 6, sunday: 6,
};

/**
 * Среднее число рабочих часов в сутки.
 * Разбираем группы дней («Пн–Пт 09:00–21:00, Сб 10:00–17:00»),
 * а не суммируем интервалы: 12·5 + 7·1 = 67 ч/нед → 9,57 ч/сут.
 */
export function hoursFromSchedule(schedule) {
  const text = String(schedule || "").toLowerCase().replace(/[\u2013\u2014]/g, "-");
  const groups = text.split(/[;,]| и /).map((s) => s.trim()).filter(Boolean);
  const timeRe = /(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/;
  let weekHours = 0;

  groups.forEach((group) => {
    const m = group.match(timeRe);
    if (!m) return;
    const from = Number(m[1]) * 60 + Number(m[2]);
    const to = Number(m[3]) * 60 + Number(m[4]);
    const hours = Math.max(0, to - from) / 60;
    if (!hours) return;
    const prefix = group.slice(0, m.index);
    if (/ежеднев|каждый день|everyday|24\/7/.test(prefix)) { weekHours += hours * 7; return; }

    const days = new Set();
    const range = prefix.match(/([а-яa-z]+)\s*-\s*([а-яa-z]+)/);
    if (range && DAY_ALIASES[range[1]] !== undefined && DAY_ALIASES[range[2]] !== undefined) {
      for (let d = DAY_ALIASES[range[1]]; d <= DAY_ALIASES[range[2]]; d += 1) days.add(d);
    }
    (prefix.match(/[а-яa-z]+/g) || []).forEach((token) => {
      if (DAY_ALIASES[token] !== undefined) days.add(DAY_ALIASES[token]);
    });
    if (!days.size) days.add(dayOfTodayForFallback());
    days.forEach(() => { weekHours += hours; });
  });

  return weekHours > 0 ? weekHours / 7 : 10;
}

/* Используется только если в расписании не указаны дни недели. */
function dayOfTodayForFallback() { return new Date().getDay(); }

export function visitorsFor(dep, key, opts = {}) {
  const base = dep.visitorsByMonth?.[key] ?? dep.visitorsPerDay ?? 100;
  return Math.max(0, base * (1 + (opts.visitorsDelta || 0)));
}

/** Средняя одновременная заполняемость зала, человек. */
export function occupancyFor(dep, key, hoursDay, opts = {}) {
  const visitorsPerDay = visitorsFor(dep, key, opts);
  const visitMinutes = clamp(dep.visitMinutes ?? 6, 1, 120);
  return visitorsPerDay * (visitMinutes / 60) / Math.max(1, hoursDay);
}

function doorVolume(dep) {
  if (dep.doorType === "тамбур") return 2.2;
  if (dep.doorType === "открытая") return 8.0;
  return 4.5;
}

export function gasFactor(dep) {
  return dep.gasM3PerGcal ?? 135.9;
}

/**
 * Ожидаемое потребление ресурса отделением в месяце.
 * opts: tempOffset, heatSetpointDelta, acSetpointDelta, ledDelta,
 *       doorDelta, visitorsDelta, occupancyDelta, efficiency
 */
export function expectedConsumption(dep, region, resource, key, opts = {}) {
  const c = climate(region, key, opts.tempOffset || 0);
  const hoursDay = hoursFromSchedule(dep.schedule);
  const hours = hoursDay * c.days;
  const visitorsPerDay = visitorsFor(dep, key, opts);
  const occupancy = clamp(
    occupancyFor(dep, key, hoursDay, opts) * (1 + (opts.occupancyDelta || 0)),
    0, Math.max(1, dep.staff * 4 + 40),
  );
  const openings = Math.max(0, (dep.openingsPerDay || 0) * (1 + (opts.doorDelta || 0)));
  const efficiency = clamp(opts.efficiency ?? 1, 0.4, 1.6);
  const winter = clamp(c.hdd / 320, 0, 1);
  const parts = {};

  if (resource === "electricity") {
    const led = clamp((dep.ledShare ?? 0.5) + (opts.ledDelta || 0), 0, 1);
    parts.lighting = dep.area * 9.5 * hours / 1000 * (1 - 0.55 * led) * (1 + 0.22 * winter);
    parts.equipment = (dep.staff * 0.32 + occupancy * 0.010) * hours;
    parts.terminals = visitorsPerDay * c.days * 0.018;
    const acSet = clamp((dep.acSetpoint ?? 24) + (opts.acSetpointDelta || 0), 18, 30);
    parts.cooling = dep.hasAc ? c.cdd * dep.area * 0.011 * (1 + (24 - acSet) * 0.12) : 0;
    parts.peopleCooling = dep.hasAc && c.cdd > 0
      ? (occupancy * 35 + dep.staff * 100) * hours / 1000 * 0.35
      : 0;
  } else if (resource === "heat") {
    const heatSet = clamp((dep.heatSetpoint ?? 22) + (opts.heatSetpointDelta || 0), 18, 26);
    const setFactor = 1 + (heatSet - 22) * 0.06;
    parts.envelope = c.hdd * dep.area * 0.000027 * setFactor;
    parts.door = openings * c.days * doorVolume(dep) * Math.max(0, 21 - c.temp) * 0.00033 / 1163;
    parts.internalGains = (occupancy * 30 + dep.staff * 100) * hours / 1000 / 1163;
  } else if (resource === "gas") {
    const heat = expectedConsumption(dep, region, "heat", key, opts);
    parts.boiler = heat.value * gasFactor(dep);
  } else if (resource === "water") {
    parts.cleaning = (dep.cleaningsPerWeek || 4) * 0.16 * c.days / 7;
    parts.staff = dep.staff * 0.045 * c.days;
    parts.visitors = visitorsPerDay * 0.0055 * c.days;
  } else {
    /* Пользовательский ресурс из справочника: простая прозрачная модель
       «площадь + загрузка». Коэффициенты — допущение MVP. */
    parts.base = dep.area * 0.0018 * c.days;
    parts.usage = occupancy * c.days * 0.02;
  }

  let value = Object.values(parts).reduce((sum, v) => sum + v, 0);
  if (resource === "heat") {
    /* Внутреннее тепло уменьшает отопление, а не увеличивает его.
       Ограничиваем полезный приток, чтобы расход не стал отрицательным. */
    const useful = Math.min(parts.internalGains || 0, parts.envelope + parts.door);
    value = parts.envelope + parts.door - 0.85 * useful;
  }
  value = Math.max(0, value * efficiency);
  return {
    value, parts,
    meta: { ...c, hours, hoursDay, visitors: visitorsPerDay, occupancy, openings },
  };
}

/**
 * Приведение факта к эталонной погоде и плановой посещаемости.
 * Формула: actual × (модель в эталонных условиях / модель в фактических).
 * Благодаря этому в приведённом значении сохраняются реальные аномалии.
 */
export function normalizeConsumption(dep, region, resource, key, actual) {
  if (!Number.isFinite(actual)) return actual;
  const fact = expectedConsumption(dep, region, resource, key);
  if (fact.value <= 0) return actual;
  const planVisitors = dep.visitorsPerDay || 100;
  const actualVisitors = Math.max(1, fact.meta.visitors || planVisitors);
  const baseline = expectedConsumption(dep, region, resource, key, {
    tempOffset: fact.meta.norm - fact.meta.temp,
    visitorsDelta: planVisitors / actualVisitors - 1,
  });
  if (baseline.value <= 0) return actual;
  return actual * baseline.value / fact.value;
}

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
