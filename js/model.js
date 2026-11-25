/* ============================================================
   Бизнес-логика: агрегаты, аномалии, рекомендации, прогноз.
   ============================================================ */

import { MONTHS, REGION_MAP, getState, findDepartment, regionOf } from "./data.js";
import {
  RESOURCE_META, SEASONS, climate, monthNumber, monthLabel, seasonOf, daysInMonth,
  expectedConsumption, normalizeConsumption, deviation,
} from "./physics.js";
import { clamp, fmt, money, pct } from "./utils.js";

const RESOURCE_ORDER = ["electricity", "heat", "water", "gas"];
const DEFAULT_TARIFFS = { electricity: 8.85, heat: 1840, water: 46.5, gas: 13.9 };

export function allMonths(state = getState()) {
  const set = new Set(MONTHS);
  state.meters.forEach((m) => m.readings.forEach((r) => set.add(r.month)));
  if (state.settings?.month) set.add(state.settings.month);
  return Array.from(set).sort();
}

export function tariffFor(state = getState(), resource, regionId) {
  const list = (state.dictionaries?.tariffs || []).filter(
    (t) => t.resource === resource && (t.regionId === regionId || t.regionId === "all"),
  );
  const exact = list.find((t) => t.regionId === regionId);
  return exact?.value ?? list[0]?.value ?? DEFAULT_TARIFFS[resource] ?? 0;
}

export function meterFor(state, departmentId, resource) {
  return state.meters.find((m) => m.departmentId === departmentId && m.resource === resource) || null;
}

export function readingValue(meter, month) {
  return meter?.readings?.find((r) => r.month === month)?.value ?? null;
}

export function consumptionForMeter(meter, month, months = allMonths()) {
  if (!meter) return 0;
  const idx = months.indexOf(month);
  if (idx < 0) return 0;
  const cur = readingValue(meter, month);
  const prev = idx === 0 ? meter.initial : readingValue(meter, months[idx - 1]);
  if (cur == null || prev == null) return 0;
  return Math.max(0, cur - prev);
}

export function actualByResource(state, dep, month, months = allMonths()) {
  const out = {};
  RESOURCE_ORDER.forEach((resource) => {
    const meter = meterFor(state, dep.id, resource);
    out[resource] = meter ? consumptionForMeter(meter, month, months) : 0;
  });
  return out;
}

export function costOf(state, dep, resource, month, months = allMonths()) {
  const q = actualByResource(state, dep, month, months)[resource] || 0;
  return q * tariffFor(state, resource, dep.regionId);
}

export function departmentStats(state, dep, month, opts = {}) {
  const months = opts.months || allMonths(state);
  const region = REGION_MAP[dep.regionId] || regionOf(dep);
  const actual = actualByResource(state, dep, month, months);
  const expected = {};
  const normalized = {};
  const costs = {};
  let cost = 0, expectedCost = 0, normalizedCost = 0;
  const anomalies = [];

  RESOURCE_ORDER.forEach((resource) => {
    const meter = meterFor(state, dep.id, resource);
    if (!meter && !actual[resource]) return;
    const e = expectedConsumption(dep, region, resource, month).value;
    const a = actual[resource] || 0;
    const tariff = tariffFor(state, resource, dep.regionId);
    expected[resource] = e;
    costs[resource] = a * tariff;
    cost += a * tariff;
    expectedCost += e * tariff;
    const n = normalizeConsumption(dep, region, resource, month, a);
    normalized[resource] = n;
    normalizedCost += n * tariff;
    const d = deviation(dep, region, resource, month, a);
    if (d.level !== "ok" && e > 0) {
      anomalies.push({
        resource,
        level: d.level,
        deviation: d.value,
        expected: e,
        actual: a,
        reason: explainAnomaly(dep, resource, month, d.value, d.level),
      });
    }
  });

  const visitorsPerDay = dep.visitorsByMonth?.[month] || dep.visitorsPerDay || 1;
  const visitors = visitorsPerDay * daysInMonth(month);
  const valueToUse = opts.normalize ? normalizedCost : cost;
  const deviationCost = expectedCost > 0 ? (cost - expectedCost) / expectedCost * 100 : 0;

  return {
    department: dep,
    month,
    actual, expected, normalized, costs,
    cost, expectedCost, normalizedCost,
    deviation: deviationCost,
    displayCost: valueToUse,
    perM2: valueToUse / Math.max(1, dep.area),
    perVisitor: valueToUse / Math.max(1, visitors),
    anomalies,
    visitors,
    visitorsPerDay,
    season: seasonOf(month),
  };
}

