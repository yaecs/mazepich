/* ============================================================
   Бизнес-логика: агрегаты, качество данных, аномалии, рекомендации,
   прогноз и объяснения. Все функции принимают состояние явно,
   поэтому работают и в браузере, и на сервере.
   ============================================================ */

import {
  MONTHS, REGION_MAP, PROJECT_TODAY, getState, findDepartment, regionOf, scopedDepartments, resourceMeta, currentUser,
} from "./data.js";
import {
  RESOURCE_META, SEASONS, climate, monthNumber, monthLabel, seasonOf, daysInMonth,
  expectedConsumption, normalizeConsumption, deviation, gasFactor,
} from "./physics.js";
import { clamp, fmt, money, pct } from "./utils.js";

export const BASE_RESOURCE_ORDER = ["electricity", "heat", "water", "gas"];
/* Обратная совместимость с интерфейсом: базовый порядок используется
   только как fallback, основные списки берутся из справочника ресурсов. */
export const RESOURCE_ORDER = BASE_RESOURCE_ORDER;

const monthsCache = new WeakMap();

/* Кэши в рамках одного состояния и его ревизии. Сервер не меняет состояние
   на месте, офлайн-режим увеличивает state.revision в updateState — поэтому
   после записи результаты не остаются устаревшими. */
const statsCache = new WeakMap();
const ratioCache = new WeakMap();
const cacheCounters = new WeakMap();

function cacheFor(weak, state) {
  const revision = state.revision || 0;
  let entry = weak.get(state);
  if (!entry || entry.revision !== revision) {
    entry = { revision, map: new Map() };
    weak.set(state, entry);
  }
  return entry.map;
}

function countCache(state, kind, hit) {
  let counters = cacheCounters.get(state);
  if (!counters) {
    counters = {
      departmentStats: { hits: 0, misses: 0 },
      ratios: { hits: 0, misses: 0 },
    };
    cacheCounters.set(state, counters);
  }
  counters[kind][hit ? "hits" : "misses"] += 1;
}

/** Счётчики попаданий — нужны тесту, чтобы проверить переиспользование расчётов. */
export function cacheStats(state) {
  const counters = cacheCounters.get(state);
  return counters ? structuredClone(counters) : {
    departmentStats: { hits: 0, misses: 0 },
    ratios: { hits: 0, misses: 0 },
  };
}

export function allMonths(state = getState()) {
  const count = state.meters?.reduce((sum, m) => sum + (m.readings?.length || 0), 0) || 0;
  const key = `${state.meters?.length || 0}:${count}:${state.settings?.month || ""}`;
  const cached = monthsCache.get(state);
  if (cached && cached.key === key) return cached.value;
  const set = new Set(MONTHS);
  state.meters.forEach((m) => m.readings.forEach((r) => set.add(r.month)));
  if (state.settings?.month) set.add(state.settings.month);
  const value = Array.from(set).sort();
  monthsCache.set(state, { key, value });
  return value;
}

export function resourceIds(state = getState()) {
  const list = state.dictionaries?.resources || [];
  return list.map((r) => (typeof r === "string" ? r : r.id)).filter(Boolean);
}

export function applicableResources(state, dep) {
  return resourceIds(state).filter((r) => {
    if (r === "heat") return !dep.hasGas;
    if (r === "gas") return !!dep.hasGas;
    return true;
  });
}

/* Тариф действует в конкретном месяце: период действия + НДС включён в value. */
export function tariffFor(state = getState(), resource, regionId, month = "2026-11") {
  const list = (state.dictionaries?.tariffs || []).filter((t) =>
    t.resource === resource &&
    (t.regionId === regionId || t.regionId === "all") &&
    (!t.validFrom || t.validFrom <= month) &&
    (!t.validTo || month <= t.validTo));
  const exact = list.filter((t) => t.regionId === regionId).sort((a, b) => String(b.validFrom).localeCompare(String(a.validFrom)));
  const common = list.filter((t) => t.regionId === "all").sort((a, b) => String(b.validFrom).localeCompare(String(a.validFrom)));
  return exact[0]?.value ?? common[0]?.value ?? 0;
}

export function meterFor(state, depId, resource) {
  return state.meters.find((m) => m.departmentId === depId && m.resource === resource) || null;
}

/* Работа относится к «моему отделению» только по текущему пользователю,
   без жёстко заданных имён исполнителей. */
export function isMyDepartmentTask(state = getState(), task = {}) {
  const user = currentUser(state);
  return Boolean(user.departmentId && task.departmentId === user.departmentId);
}

export function readingAt(meter, month) {
  return meter?.readings?.find((r) => r.month === month) || null;
}

export function readingValue(meter, month) {
  return readingAt(meter, month)?.value ?? null;
}

