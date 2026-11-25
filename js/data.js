/* ============================================================
   Синтетические данные и локальное хранилище сервиса.
   Реальные данные не предоставляются — всё сгенерировано.
   ============================================================ */

import { expectedConsumption } from "./physics.js";
import { deepClone } from "./utils.js";

export const STORAGE_KEY = "postenergy_state_v1";

export const MONTHS = (() => {
  const list = [];
  let y = 2025, m = 11;
  for (let i = 0; i < 12; i += 1) {
    list.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return list;
})();

export const REGIONS = [
  {
    id: "moscow", name: "Москва", short: "МСК", zone: "умеренный климат",
    temps: [-6.5, -6.2, -1.4, 6.2, 13.1, 17.0, 19.2, 17.4, 11.5, 4.6, -1.8, -5.7],
    normTemps: [-6.9, -6.5, -1.1, 6.6, 13.5, 17.4, 19.6, 17.9, 11.8, 5.0, -2.0, -6.1],
  },
  {
    id: "novosibirsk", name: "Новосибирск", short: "НСК", zone: "резко континентальный",
    temps: [-14.2, -12.4, -5.1, 4.3, 12.6, 18.1, 20.4, 17.8, 11.2, 2.6, -7.4, -13.1],
    normTemps: [-15.0, -13.0, -5.6, 4.0, 12.2, 17.7, 19.9, 17.2, 10.8, 2.1, -8.1, -14.0],
  },
  {
    id: "krasnodar", name: "Краснодар", short: "КРД", zone: "тёплый",
    temps: [1.2, 2.4, 6.1, 12.8, 18.2, 22.4, 25.1, 24.6, 19.7, 13.6, 7.0, 2.6],
    normTemps: [0.8, 2.0, 5.8, 12.4, 17.8, 22.0, 24.7, 24.2, 19.3, 13.2, 6.5, 2.2],
  },
  {
    id: "murmansk", name: "Мурманск", short: "МРМ", zone: "северный",
    temps: [-10.1, -9.6, -6.2, -0.8, 5.4, 10.8, 13.6, 12.1, 7.6, 1.4, -5.1, -9.2],
    normTemps: [-10.8, -10.2, -6.8, -1.4, 5.0, 10.4, 13.2, 11.7, 7.2, 0.9, -5.8, -9.9],
  },
  {
    id: "sochi", name: "Сочи", short: "СЧИ", zone: "субтропический",
    temps: [6.2, 6.7, 9.1, 13.4, 17.6, 21.3, 24.2, 24.0, 20.8, 16.5, 11.4, 7.8],
    normTemps: [5.8, 6.4, 8.8, 13.0, 17.2, 21.0, 23.9, 23.7, 20.4, 16.1, 11.0, 7.4],
  },
];

export const REGION_MAP = Object.fromEntries(REGIONS.map((r) => [r.id, r]));

export const ROLES = [
  { id: "admin", name: "Администратор", short: "Админ", desc: "Полный доступ, справочники и API" },
  { id: "regional", name: "Региональный менеджер", short: "Регион", desc: "Сеть, сравнения и аналитика" },
  { id: "facility", name: "Служба эксплуатации", short: "Эксплуатация", desc: "Работы, показания и рекомендации" },
  { id: "manager", name: "Руководитель отделения", short: "Руководитель", desc: "Своё отделение и отчёты" },
  { id: "employee", name: "Сотрудник отделения", short: "Сотрудник", desc: "Показания и журнал работ" },
];

/* Права доступа к разделам. Обзор доступен всем. */
export const ROLE_TABS = {
  admin: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations", "dictionaries", "api"],
  regional: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations", "api"],
  facility: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations"],
  manager: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations"],
  employee: ["dashboard", "departments", "resources", "journal", "recommendations"],
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const VISITOR_SEASON = { 1: .92, 2: .95, 3: 1.0, 4: 1.02, 5: 1.05, 6: 1.08, 7: .88, 8: .82, 9: 1.04, 10: 1.02, 11: 1.0, 12: 1.18 };

const DEPARTMENTS = [
  { id: "o1", name: "Почтамт 101000", regionId: "moscow", type: "Почтамт", address: "ул. Мясницкая, 26", area: 148, floors: 2, schedule: "Пн–Пт 09:00–21:00, Сб 10:00–17:00", responsible: "Иванова М. С.", phone: "+7 (495) 777-01-01", visitorsPerDay: 240, staff: 8, doorType: "тамбур", ledShare: .85, heatSetpoint: 22, acSetpoint: 24, hasAc: true, hasGas: false, cleaningsPerWeek: 6, status: "Активно", custom: { cf1: "ЭП-2024-118", cf2: 2019, cf3: true } },
  { id: "o2", name: "Отделение 630001", regionId: "novosibirsk", type: "Отделение", address: "ул. Ленина, 12", area: 96, floors: 1, schedule: "Пн–Пт 09:00–20:00, Сб 10:00–16:00", responsible: "Петров А. В.", phone: "+7 (383) 220-14-02", visitorsPerDay: 155, staff: 5, doorType: "обычная", ledShare: .45, heatSetpoint: 23, acSetpoint: 24, hasAc: false, hasGas: true, cleaningsPerWeek: 5, status: "Активно", custom: { cf1: "ЭП-2021-074", cf2: 2014, cf3: false } },
  { id: "o3", name: "Отделение 125009", regionId: "moscow", type: "Отделение", address: "Тверская ул., 18", area: 210, floors: 2, schedule: "Пн–Пт 08:00–22:00, Сб 10:00–18:00", responsible: "Соколова Е. Н.", phone: "+7 (495) 777-03-03", visitorsPerDay: 310, staff: 11, doorType: "тамбур", ledShare: .70, heatSetpoint: 22, acSetpoint: 25, hasAc: true, hasGas: false, cleaningsPerWeek: 7, status: "Активно", custom: { cf1: "ЭП-2023-221", cf2: 2021, cf3: true } },
  { id: "o4", name: "Отделение 350000", regionId: "krasnodar", type: "Отделение", address: "ул. Красная, 44", area: 120, floors: 1, schedule: "Пн–Пт 09:00–20:00, Сб 09:00–15:00", responsible: "Кузнецова О. П.", phone: "+7 (861) 200-04-04", visitorsPerDay: 190, staff: 6, doorType: "обычная", ledShare: .60, heatSetpoint: 21, acSetpoint: 23, hasAc: true, hasGas: false, cleaningsPerWeek: 5, status: "Активно", custom: { cf1: "ЭП-2022-155", cf2: 2017, cf3: true } },
  { id: "o5", name: "Отделение 183001", regionId: "murmansk", type: "Отделение", address: "пр-т Ленина, 82", area: 84, floors: 1, schedule: "Пн–Пт 09:00–19:00, Сб 10:00–15:00", responsible: "Морозов Д. И.", phone: "+7 (815) 300-05-05", visitorsPerDay: 110, staff: 4, doorType: "обычная", ledShare: .50, heatSetpoint: 23, acSetpoint: 24, hasAc: false, hasGas: true, cleaningsPerWeek: 4, status: "Активно", custom: { cf1: "ЭП-2020-032", cf2: 2011, cf3: false } },
  { id: "o6", name: "Отделение 354000", regionId: "sochi", type: "Пункт выдачи", address: "ул. Навагинская, 9", area: 132, floors: 1, schedule: "Пн–Пт 09:00–21:00, Сб 10:00–18:00", responsible: "Григорян А. С.", phone: "+7 (862) 200-06-06", visitorsPerDay: 205, staff: 7, doorType: "открытая", ledShare: .80, heatSetpoint: 21, acSetpoint: 24, hasAc: true, hasGas: false, cleaningsPerWeek: 6, status: "Активно", custom: { cf1: "ЭП-2024-309", cf2: 2020, cf3: true } },
  { id: "o7", name: "Отделение 620014", regionId: "ekaterinburg" in REGION_MAP ? "ekaterinburg" : "novosibirsk", type: "Автоматизированное", address: "ул. Малышева, 21", area: 108, floors: 1, schedule: "Пн–Пт 08:00–21:00, Сб 10:00–16:00", responsible: "Белова Т. А.", phone: "+7 (343) 200-07-07", visitorsPerDay: 165, staff: 6, doorType: "тамбур", ledShare: .90, heatSetpoint: 22, acSetpoint: 24, hasAc: true, hasGas: false, cleaningsPerWeek: 5, status: "Активно", custom: { cf1: "ЭП-2025-011", cf2: 2023, cf3: false } },
  { id: "o8", name: "Сельское отделение 601010", regionId: "moscow", type: "Сельское отделение", address: "д. Большие Дворы, 7", area: 76, floors: 1, schedule: "Пн–Пт 09:00–18:00", responsible: "Орлов В. К.", phone: "+7 (496) 200-08-08", visitorsPerDay: 95, staff: 4, doorType: "обычная", ledShare: .35, heatSetpoint: 22, acSetpoint: 24, hasAc: true, hasGas: false, cleaningsPerWeek: 3, status: "Активно", custom: { cf1: "ЭП-2019-088", cf2: 2009, cf3: false } },
];

/* Регион Екатеринбурга добавим явно, чтобы не было «подмены» климата. */
REGIONS.push({
  id: "ekaterinburg", name: "Екатеринбург", short: "ЕКБ", zone: "умеренно континентальный",
  temps: [-11.6, -10.2, -4.1, 4.8, 12.1, 17.4, 19.6, 16.9, 10.6, 2.9, -6.1, -10.8],
  normTemps: [-12.2, -10.8, -4.7, 4.3, 11.6, 17.0, 19.2, 16.5, 10.2, 2.4, -6.8, -11.5],
});
REGION_MAP.ekaterinburg = REGIONS.at(-1);
DEPARTMENTS.find((d) => d.id === "o7").regionId = "ekaterinburg";

const ANOMALIES = {
  o2: { heat: { months: ["2025-12", "2026-01"], factor: 1.34 } },
  o3: { electricity: { months: ["2026-07", "2026-08", "2026-09"], factor: 1.38 } },
  o4: { water: { months: ["2026-07", "2026-08"], factor: 1.58 } },
  o5: { heat: { months: ["2025-11", "2025-12", "2026-01"], factor: 1.29 } },
  o7: { electricity: { months: ["2026-02"], factor: 0.78 } },
};

function isoDate(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function makeTasks() {
  const raw = [
    ["o1", "Поверка счётчика воды", "Поверка счётчика", -3, "Иванова М. С."],
    ["o3", "ТО кондиционера перед летом", "Техническое обслуживание", 2, "Соколова Е. Н."],
    ["o2", "Замена уплотнителя входной двери", "Ремонт", 5, "Петров А. В."],
    ["o4", "Проверка слива в санузле", "Ремонт", -1, "Кузнецова О. П."],
    ["o5", "Установка доводчика двери", "Ремонт", 8, "Морозов Д. И."],
    ["o6", "Уборка кассового зала", "Уборка", 0, "Григорян А. С."],
    ["o7", "Поверка теплосчётчика", "Поверка счётчика", 12, "Белова Т. А."],
    ["o8", "Замена ламп на LED", "Ремонт", 6, "Орлов В. К."],
    ["o1", "Проверка вентиляции", "Проверка вентиляции", 10, "Иванова М. С."],
    ["o3", "Уборка зоны выдачи", "Уборка", 1, "Соколова Е. Н."],
    ["o4", "ТО газового котла", "Техническое обслуживание", -6, "Кузнецова О. П."],
    ["o6", "Поверка счётчика электроэнергии", "Поверка счётчика", 14, "Григорян А. С."],
  ];
  return raw.map(([departmentId, title, type, offset, assignee], i) => ({
    id: `task_${i + 1}`,
    departmentId, title, type,
    dueDate: isoDate(offset),
    assignee,
    done: i === 5 || i === 9,
    priority: offset < 0 ? "Высокий" : offset <= 3 ? "Средний" : "Обычный",
    note: "",
  }));
}

export function createSeedState() {
  const rnd = mulberry32(20261125);
  const departments = DEPARTMENTS.map((d) => {
    const visitorsByMonth = {};
    MONTHS.forEach((key) => {
      const n = Number(key.slice(5, 7));
      visitorsByMonth[key] = Math.round(d.visitorsPerDay * VISITOR_SEASON[n] * (0.97 + rnd() * 0.06));
    });
    return {
      ...d,
      visitorsByMonth,
      openingsPerDay: Math.round(d.visitorsPerDay * 1.35 + d.staff * 4),
      photo: null,
    };
  });
  const depMap = Object.fromEntries(departments.map((d) => [d.id, d]));

  const meters = [];
  const resources = ["electricity", "heat", "water", "gas"];
  departments.forEach((dep, di) => {
    const used = resources.filter((r) => r !== "gas" || dep.hasGas);
    used.forEach((resource, ri) => {
      const region = REGION_MAP[dep.regionId];
      const initial = 1200 + di * 937 + ri * 421;
      let cumulative = initial;
      const readings = MONTHS.map((key) => {
        const expected = expectedConsumption(dep, region, resource, key).value;
        const noise = 1 + (rnd() - 0.5) * 0.055;
        const anomaly = ANOMALIES[dep.id]?.[resource]?.months.includes(key)
          ? ANOMALIES[dep.id][resource].factor
          : 1;
        cumulative += expected * noise * anomaly;
        return { month: key, value: Math.round(cumulative * 100) / 100 };
      });
      meters.push({
        id: `meter_${dep.id}_${resource}`,
        departmentId: dep.id,
        resource,
        name: `${{ electricity: "Эл. энергия", heat: "Тепло", water: "Хол. вода", gas: "Газ" }[resource]} · ввод 1`,
        tariff: null,
        initial,
        readings,
      });
    });
  });

  const state = {
    version: 1,
    settings: {
      role: "admin",
      theme: "dark",
      tab: "dashboard",
      departmentId: "all",
      resource: "all",
      month: MONTHS.at(-1),
      normalize: true,
      chartMode: "cost",
      journalMonth: new Date().toISOString().slice(0, 7),
    },
    departments,
    meters,
    tasks: makeTasks(),
    dictionaries: {
      objectTypes: ["Отделение", "Почтамт", "Пункт выдачи", "Сельское отделение", "Автоматизированное"],
      equipment: ["LED-освещение", "Кондиционер", "Газовый котёл", "Терморегулятор", "Тамбур-шлюз", "Видеонаблюдение", "Счётчик воды"],
      resources: ["electricity", "heat", "water", "gas"],
      works: ["Уборка", "Техническое обслуживание", "Поверка счётчика", "Ремонт", "Проверка вентиляции", "Замена ламп"],
      customFields: [
        { id: "cf1", name: "Энергопаспорт №", type: "text", target: "department" },
        { id: "cf2", name: "Год последнего капремонта", type: "number", target: "department" },
        { id: "cf3", name: "Есть солнечная сторона", type: "bool", target: "department" },
      ],
      tariffs: [
        { id: "tariff_el", resource: "electricity", regionId: "all", value: 8.85 },
        { id: "tariff_heat", resource: "heat", regionId: "all", value: 1840 },
        { id: "tariff_water", resource: "water", regionId: "all", value: 46.5 },
        { id: "tariff_gas", resource: "gas", regionId: "all", value: 13.9 },
        { id: "tariff_heat_msk", resource: "heat", regionId: "moscow", value: 2050 },
        { id: "tariff_el_nsk", resource: "electricity", regionId: "novosibirsk", value: 7.95 },
        { id: "tariff_heat_mrm", resource: "heat", regionId: "murmansk", value: 2240 },
      ],
    },
    recommendations: [],
    scenario: { heatSetpoint: 0, acSetpoint: 0, ledDelta: 0, doorDelta: 0, visitorsDelta: 0 },
    activity: [
      { ts: new Date().toISOString(), text: "Сервис инициализирован на синтетических данных (8 отделений, 12 месяцев)." },
    ],
  };
  void depMap;
  return state;
}

let state = loadState();
const listeners = new Set();

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createSeedState();
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 1 || !Array.isArray(parsed.departments)) return createSeedState();
    return parsed;
  } catch {
    return createSeedState();
  }
}

export function getState() {
  return state;
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn("Не удалось сохранить состояние:", err);
  }
}

export function updateState(mutator, meta = "") {
  mutator(state);
  if (meta) {
    state.activity ||= [];
    state.activity.unshift({ ts: new Date().toISOString(), text: meta });
    state.activity = state.activity.slice(0, 80);
  }
  persist();
  listeners.forEach((fn) => fn(state));
}

export function replaceState(next) {
  state = next;
  persist();
  listeners.forEach((fn) => fn(state));
}

export function resetState() {
  state = createSeedState();
  persist();
  listeners.forEach((fn) => fn(state));
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function snapshot() {
  return deepClone(state);
}

export function findDepartment(id) {
  return state.departments.find((d) => d.id === id) || null;
}

export function regionOf(dep) {
  return REGION_MAP[dep?.regionId] || REGIONS[0];
}