function explainAnomaly(dep, resource, month, dev, level) {
  const season = seasonOf(month);
  if (resource === "heat" && dev > 0) {
    return dep.doorType === "тамбур"
      ? "Тепло выше модели: проверьте уставку и график отопления."
      : `Тепло выше модели: при ${climate(REGION_MAP[dep.regionId], month).temp.toFixed(1)} °C через входную дверь уходит больше воздуха. Проверьте доводчик и уплотнитель.`;
  }
  if (resource === "electricity" && dev > 0 && season.id === "summer") {
    return "Летний перерасход характерен для круглосуточной работы кондиционера. Проверьте расписание и уставку.";
  }
  if (resource === "water" && dev > 0) {
    return "Вода выше нормы при той же посещаемости — похоже на утечку или неисправный слив.";
  }
  if (resource === "gas" && dev > 0) {
    return "Газ выше модели: проверьте настройки котла и состояние Heat-обвязки.";
  }
  if (level === "low") {
    return "Потребление ниже модели: возможна заниженная передача показаний или ошибка счётчика.";
  }
  return "Отклонение от погодно-загрузочной модели требует проверки.";
}

export function networkStats(state, month, opts = {}) {
  const months = opts.months || allMonths(state);
  const deps = opts.departments || state.departments;
  const stats = deps.map((d) => departmentStats(state, d, month, { ...opts, months }));
  const totals = { cost: 0, expectedCost: 0, normalizedCost: 0, perM2: 0, perVisitor: 0, area: 0, visitors: 0, anomalies: 0 };
  const byResource = Object.fromEntries(RESOURCE_ORDER.map((r) => [r, 0]));
  stats.forEach((s) => {
    totals.cost += s.cost;
    totals.expectedCost += s.expectedCost;
    totals.normalizedCost += s.normalizedCost;
    totals.area += s.department.area;
    totals.visitors += s.visitors;
    totals.anomalies += s.anomalies.length;
    RESOURCE_ORDER.forEach((r) => { byResource[r] += s.actual[r] || 0; });
  });
  totals.perM2 = (opts.normalize ? totals.normalizedCost : totals.cost) / Math.max(1, totals.area);
  totals.perVisitor = (opts.normalize ? totals.normalizedCost : totals.cost) / Math.max(1, totals.visitors);
  totals.deviation = totals.expectedCost > 0 ? (totals.cost - totals.expectedCost) / totals.expectedCost * 100 : 0;
  return { stats, totals, byResource, months };
}

export function monthlySeries(state, opts = {}) {
  const months = opts.months || allMonths(state);
  const deps = opts.departmentId && opts.departmentId !== "all"
    ? state.departments.filter((d) => d.id === opts.departmentId)
    : state.departments;
  const resource = opts.resource || "all";
  const normalize = opts.normalize ?? true;
  return months.map((month) => {
    const row = { month, actual: 0, expected: 0, normalized: 0, cost: 0, expectedCost: 0, normalizedCost: 0, quantity: 0 };
    deps.forEach((dep) => {
      const s = departmentStats(state, dep, month, { months, normalize });
      row.cost += s.cost;
      row.expectedCost += s.expectedCost;
      row.normalizedCost += s.normalizedCost;
      RESOURCE_ORDER.forEach((r) => {
        if (resource !== "all" && r !== resource) return;
        const tariff = tariffFor(state, r, dep.regionId);
        row.quantity += (s.actual[r] || 0);
        row.actual += (s.actual[r] || 0) * tariff;
        row.expected += (s.expected[r] || 0) * tariff;
        row.normalized += (s.normalized[r] || 0) * tariff;
      });
    });
    return row;
  });
}