/** Расход и статус качества за месяц. Откат/пропуск не маскируются нулём. */
export function consumptionDetail(meter, month, months = allMonths()) {
  if (!meter) return { value: null, status: "нет счётчика" };
  const idx = months.indexOf(month);
  if (idx < 0) return { value: null, status: "нет месяца" };
  const curRec = readingAt(meter, month);
  if (!curRec) return { value: null, status: "пропуск" };
  const cur = Number(curRec.value);
  if (!Number.isFinite(cur)) return { value: null, status: "некорректное показание" };
  let prev;
  let gap = 1;
  if (curRec.reset) {
    prev = 0;
  } else {
    for (let i = idx - 1; i >= 0; i -= 1) {
      const rec = readingAt(meter, months[i]);
      if (rec) { prev = Number(rec.value); gap = idx - i; break; }
    }
    if (prev === undefined) { prev = Number(meter.initial); gap = idx + 1; }
  }
  if (!Number.isFinite(prev)) return { value: null, status: "нет предыдущего показания" };
  if (cur < prev && !curRec.reset) return { value: null, status: "откат показаний" };
  /* Пропуск месяца не маскируется: расход делится на число месяцев
     в интервале и получает отдельный статус качества. */
  const value = (cur - prev) * (meter.multiplier || 1) / Math.max(1, gap);
  if (value < 0) return { value: null, status: "откат показаний" };
  const rawStatus = curRec.status && curRec.status !== "ок" ? curRec.status : "ок";
  const status = gap > 1 && rawStatus === "ок" ? `пропуск месяца (среднее за ${gap})` : rawStatus;
  return { value, status };
}

export function consumptionForMeter(meter, month, months = allMonths()) {
  return consumptionDetail(meter, month, months).value;
}

export function actualByResource(state, dep, month, months = allMonths()) {
  const out = {};
  applicableResources(state, dep).forEach((resource) => {
    const meter = meterFor(state, dep.id, resource);
    out[resource] = consumptionForMeter(meter, month, months);
  });
  return out;
}

export function costOf(state, dep, resource, month, months = allMonths()) {
  const q = actualByResource(state, dep, month, months)[resource] || 0;
  return q * tariffFor(state, resource, dep.regionId, month);
}

/* --- Аномалии: четыре независимых метода ------------------------------ */

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/* Калибровка отделения по собственной истории: медиана отношения
   независимо сгенерированного факта к базовой модели за 12 предыдущих
   месяцев. Коэффициент ограничен, чтобы одна авария не «переучила» модель. */
const calibrationCache = new WeakMap();

export function calibrationFactor(state, dep, resource) {
  const history = allMonths(state);
  const idx = history.length - 1;
  if (idx <= 0) return 1;
  const meter = meterFor(state, dep.id, resource);
  const signature = meter?.readings?.map((r) => r.value).join(",") || "";
  const key = `${dep.id}|${resource}|${signature.length}:${signature}`;
  const cache = cacheFor(calibrationCache, state);
  if (cache.has(key)) return cache.get(key);

  const ratios = [];
  history.slice(Math.max(0, idx - 11)).forEach((m) => {
    const q = consumptionForMeter(meter, m, history);
    const e = expectedConsumption(dep, regionOf(dep), resource, m).value;
    if (q != null && Number.isFinite(q) && e > 0) ratios.push(q / e);
  });
  const factor = ratios.length >= 4 ? clamp(median(ratios), 0.5, 1.8) : 1;
  cache.set(key, factor);
  return factor;
}

/** Ожидаемое значение с учётом калибровки по истории отделения. */
export function expectedFor(state, dep, resource, month, opts = {}, asOfMonth = null) {
  const base = expectedConsumption(dep, regionOf(dep), resource, month, opts).value;
  return base * calibrationFactor(state, dep, resource, asOfMonth || month);
}

/* Одно отношение на месяц переиспользуется во всех окнах аномалий:
   окно «последние 12 месяцев» сдвигается, а история отделения одна. */
function ratiosFor(state, dep, resource, months) {
  const cache = cacheFor(ratioCache, state);
  const key = `${dep.id}|${resource}`;
  let byMonth = cache.get(key);
  if (byMonth) countCache(state, "ratios", true);
  else {
    countCache(state, "ratios", false);
    const history = allMonths(state);
    const meter = meterFor(state, dep.id, resource);
    byMonth = new Map(history.map((m) => {
      const q = consumptionForMeter(meter, m, history);
      const e = expectedFor(state, dep, resource, m, {}, m);
      return [m, q != null && Number.isFinite(q) && e > 0 ? q / e : null];
    }));
    cache.set(key, byMonth);
  }
  return months.map((m) => byMonth.get(m) ?? null);
}

function makeAnomaly(method, level, deviationPct, expected, actual, loss, reason, confidence) {
  return { method, level, deviation: deviationPct, expected, actual, loss, reason, confidence };
}

export function anomaliesFor(state, dep, month, resource, actual, months = allMonths(state)) {
  if (actual == null) return [];
  const expected = expectedFor(state, dep, resource, month);
  if (expected <= 0) return [];
  const ratio = actual / expected;
  const dev = (ratio - 1) * 100;
  const tariff = tariffFor(state, resource, dep.regionId, month);
  const loss = Math.max(0, actual - expected) * tariff;
  const name = resourceMeta(state, resource).name;
  const out = [];

  if (dev > 12 || dev < -18) {
    out.push(makeAnomaly("модель", dev > 0 ? "high" : "low", dev, expected, actual, loss,
      `${name}: факт ${pct(dev)} к ожиданию при фактической температуре и загрузке.`, "высокая"));
  }

  const idx = months.indexOf(month);
  const window = idx >= 0 ? months.slice(Math.max(0, idx - 11), idx + 1) : months.slice(-12);
  const ratios = ratiosFor(state, dep, resource, window).filter((r) => r != null && r > 0);
  if (ratios.length >= 5) {
    const med = median(ratios);
    const mad = median(ratios.map((r) => Math.abs(r - med))) || 0.05;
    const score = 0.6745 * (ratio - med) / Math.max(0.02, mad);
    if (Math.abs(score) > 3.5) {
      out.push(makeAnomaly("MAD", ratio > med ? "high" : "low", dev, expected, actual, loss,
        `${name}: робастное отклонение ${fmt(score, 1)} σ от собственной истории отделения (медиана ${fmt(med, 2)}).`, "средняя"));
    }
  }

  if (idx >= 12) {
    const prevYear = months[idx - 12];
    const meter = meterFor(state, dep.id, resource);
    const qPrev = consumptionForMeter(meter, prevYear, months);
    if (qPrev != null && qPrev > 0) {
      const yoy = (actual / qPrev - 1) * 100;
      if (yoy > 30 || yoy < -35) {
        out.push(makeAnomaly("год к году", yoy > 0 ? "high" : "low", yoy, qPrev, actual, loss,
          `${name}: ${pct(yoy)} к тому же месяцу прошлого года (${monthLabel(prevYear)}).`, "средняя"));
      }
    }
  }

  const peers = state.departments.filter((d) => d.id !== dep.id && d.type === dep.type && d.regionId === dep.regionId && Math.abs(d.area - dep.area) / Math.max(1, dep.area) < 0.3);
  if (peers.length >= 3) {
    const peerRatios = peers.map((d) => {
      const r = ratiosFor(state, d, resource, [month])[0];
      return r != null ? r : null;
    }).filter((r) => r != null);
    if (peerRatios.length >= 3) {
      const peerMed = median(peerRatios);
      if (ratio > peerMed * 1.35 || ratio < peerMed * 0.65) {
        out.push(makeAnomaly("похожие отделения", ratio > peerMed ? "high" : "low", dev, expected, actual, loss,
          `${name}: в ${peerRatios.length} похожих отделениях того же типа и климата отношение факта к модели медианно ${fmt(peerMed, 2)}, здесь ${fmt(ratio, 2)}.`, "низкая"));
      }
    }
  }

  return out.slice(0, 2);
}

export function departmentStats(state, dep, month, opts = {}) {
  const months = opts.months || allMonths(state);
  const cache = cacheFor(statsCache, state);
  const key = `${dep.id}|${month}|${opts.normalize ? 1 : 0}|${months.join(",")}`;
  if (cache.has(key)) { countCache(state, "departmentStats", true); return cache.get(key); }
  countCache(state, "departmentStats", false);
  const history = allMonths(state);
  const region = REGION_MAP[dep.regionId] || regionOf(dep);
  const actual = {}, normalized = {}, costs = {}, quality = {};
  const expected = {};
  let cost = 0, expectedCost = 0, normalizedCost = 0;
  const anomalies = [];

  applicableResources(state, dep).forEach((resource) => {
    const detail = consumptionDetail(meterFor(state, dep.id, resource), month, history);
    const a = detail.value;
    actual[resource] = a;
    quality[resource] = detail.status;
    const e = expectedFor(state, dep, resource, month);
    expected[resource] = e;
    const tariff = tariffFor(state, resource, dep.regionId, month);
    costs[resource] = (a || 0) * tariff;
    cost += costs[resource];
    expectedCost += e * tariff;
    const rawExpected = expectedConsumption(dep, region, resource, month).value;
    const normalizedRaw = a != null ? normalizeConsumption(dep, region, resource, month, a) : null;
    normalized[resource] = normalizedRaw != null && rawExpected > 0 ? normalizedRaw * e / rawExpected : normalizedRaw;
    normalizedCost += (normalized[resource] || 0) * tariff;
    anomaliesFor(state, dep, month, resource, a, months).forEach((a2) => anomalies.push({ ...a2, resource }));
  });

  const visitorsPerDay = dep.visitorsByMonth?.[month] || dep.visitorsPerDay || 1;
  const visitors = visitorsPerDay * daysInMonth(month);
  const valueToUse = opts.normalize ? normalizedCost : cost;
  const deviationCost = expectedCost > 0 ? (cost - expectedCost) / expectedCost * 100 : 0;

  const result = {
    department: dep, month, actual, expected, normalized, costs, quality,
    cost, expectedCost, normalizedCost, deviation: deviationCost,
    displayCost: valueToUse,
    perM2: valueToUse / Math.max(1, dep.area),
    perVisitor: valueToUse / Math.max(1, visitors),
    anomalies, visitors, visitorsPerDay, season: seasonOf(month),
  };
  cache.set(key, result);
  return result;
}