export function anomalyList(state, months = allMonths(state)) {
  const out = [];
  months.forEach((month) => {
    state.departments.forEach((dep) => {
      const s = departmentStats(state, dep, month, { months });
      s.anomalies.forEach((a) => out.push({
        ...a,
        month,
        departmentId: dep.id,
        departmentName: dep.name,
        region: dep.regionId,
      }));
    });
  });
  return out.sort((a, b) => Math.abs(b.deviation) - Math.abs(a.deviation));
}

/* --- Рекомендации ------------------------------------------------------ */

function sumParts(state, dep, months, resource, partName, factor = 1, opts = {}) {
  const region = REGION_MAP[dep.regionId] || regionOf(dep);
  return months.reduce((sum, month) => {
    const model = expectedConsumption(dep, region, resource, month, opts);
    return sum + (model.parts[partName] || 0) * factor;
  }, 0);
}

function annualize(value, months) {
  return months.length ? value * 12 / months.length : value;
}

export function recommendations(state, opts = {}) {
  const months = opts.months || allMonths(state).slice(-12);
  const deps = opts.departments || state.departments;
  const adopted = new Set(state.recommendations || []);
  const rules = [];

  const doorSaving = deps.filter((d) => d.doorType !== "тамбур").reduce((sum, dep) => {
    const heat = sumParts(state, dep, months, "heat", "door", 0.62) * tariffFor(state, "heat", dep.regionId);
    return sum + heat;
  }, 0);
  rules.push({
    id: "vestibule", icon: "door", title: "Тамбур-шлюз и доводчик на входе",
    action: "Установить доводчик, уплотнитель и шлюз тамбура в отделениях с обычной дверью.",
    why: "Зимой каждый цикл открывания впускает холодный воздух. Модель учитывает объём за цикл, число открываний и разницу температур.",
    saving: annualize(doorSaving, months), scope: `${deps.filter((d) => d.doorType !== "тамбур").length} отделений`,
    confidence: "высокая", payback: "6–14 мес.",
  });

  const setpointSaving = deps.filter((d) => (d.heatSetpoint || 22) > 21).reduce((sum, dep) => {
    const delta = dep.heatSetpoint - 21;
    return sum + sumParts(state, dep, months, "heat", "envelope", 0.06 * delta) * tariffFor(state, "heat", dep.regionId);
  }, 0);
  rules.push({
    id: "setpoint", icon: "thermometer", title: "Отопление: −1 °C к уставке",
    action: "Снизить уставку до 21 °C в рабочее время, ночью и в выходные — до 18 °C.",
    why: "Каждый градус ниже уставки уменьшает теплопотери через ограждения примерно на 6%. Комфорт посетителей сохраняется.",
    saving: annualize(setpointSaving, months), scope: `${deps.filter((d) => (d.heatSetpoint || 22) > 21).length} отделений`,
    confidence: "высокая", payback: "немедленно",
  });

  const ledSaving = deps.reduce((sum, dep) => {
    const delta = Math.max(0, 0.9 - (dep.ledShare || 0));
    return sum + sumParts(state, dep, months, "electricity", "lighting", 0.55 * delta) * tariffFor(state, "electricity", dep.regionId);
  }, 0);
  rules.push({
    id: "led", icon: "bulb", title: "Завершить переход на LED",
    action: "Заменить остатки люминесцентных ламп, установить датчики присутствия в подсобках.",
    why: "Светодиоды потребляют на ~55% меньше при том же световом потоке; зимой свет включён дольше, эффект выше.",
    saving: annualize(ledSaving, months), scope: `${deps.filter((d) => (d.ledShare || 0) < 0.9).length} отделений`,
    confidence: "высокая", payback: "8–18 мес.",
  });

  const acSaving = deps.filter((d) => d.hasAc).reduce((sum, dep) => {
    return sum + (
      sumParts(state, dep, months, "electricity", "cooling", 0.11) +
      sumParts(state, dep, months, "electricity", "peopleCooling", 0.08)
    ) * tariffFor(state, "electricity", dep.regionId);
  }, 0);
  rules.push({
    id: "ac", icon: "sun", title: "Кондиционер: +1 °C и расписание",
    action: "Поднять уставку на 1 °C, запретить работу в нерабочие часы, включить режим «visit» в час пик.",
    why: "Летом внутреннее тепло от людей и кассового оборудования добавляет нагрузку. +1 °C даёт ~11% экономии охлаждения.",
    saving: annualize(acSaving, months), scope: `${deps.filter((d) => d.hasAc).length} отделений`,
    confidence: "средняя", payback: "1–3 мес.",
  });

  const allAnomalies = anomalyList(state, months);
  const leakDeps = deps.filter((dep) => allAnomalies.some(
    (a) => a.departmentId === dep.id && a.resource === "water" && a.level === "high",
  ));
  const leakSaving = leakDeps.reduce((sum, dep) => {
    const excess = months.reduce((acc, month) => {
      const s = departmentStats(state, dep, month, { months });
      return acc + Math.max(0, (s.actual.water || 0) - (s.expected.water || 0));
    }, 0);
    return sum + excess * tariffFor(state, "water", dep.regionId);
  }, 0);
  rules.push({
    id: "water", icon: "water", title: "Устранить утечки воды",
    action: "Проверить сливы, краны и соединения в санузлах и зонах уборки, поставить счётчик на отдельный ввод.",
    why: "Аномалия воды сохраняется несколько месяцев при стабильной посещаемости — это признак утечки, а не роста нагрузки.",
    saving: annualize(leakSaving, months), scope: `${leakDeps.length} отделений`,
    confidence: "высокая", payback: "немедленно",
  });

  const overdue = state.tasks.filter((t) => !t.done && t.type === "Поверка счётчика" && t.dueDate < new Date().toISOString().slice(0, 10));
  const meterSaving = overdue.reduce((sum, t) => {
    const dep = findDepartment(t.departmentId);
    if (!dep) return sum;
    const cost = months.reduce((acc, month) => acc + RESOURCE_ORDER.reduce(
      (a, r) => a + costOf(state, dep, r, month, months), 0,
    ), 0);
    return sum + cost * 0.018;
  }, 0);
  rules.push({
    id: "metering", icon: "target", title: "Поверка счётчиков и сверка тарифов",
    action: "Закрыть просроченные поверки, сверить тарифы в справочнике с договорами ресурсоснабжения.",
    why: "Погрешность неповеренного счётчика и устаревший тариф дают систематическую ошибку в расчётах и счетах.",
    saving: annualize(meterSaving, months), scope: `${overdue.length} просроченных поверок`,
    confidence: "средняя", payback: "1 мес.",
  });

  const nightSaving = deps.reduce((sum, dep) => sum + (
    sumParts(state, dep, months, "electricity", "equipment", 0.15) +
    sumParts(state, dep, months, "electricity", "terminals", 0.10)
  ) * tariffFor(state, "electricity", dep.regionId), 0);
  rules.push({
    id: "night", icon: "clock", title: "Ночной режим оборудования",
    action: "Ввести таймеры на терминалы, освещение витрин и оргтехнику вне рабочего времени.",
    why: "Оборудование продолжает потреблять после закрытия; зимой к этому добавляется удлинённый световой день.",
    saving: annualize(nightSaving, months), scope: `${deps.length} отделений`,
    confidence: "средняя", payback: "2–6 мес.",
  });

  const sunny = deps.filter((d) => d.custom?.cf3);
  const shadeSaving = sunny.reduce((sum, dep) => sum + sumParts(state, dep, months, "electricity", "cooling", 0.18)
    * tariffFor(state, "electricity", dep.regionId), 0);
  rules.push({
    id: "shade", icon: "sun", title: "Солнцезащита витрин",
    action: "Установить шторы/плёнку на солнечной стороне, перенести стеллажи от стекла.",
    why: "Инсоляция летом увеличивает нагрузку на кондиционер и вызывает перегрев рабочей зоны.",
    saving: annualize(shadeSaving, months), scope: `${sunny.length} отделений`,
    confidence: "низкая", payback: "6–12 мес.",
  });

  return rules
    .map((r) => ({ ...r, adopted: adopted.has(r.id) }))
    .sort((a, b) => b.saving - a.saving);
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
  let baseCost = 0, newCost = 0, baseCo2 = 0, newCo2 = 0;
  state.departments.forEach((dep) => {
    const region = REGION_MAP[dep.regionId] || regionOf(dep);
    RESOURCE_ORDER.forEach((resource) => {
      const tariff = tariffFor(state, resource, dep.regionId);
      const factor = { electricity: 0.45, heat: 0.2, gas: 0.002, water: 0 };
      months.forEach((month) => {
        const b = expectedConsumption(dep, region, resource, month).value;
        const n = expectedConsumption(dep, region, resource, month, options).value;
        baseCost += b * tariff;
        newCost += n * tariff;
        baseCo2 += b * factor[resource];
        newCo2 += n * factor[resource];
      });
    });
  });
  return {
    saving: Math.max(0, baseCost - newCost),
    baseCost,
    newCost,
    co2: Math.max(0, baseCo2 - newCo2) / 1000,
    percent: baseCost > 0 ? (baseCost - newCost) / baseCost * 100 : 0,
  };
}