export function networkStats(state, month, opts = {}) {
  const months = opts.months || allMonths(state);
  const deps = opts.departments || scopedDepartments(state);
  const stats = deps.map((d) => departmentStats(state, d, month, { ...opts, months }));
  const totals = { cost: 0, expectedCost: 0, normalizedCost: 0, perM2: 0, perVisitor: 0, area: 0, visitors: 0, anomalies: 0, qualityIssues: 0, loss: 0 };
  const byResource = Object.fromEntries(resourceIds(state).map((r) => [r, 0]));
  stats.forEach((s) => {
    totals.cost += s.cost;
    totals.expectedCost += s.expectedCost;
    totals.normalizedCost += s.normalizedCost;
    totals.area += s.department.area;
    totals.visitors += s.visitors;
    totals.anomalies += s.anomalies.length;
    totals.loss += s.anomalies.reduce((a, x) => a + x.loss, 0);
    Object.values(s.quality).forEach((status) => { if (status !== "ок") totals.qualityIssues += 1; });
    Object.entries(s.actual).forEach(([r, q]) => { byResource[r] = (byResource[r] || 0) + (q || 0); });
  });
  totals.perM2 = (opts.normalize ? totals.normalizedCost : totals.cost) / Math.max(1, totals.area);
  totals.perVisitor = (opts.normalize ? totals.normalizedCost : totals.cost) / Math.max(1, totals.visitors);
  totals.deviation = totals.expectedCost > 0 ? (totals.cost - totals.expectedCost) / totals.expectedCost * 100 : 0;
  return { stats, totals, byResource, months, scope: { departments: deps.length, role: currentUser(state).role } };
}

/**
 * Цифры для сюжета «польза для всех»: эксплуатация, подрядчики,
 * безопасность, ИТ и HR. Все значения считаются из состояния, а не заданы текстом.
 */
export function valueForEveryone(state = getState(), opts = {}) {
  const deps = scopedDepartments(state);
  const ids = new Set(deps.map((d) => d.id));
  const open = state.tasks.filter((t) => ids.has(t.departmentId) && !t.done);
  const overdue = open.filter((t) => t.dueDate < PROJECT_TODAY);
  const contractor = open.filter((t) => t.contractor && t.contractor !== "Своими силами");
  const meters = state.meters.filter((m) => ids.has(m.departmentId));
  const anomalies = opts.anomalies || anomalyList(state, allMonths(state).slice(-12));
  const month = allMonths(state).at(-1);
  const terminalVisits = deps.reduce((sum, d) => sum + (d.visitorsByMonth?.[month] || d.visitorsPerDay || 0), 0);
  const waterSignals = anomalies.filter((a) => a.level === "high" && /Вода/.test(a.reason)).length;
  const checkSignals = overdue.filter((t) => /поверк|проверк/i.test(t.type)).length;
  return {
    departments: deps.length,
    meters: meters.length,
    /* Допущение MVP: ручное снятие показаний занимает 6 минут на счётчик. */
    autoHoursPerMonth: Math.round(meters.length * 6 / 60),
    openTasks: open.length,
    overdueTasks: overdue.length,
    contractorTasks: contractor.length,
    avgSlaHours: contractor.length
      ? contractor.reduce((sum, t) => sum + (t.slaHours || 0), 0) / contractor.length : 0,
    laborHours: open.reduce((sum, t) => sum + (t.laborMinutes || 0), 0) / 60,
    safetySignals: waterSignals + checkSignals,
    terminalVisits,
  };
}

export function monthlySeries(state, opts = {}) {
  const months = opts.months || allMonths(state);
  const deps = opts.departmentId && opts.departmentId !== "all"
    ? state.departments.filter((d) => d.id === opts.departmentId)
    : scopedDepartments(state);
  const resources = (opts.resource && opts.resource !== "all") ? [opts.resource] : resourceIds(state);
  const normalize = opts.normalize ?? true;
  return months.map((month) => {
    const row = { month, actual: 0, expected: 0, normalized: 0, cost: 0, expectedCost: 0, normalizedCost: 0, quantity: 0 };
    deps.forEach((dep) => {
      const s = departmentStats(state, dep, month, { months, normalize });
      row.cost += s.cost;
      row.expectedCost += s.expectedCost;
      row.normalizedCost += s.normalizedCost;
      resources.forEach((r) => {
        const tariff = tariffFor(state, r, dep.regionId, month);
        row.quantity += s.actual[r] || 0;
        row.actual += (s.actual[r] || 0) * tariff;
        row.expected += (s.expected[r] || 0) * tariff;
        row.normalized += (s.normalized[r] || 0) * tariff;
      });
    });
    return row;
  });
}