/* --- Прогноз и помощник ------------------------------------------------ */

export function nextMonthKey(months = allMonths()) {
  const last = months.at(-1);
  if (!last) return "2026-11";
  let y = Number(last.slice(0, 4));
  let m = Number(last.slice(5, 7)) + 1;
  if (m > 12) { m = 1; y += 1; }
  return `${y}-${String(m).padStart(2, "0")}`;
}

export function forecast(state, departmentId = "all", resource = "all") {
  const months = allMonths(state);
  const deps = departmentId === "all" ? state.departments : state.departments.filter((d) => d.id === departmentId);
  const keys = RESOURCE_ORDER.filter((r) => resource === "all" || r === resource);
  const next = nextMonthKey(months);
  let total = 0, lastValue = 0;
  deps.forEach((dep) => {
    keys.forEach((r) => {
      const meter = meterFor(state, dep.id, r);
      if (!meter) return;
      const values = months.slice(-6).map((m) => consumptionForMeter(meter, m, months));
      if (!values.length) return;
      const n = values.length;
      const meanX = (n - 1) / 2;
      const meanY = values.reduce((a, b) => a + b, 0) / n;
      let num = 0, den = 0;
      values.forEach((v, i) => { num += (i - meanX) * (v - meanY); den += (i - meanX) ** 2; });
      const slope = den ? num / den : 0;
      const trend = Math.max(0, meanY + slope);
      const region = REGION_MAP[dep.regionId] || regionOf(dep);
      const expectedNext = expectedConsumption(dep, region, r, next).value;
      const expectedLast = expectedConsumption(dep, region, r, months.at(-1)).value;
      const climateRatio = expectedLast > 0 ? expectedNext / expectedLast : 1;
      const value = trend * clamp(climateRatio, 0.5, 2.2);
      total += value * tariffFor(state, r, dep.regionId);
      lastValue += values.at(-1) * tariffFor(state, r, dep.regionId);
    });
  });
  return { next, value: total, previous: lastValue, change: lastValue ? (total - lastValue) / lastValue * 100 : 0 };
}