export function anomalyList(state, months = allMonths(state).slice(-12)) {
  const out = [];
  /* Для поиска аномалий используем всю историю: метод «год к году» требует
     12 месяцев до анализируемого, а не только до конца выбранного окна. */
  const history = allMonths(state);
  months.forEach((month) => {
    scopedDepartments(state).forEach((dep) => {
      const s = departmentStats(state, dep, month, { months: history, normalize: true });
      s.anomalies.forEach((a) => out.push({
        ...a, month, departmentId: dep.id, departmentName: dep.name, region: dep.regionId,
      }));
    });
  });
  return out.sort((a, b) => b.loss - a.loss || Math.abs(b.deviation) - Math.abs(a.deviation));
}

/* --- Рекомендации ------------------------------------------------------ */

function sumParts(state, dep, months, resource, partName, factor = 1, opts = {}) {
  const region = regionOf(dep);
  const calibration = calibrationFactor(state, dep, resource, months.at(-1));
  return months.reduce((sum, month) => sum + (expectedConsumption(dep, region, resource, month, opts).parts[partName] || 0) * factor * calibration, 0);
}

function annualize(value, months) { return months.length ? value * 12 / months.length : value; }

/* Локальная дата без UTC. В демо-состоянии она фиксирована в settings.today,
   чтобы эффект рекомендаций не «дрейфовал» вместе с календарём. */
function localToday(state) {
  if (state.settings?.today) return String(state.settings.today);
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function recommendations(state = getState(), opts = {}) {
  const months = opts.months || allMonths(state).slice(-12);
  const deps = opts.departments || scopedDepartments(state);
  const adopted = new Set(state.recommendations || []);
  const rules = [];
  const price = (r, dep) => tariffFor(state, r, dep.regionId, months.at(-1));

  const doorDeps = deps.filter((d) => d.doorType !== "тамбур");
  const doorSaving = doorDeps.reduce((sum, dep) => sum + sumParts(state, dep, months, "heat", "door", 0.62) * price("heat", dep), 0);
  rules.push({
    id: "vestibule", icon: "door", title: "Тамбур-шлюз и доводчик на входе",
    action: "Установить доводчик, уплотнитель и шлюз тамбура в отделениях с обычной или открытой дверью.",
    why: "В холодный период каждый цикл открывания впускает наружный воздух; объём цикла умножается на число открываний и разницу температур.",
    saving: annualize(doorSaving, months), scope: `${doorDeps.length} отделений`, confidence: "высокая", payback: "6–14 мес.",
  });

  const setDeps = deps.filter((d) => (d.heatSetpoint || 22) > 21);
  const setSaving = setDeps.reduce((sum, dep) => sum + sumParts(state, dep, months, "heat", "envelope", 0.06 * (dep.heatSetpoint - 21)) * price("heat", dep), 0);
  rules.push({
    id: "setpoint", icon: "thermometer", title: "Отопление: −1 °C к уставке",
    action: "Снизить уставку до 21 °C в рабочее время, вне рабочих часов — до 18 °C.",
    why: "Каждый градус ниже уставки уменьшает теплопотери через ограждения примерно на 6% при сохранении комфорта.",
    saving: annualize(setSaving, months), scope: `${setDeps.length} отделений`, confidence: "высокая", payback: "немедленно",
  });

  const ledDeps = deps.filter((d) => (d.ledShare || 0) < 0.9);
  const ledSaving = ledDeps.reduce((sum, dep) => sum + sumParts(state, dep, months, "electricity", "lighting", 0.55 * (0.9 - dep.ledShare)) * price("electricity", dep), 0);
  rules.push({
    id: "led", icon: "bulb", title: "Завершить переход на светодиоды",
    action: "Заменить остатки люминесцентных ламп, установить датчики присутствия в подсобках.",
    why: "Светодиоды потребляют примерно на 55% меньше при том же световом потоке; зимой освещение включено дольше.",
    saving: annualize(ledSaving, months), scope: `${ledDeps.length} отделений`, confidence: "высокая", payback: "8–18 мес.",
  });

  const acDeps = deps.filter((d) => d.hasAc);
  const acSaving = acDeps.reduce((sum, dep) => sum + (
    sumParts(state, dep, months, "electricity", "cooling", 0.11) + sumParts(state, dep, months, "electricity", "peopleCooling", 0.08)
  ) * price("electricity", dep), 0);
  rules.push({
    id: "ac", icon: "sun", title: "Кондиционер: +1 °C и расписание",
    action: "Поднять уставку на 1 °C, запретить работу в нерабочие часы, учитывать пик посещаемости.",
    why: "Тёплый сезон: внутреннее тепло людей и оборудования добавляет нагрузку на охлаждение; +1 °C даёт около 11% экономии.",
    saving: annualize(acSaving, months), scope: `${acDeps.length} отделений`, confidence: "средняя", payback: "1–3 мес.",
  });

  const allAnomalies = anomalyList(state, months);
  const leakDeps = deps.filter((dep) => allAnomalies.some((a) => a.departmentId === dep.id && a.resource === "water" && a.level === "high"));
  const leakSaving = leakDeps.reduce((sum, dep) => sum + months.reduce((acc, month) => {
    const s = departmentStats(state, dep, month, { months });
    return acc + Math.max(0, (s.actual.water || 0) - (s.expected.water || 0));
  }, 0) * price("water", dep), 0);
  rules.push({
    id: "water", icon: "water", title: "Устранить утечки воды",
    action: "Проверить сливы, краны и соединения, поставить отдельный учёт на вводе.",
    why: "Аномалия воды сохраняется несколько месяцев при стабильной загрузке — это признак утечки, а не роста посещаемости.",
    saving: annualize(leakSaving, months), scope: `${leakDeps.length} отделений`, confidence: "высокая", payback: "немедленно",
  });

  const workTypes = state.dictionaries.works || [];
  const meterWork = workTypes.find((w) => /поверк/i.test(String(w))) || "Поверка счётчика";
  const overdue = state.tasks.filter((t) => !t.done && t.type === meterWork && t.dueDate < localToday(state));
  const meterSaving = overdue.reduce((sum, t) => {
    const dep = findDepartment(t.departmentId);
    if (!dep) return sum;
    const cost = months.reduce((acc, month) => acc + applicableResources(state, dep).reduce(
      (a, r) => a + costOf(state, dep, r, month, months), 0), 0);
    return sum + cost * 0.018;
  }, 0);
  rules.push({
    id: "metering", icon: "target", title: "Поверка счётчиков и сверка тарифов",
    action: `Закрыть просроченные работы «${meterWork}», сверить действующие тарифы с договорами.`,
    why: "Погрешность неповеренного счётчика и устаревший тариф дают систематическую ошибку в расчётах и счетах.",
    saving: annualize(meterSaving, months), scope: `${overdue.length} просроченных поверок`, confidence: "средняя", payback: "1 мес.",
  });

  const nightSaving = deps.reduce((sum, dep) => sum + (
    sumParts(state, dep, months, "electricity", "equipment", 0.15) + sumParts(state, dep, months, "electricity", "terminals", 0.10)
  ) * price("electricity", dep), 0);
  rules.push({
    id: "night", icon: "clock", title: "Ночной режим оборудования",
    action: "Ввести таймеры на терминалы, освещение витрин и оргтехнику вне рабочего времени.",
    why: "Оборудование продолжает потреблять после закрытия; зимой добавляется удлинённый световой день.",
    saving: annualize(nightSaving, months), scope: `${deps.length} отделений`, confidence: "средняя", payback: "2–6 мес.",
  });

  /* Правило солнцезащиты привязано к пользовательскому полю через его
     свойство affects, а не к жёстко заданному идентификатору поля. */
  const solarFields = (state.dictionaries.customFields || []).filter((f) => f.affects === "cooling" && f.type === "bool");
  const sunnyDeps = deps.filter((dep) => solarFields.some((f) => dep.custom?.[f.id] === true));
  const shadeSaving = sunnyDeps.reduce((sum, dep) => sum + sumParts(state, dep, months, "electricity", "cooling", 0.18) * price("electricity", dep), 0);
  if (solarFields.length) {
    rules.push({
      id: "shade", icon: "sun", title: "Солнцезащита витрин",
      action: "Установить шторы или плёнку на солнечной стороне, перенести стеллажи от стекла.",
      why: `Правило применено к отделениям с включённым пользовательским полем «${solarFields[0].name}» (${solarFields.length} полю/-ей). Инсоляция увеличивает нагрузку на охлаждение.`,
      saving: annualize(shadeSaving, months), scope: `${sunnyDeps.length} отделений`, confidence: "низкая", payback: "6–12 мес.",
      appliesTo: solarFields.map((f) => f.id),
    });
  }

  return rules.map((r) => ({ ...r, adopted: adopted.has(r.id) })).sort((a, b) => b.saving - a.saving);
}

export function scenarioSavings(state = getState(), opts = {}) {
  const months = (opts.months || allMonths(state)).slice(-12);
  const scenario = opts.scenario || state.scenario || {};
  const options = {
    heatSetpointDelta: scenario.heatSetpoint || 0,
    acSetpointDelta: scenario.acSetpoint || 0,
    ledDelta: scenario.ledDelta || 0,
    doorDelta: scenario.doorDelta || 0,
    visitorsDelta: scenario.visitorsDelta || 0,
  };
  let baseCost = 0, newCost = 0, baseCo2Kg = 0, newCo2Kg = 0;
  scopedDepartments(state).forEach((dep) => {
    const region = regionOf(dep);
    applicableResources(state, dep).forEach((resource) => {
      const meta = resourceMeta(state, resource);
      const co2 = meta.co2KgPerUnit ?? 0;
      months.forEach((month) => {
        const b = expectedFor(state, dep, resource, month, {}, months.at(-1));
        const n = expectedFor(state, dep, resource, month, options, months.at(-1));
        const tariff = tariffFor(state, resource, dep.regionId, month);
        baseCost += b * tariff;
        newCost += n * tariff;
        baseCo2Kg += b * co2;
        newCo2Kg += n * co2;
      });
    });
  });
  const saving = baseCost - newCost;
  return {
    saving: Math.max(0, saving), baseCost, newCost,
    co2: Math.max(0, (baseCo2Kg - newCo2Kg) / 1000),
    percent: baseCost > 0 ? saving / baseCost * 100 : 0,
    co2Unit: "т CO₂-экв/год",
  };
}

/* --- Прогноз ----------------------------------------------------------- */

export function nextMonthKey(months = allMonths()) {
  const last = months.at(-1);
  if (!last) return "2026-12";
  let y = Number(last.slice(0, 4));
  let m = Number(last.slice(5, 7)) + 1;
  if (m > 12) { m = 1; y += 1; }
  return `${y}-${String(m).padStart(2, "0")}`;
}

/** Прогноз = ожидаемое(next) × средняя доля факта к модели за 3 последних месяца. */
export function forecast(state = getState(), departmentId = "all", resource = "all") {
  const months = allMonths(state);
  const deps = departmentId === "all" ? scopedDepartments(state) : state.departments.filter((d) => d.id === departmentId);
  const resources = resource === "all" ? resourceIds(state) : [resource];
  const next = nextMonthKey(months);
  const lastThree = months.slice(-3);
  let total = 0, low = 0, high = 0;

  deps.forEach((dep) => {
    resources.forEach((r) => {
      if (!applicableResources(state, dep).includes(r)) return;
      const region = regionOf(dep);
      const meter = meterFor(state, dep.id, r);
      const expectedNext = expectedFor(state, dep, r, next, {}, months.at(-1));
      const tariff = tariffFor(state, r, dep.regionId, next);
      const ratios = lastThree.map((m) => {
        const q = consumptionForMeter(meter, m, allMonths(state));
        const e = expectedFor(state, dep, r, m, {}, months.at(-1));
        return q != null && e > 0 ? q / e : null;
      }).filter((x) => x != null);
      if (!ratios.length) return;
      const avg = ratios.reduce((a, b) => a + b, 0) / ratios.length;
      const spread = median(ratios.map((x) => Math.abs(x - avg))) || avg * 0.08;
      const base = expectedNext * avg * tariff;
      total += base;
      low += Math.max(0, expectedNext * Math.max(0, avg - 1.5 * spread) * tariff);
      high += expectedNext * (avg + 1.5 * spread) * tariff;
    });
  });
  const previousMonth = months.at(-1);
  const previous = networkStats(state, previousMonth, { months }).totals.cost;
  return {
    next, value: total, low, high, previous,
    change: previous > 0 ? (total - previous) / previous * 100 : 0,
    method: "ожидаемое(next) × средняя доля факта к модели за 3 месяца",
  };
}

/* --- Помощник: только вычисленные факты -------------------------------- */

export function assistantFacts(state = getState(), question = "") {
  const months = allMonths(state).slice(-12);
  const month = months.at(-1);
  const net = networkStats(state, month, { months, normalize: true });
  const winter = months.filter((m) => [12, 1, 2].includes(monthNumber(m)));
  const summer = months.filter((m) => [6, 7, 8].includes(monthNumber(m)));
  const doorCost = scopedDepartments(state).reduce((sum, dep) => sum + winter.reduce(
    (a, m) => a + (expectedConsumption(dep, regionOf(dep), "heat", m).parts.door || 0) * tariffFor(state, "heat", dep.regionId, m), 0), 0);
  const peopleCooling = scopedDepartments(state).reduce((sum, dep) => sum + summer.reduce(
    (a, m) => a + (expectedConsumption(dep, regionOf(dep), "electricity", m).parts.peopleCooling || 0), 0), 0);
  return {
    months, month, net, doorCost, doorMonths: winter.length, peopleCooling,
    anomalies: anomalyList(state, months).slice(0, 3),
    recs: recommendations(state, { months }).slice(0, 3),
    forecast: forecast(state),
    comparables: [...net.stats].sort((a, b) => a.perM2 - b.perM2),
    user: currentUser(state),
  };
}

export function assistantAnswer(state = getState(), question = "") {
  const q = String(question || "").toLowerCase();
  const f = assistantFacts(state, q);
  const source = "Источник: расчёт по показаниям и погодно-загрузочной модели сервиса.";

  if (/зим|двер|холод|тамбур|сквозняк/.test(q)) {
    return `За ${f.doorMonths} зимних месяцев модель оценивает потери тепла через вход в ${money(f.doorCost)} для текущей области данных. Уставка, тип двери и число открываний заданы в карточках отделений; внутреннее тепло людей уменьшает отопление. ${source}`;
  }
  if (/люд|посетит|жар|кондиц|лет/.test(q)) {
    return `За летние месяцы внутреннее тепло посетителей добавило около ${fmt(f.peopleCooling)} кВт·ч нагрузки на охлаждение в текущей области данных. Зимой тот же эффект, наоборот, снижает отопление. ${source}`;
  }
  if (/аномал|перерасход|ошибк/.test(q)) {
    if (!f.anomalies.length) return `Аномалий за последние 12 месяцев не обнаружено. ${source}`;
    return `Топ аномалий: ${f.anomalies.map((a) => `${a.departmentName}, ${monthLabel(a.month)} — ${a.method}: ${pct(a.deviation)}, потеря ${money(a.loss)}. ${a.reason}`).join(" ")} ${source}`;
  }
  if (/сравн|лучш|худш|рейтинг/.test(q)) {
    const first = f.comparables[0], last = f.comparables.at(-1);
    if (!first || !last) return `Нет данных для сравнения. ${source}`;
    return `Меньше всего удельных расходов у ${first.department.name} — ${money(first.perM2, 1)}/м², больше всего у ${last.department.name} — ${money(last.perM2, 1)}/м². Сравнение приведено к эталонной погоде и загрузке. ${source}`;
  }
  if (/эконом|совет|что делать|рекоменд/.test(q)) {
    return `Первые меры: ${f.recs.map((r) => `${r.title} — ${money(r.saving)}/год`).join("; ")}. ${source}`;
  }
  if (/прогноз|следующ/.test(q)) {
    return `Прогноз на ${monthLabel(f.forecast.next)} — ${money(f.forecast.value)} с доверительным диапазоном ${money(f.forecast.low)}…${money(f.forecast.high)}. ${source}`;
  }
  return `Сейчас в области данных «${f.user.name}» расход за ${monthLabel(f.month)} составляет ${money(f.net.totals.cost)}, потенциал экономии — ${money(f.recs.reduce((a, r) => a + r.saving, 0))}/год. Я объясняю только цифры, вычисленные сервисом. ${source}`;
}

/** Заготовка энергопаспорта отделения: реквизиты и EnPI за 12 месяцев. */
export function energyPassportRows(state = getState(), dep) {
  if (!dep) return [];
  const months = allMonths(state).slice(-12);
  const stats = months.map((m) => departmentStats(state, dep, m, { months }));
  const last = stats.at(-1);
  const avgPerM2 = stats.reduce((a, s) => a + s.perM2, 0) / Math.max(1, stats.length);
  const avgPerVisitor = stats.reduce((a, s) => a + s.perVisitor, 0) / Math.max(1, stats.length);
  const rows = [
    ["Раздел", "Показатель", "Значение", "Ед."],
    ["Общие сведения", "Объект", dep.name, ""],
    ["Общие сведения", "Адрес", `${regionOf(dep).name}, ${dep.address || ""}`, ""],
    ["Общие сведения", "Площадь", dep.area, "м²"],
    ["Общие сведения", "Этажность", dep.floors ?? "", "эт."],
    ["Общие сведения", "Режим работы", dep.schedule || "", ""],
    ["Общие сведения", "Ответственный", dep.responsible || "", ""],
    ["Общие сведения", "Энергопаспорт №", dep.custom?.passport || "", ""],
    ["Общие сведения", "Год капремонта", dep.custom?.renovationYear ?? "", ""],
    ["Нормативная база", "261-ФЗ, ГОСТ Р ИСО 50001", "учёт, EnPI, цикл PDCA", ""],
    ["EnPI", "Средний расход на площадь", avgPerM2.toFixed(2), "₽/м²/мес"],
    ["EnPI", "Средний расход на посетителя", avgPerVisitor.toFixed(2), "₽/чел./мес"],
    ["EnPI", "Отклонение последнего месяца от модели", last ? last.deviation.toFixed(1) : "", "%"],
    ["Период", "Месяц", "Стоимость, ₽", "Отклонение, %"],
  ];
  stats.forEach((s, i) => rows.push(["Период", months[i], s.cost.toFixed(2), s.deviation.toFixed(1)]));
  return rows;
}

export function exportRows(state = getState()) {
  const months = allMonths(state);
  const rows = [["Месяц", "Отделение", "Регион", "Ресурс", "Потребление", "Ед.", "Тариф", "Стоимость, ₽", "Ожидалось", "Отклонение, %", "Приведённое", "Качество"]];
  scopedDepartments(state).forEach((dep) => {
    months.forEach((month) => {
      applicableResources(state, dep).forEach((r) => {
        const meter = meterFor(state, dep.id, r);
        const detail = consumptionDetail(meter, month, months);
        if (detail.value == null) return;
        const region = regionOf(dep);
        const e = expectedFor(state, dep, r, month, {}, months.at(-1));
        const tariff = tariffFor(state, r, dep.regionId, month);
        const meta = resourceMeta(state, r);
        rows.push([
          month, dep.name, region.name, meta.name, detail.value.toFixed(2), meta.unit, tariff,
          (detail.value * tariff).toFixed(2), e.toFixed(2), e ? ((detail.value - e) / e * 100).toFixed(1) : "0",
          normalizeConsumption(dep, region, r, month, detail.value).toFixed(2), detail.status,
        ]);
      });
    });
  });
  return rows;
}

export { RESOURCE_META, SEASONS, monthLabel, monthNumber, clamp, money, pct, gasFactor };