export function assistantAnswer(state, question) {
  const q = question.toLowerCase();
  const months = allMonths(state).slice(-12);
  const net = networkStats(state, months.at(-1), { months, normalize: true });
  const winterMonths = months.filter((m) => [12, 1, 2].includes(monthNumber(m)));

  if (/зим|двер|холод|тамбур|сквозняк/.test(q)) {
    const loss = state.departments.reduce((sum, dep) => {
      const region = REGION_MAP[dep.regionId] || regionOf(dep);
      return sum + winterMonths.reduce((a, m) => a + expectedConsumption(dep, region, "heat", m).parts.door, 0)
        * tariffFor(state, "heat", dep.regionId);
    }, 0);
    return `Зимой главный «скрытый» расход — инфильтрация через вход. По модели, за отопительный сезон отделения с обычной дверью теряют около ${money(loss)} тепла. При −15 °C и 300 открываниях в день только один цикл впускает до 4,5 м³ воздуха; доводчик и тамбур снижают объём примерно на 60%. Плюс чем больше людей в зале, тем меньше отопления требуется: внутренние тепловыделения мы вычитаем из баланса.`;
  }
  if (/люд|посетит|жар|кондиц|лет/.test(q)) {
    const summer = months.filter((m) => [6, 7, 8].includes(monthNumber(m)));
    const heatGain = state.departments.reduce((sum, dep) => {
      const region = REGION_MAP[dep.regionId] || regionOf(dep);
      return sum + summer.reduce((a, m) => a + expectedConsumption(dep, region, "electricity", m).parts.peopleCooling, 0);
    }, 0);
    return `Летом люди — это дополнительная тепловая нагрузка: в среднем 100 Вт на сотрудника и 30–35 Вт на посетителя. За лето сеть получает около ${fmt(heatGain)} кВт·ч внутреннего тепла, которое «догоняет» кондиционер. Зимой тот же эффект, наоборот, экономит примерно 0,1–0,3 Гкал в месяц. Поэтому сравнение месяцев без нормализации по погоде и посещаемости некорректно.`;
  }
  if (/аномал|перерасход|ошибк/.test(q)) {
    const top = anomalyList(state, months).slice(0, 3);
    if (!top.length) return "Аномалий за последние 12 месяцев не обнаружено — все отделения укладываются в погодно-загрузочный коридор.";
    return `Топ аномалий: ${top.map((a) => `${a.departmentName}, ${monthLabel(a.month)} — ${a.resource === "water" ? "вода" : a.resource === "heat" ? "тепло" : "эл-во"} ${pct(a.deviation)} (${a.reason})`).join("; ")}.`;
  }
  if (/сравн|лучш|худш|рейтинг/.test(q)) {
    const sorted = [...net.stats].sort((a, b) => a.perM2 - b.perM2);
    return `По удельной стоимости на м² лидирует ${sorted[0].department.name} — ${money(sorted[0].perM2, 1)}/м². Наибольшие расходы у ${sorted.at(-1).department.name} — ${money(sorted.at(-1).perM2, 1)}/м². Сравнение приведено к эталонной погоде и загрузке, поэтому города сопоставимы.`;
  }
  if (/эконом|совет|что делать|рекоменд/.test(q)) {
    const top = recommendations(state, { months }).slice(0, 3);
    return `Три быстрых эффекта: ${top.map((r) => `${r.title} — ${money(r.saving)}/год`).join("; ")}. Общий потенциал сценария на панели «Рекомендации» — ${money(scenarioSavings(state).saving)}/год.`;
  }
  if (/прогноз|следующ/.test(q)) {
    const f = forecast(state);
    return `Прогноз на ${monthLabel(f.next)} — около ${money(f.value)} по сети. Это ${pct(f.change)} к последнему полному месяцу с учётом климата и тренда.`;
  }
  return `Я считаю по погодно-загрузочной модели: сравниваю фактические показания с ожидаемыми для температуры, числа посетителей и открываний двери. Сейчас сеть тратит ${money(net.totals.cost)} в месяц, из них ${money(scenarioSavings(state).saving)}/год потенциально можно сэкономить. Спросите про зиму, посетителей, аномалии, сравнение отделений или прогноз.`;
}

export function exportRows(state = getState()) {
  const months = allMonths(state);
  const rows = [["Месяц", "Отделение", "Регион", "Ресурс", "Потребление", "Ед.", "Тариф", "Стоимость, ₽", "Ожидалось", "Отклонение, %", "Приведённое"]];
  state.departments.forEach((dep) => {
    const region = REGION_MAP[dep.regionId] || regionOf(dep);
    months.forEach((month) => {
      RESOURCE_ORDER.forEach((r) => {
        const meter = meterFor(state, dep.id, r);
        if (!meter) return;
        const a = consumptionForMeter(meter, month, months);
        const e = expectedConsumption(dep, region, r, month).value;
        rows.push([
          month, dep.name, region.name, RESOURCE_META[r].name,
          a.toFixed(2), RESOURCE_META[r].unit, tariffFor(state, r, dep.regionId),
          (a * tariffFor(state, r, dep.regionId)).toFixed(2),
          e.toFixed(2), e ? ((a - e) / e * 100).toFixed(1) : "0",
          normalizeConsumption(dep, region, r, month, a).toFixed(2),
        ]);
      });
    });
  });
  return rows;
}

export { RESOURCE_ORDER, SEASONS, RESOURCE_META, monthLabel, monthNumber };
