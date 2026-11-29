/* ============================================================
   Синтетические данные и локальное хранилище сервиса.
   Реальные данные не предоставляются — всё сгенерировано.

   Важно: сид генерируется СОБСТВЕННЫМ генератором с независимыми
   коэффициентами и «скрытыми» факторами отделения. Модель из
   physics.js не участвует в генерации — иначе поиск аномалий был бы
   круговой проверкой.
   ============================================================ */

export const STORAGE_KEY = "postenergy_state_v2";

/* Фиксированная «сегодняшняя» дата проекта: конец ноября 2026.
   Используется в сиде вместо Date.now(), чтобы генератор был полностью
   детерминированным. Текущая дата интерфейса берётся из локального времени. */
export const PROJECT_TODAY = "2026-11-30";

function makeMonths(count = 36, endYear = 2026, endMonth = 11) {
  const list = [];
  let y = endYear, m = endMonth;
  for (let i = 0; i < count; i += 1) {
    list.unshift(`${y}-${String(m).padStart(2, "0")}`);
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
  }
  return list;
}

export const MONTHS = makeMonths();

export const REGIONS = [
  { id: "moscow", name: "Москва", short: "МСК", zone: "умеренный климат", temps: [-6.5,-6.2,-1.4,6.2,13.1,17.0,19.2,17.4,11.5,4.6,-1.8,-5.7], normTemps: [-6.9,-6.5,-1.1,6.6,13.5,17.4,19.6,17.9,11.8,5.0,-2.0,-6.1] },
  { id: "novosibirsk", name: "Новосибирск", short: "НСК", zone: "резко континентальный", temps: [-14.2,-12.4,-5.1,4.3,12.6,18.1,20.4,17.8,11.2,2.6,-7.4,-13.1], normTemps: [-15.0,-13.0,-5.6,4.0,12.2,17.7,19.9,17.2,10.8,2.1,-8.1,-14.0] },
  { id: "krasnodar", name: "Краснодар", short: "КРД", zone: "тёплый", temps: [1.2,2.4,6.1,12.8,18.2,22.4,25.1,24.6,19.7,13.6,7.0,2.6], normTemps: [0.8,2.0,5.8,12.4,17.8,22.0,24.7,24.2,19.3,13.2,6.5,2.2] },
  { id: "murmansk", name: "Мурманск", short: "МРМ", zone: "северный", temps: [-10.1,-9.6,-6.2,-0.8,5.4,10.8,13.6,12.1,7.6,1.4,-5.1,-9.2], normTemps: [-10.8,-10.2,-6.8,-1.4,5.0,10.4,13.2,11.7,7.2,0.9,-5.8,-9.9] },
  { id: "sochi", name: "Сочи", short: "СЧИ", zone: "субтропический", temps: [6.2,6.7,9.1,13.4,17.6,21.3,24.2,24.0,20.8,16.5,11.4,7.8], normTemps: [5.8,6.4,8.8,13.0,17.2,21.0,23.9,23.7,20.4,16.1,11.0,7.4] },
  { id: "ekaterinburg", name: "Екатеринбург", short: "ЕКБ", zone: "умеренно континентальный", temps: [-11.6,-10.2,-4.1,4.8,12.1,17.4,19.6,16.9,10.6,2.9,-6.1,-10.8], normTemps: [-12.2,-10.8,-4.7,4.3,11.6,17.0,19.2,16.5,10.2,2.4,-6.8,-11.5] },
];

export const REGION_MAP = Object.fromEntries(REGIONS.map((r) => [r.id, r]));

export const ROLES = [
  { id: "admin", name: "Администратор", short: "Админ", desc: "Полный доступ, справочники и API" },
  { id: "regional", name: "Региональный менеджер", short: "Регион", desc: "Свой регион, сравнения и аналитика" },
  { id: "facility", name: "Служба эксплуатации", short: "Эксплуатация", desc: "Работы, показания и рекомендации по сети" },
  { id: "manager", name: "Руководитель отделения", short: "Руководитель", desc: "Только своё отделение и отчёты" },
  { id: "employee", name: "Сотрудник отделения", short: "Сотрудник", desc: "Показания и работы своего отделения" },
];

export const ROLE_TABS = {
  admin: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations", "dictionaries", "api"],
  regional: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations", "api"],
  facility: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations"],
  manager: ["dashboard", "departments", "resources", "journal", "analytics", "recommendations"],
  employee: ["dashboard", "departments", "resources", "journal", "recommendations"],
};

/* Демо-пользователи. Пароли — демонстрационные, не секреты;
   реальные токены выдаёт сервер и хранит только в памяти процесса. */
export const DEMO_USERS = [
  { id: "u_admin", login: "admin", password: "demo123", name: "Администратор сети", role: "admin", departmentId: null, regionId: null },
  { id: "u_regional", login: "region", password: "demo123", name: "Региональный менеджер", role: "regional", departmentId: null, regionId: "moscow" },
  { id: "u_facility", login: "exploit", password: "demo123", name: "Служба эксплуатации", role: "facility", departmentId: null, regionId: null },
  { id: "u_manager", login: "manager", password: "demo123", name: "Руководитель отделения", role: "manager", departmentId: "dep_001", regionId: null },
  { id: "u_employee", login: "employee", password: "demo123", name: "Сотрудник отделения", role: "employee", departmentId: "dep_002", regionId: null },
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const STREETS = ["ул. Ленина", "ул. Мясницкая", "Тверская ул.", "ул. Красная", "пр-т Ленина", "ул. Навагинская", "ул. Малышева", "ул. Мира", "ул. Садовая", "ул. Центральная"];
const TYPE_LIST = ["Отделение", "Почтамт", "Пункт выдачи", "Сельское отделение", "Автоматизированное"];

function localISO(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function dateInMonth(key, day) {
  const [y, m] = key.split("-").map(Number);
  const d = Math.min(day, new Date(y, m, 0).getDate());
  return localISO(new Date(y, m - 1, d));
}

/* --- Независимый генератор показаний -------------------------------- */

function syntheticQuantity(dep, region, resource, key, hidden, rnd) {
  const month = Number(key.slice(5, 7)) - 1;
  const days = new Date(Number(key.slice(0, 4)), month + 1, 0).getDate();
  const temp = (region.temps[month] ?? 10) + (rnd() - 0.5) * 2.4;
  const hdd = Math.max(0, 19 - temp) * days;
  const cdd = Math.max(0, temp - 23) * days;
  const hours = dep.hoursBase * days;
  const occupancy = dep.visitorsPerDay * (hidden.visitMinutes / 60) / Math.max(1, dep.hoursBase);
  const visitorSeason = 0.86 + 0.22 * Math.sin((month - 2) / 12 * Math.PI * 2) + (month === 11 ? 0.18 : 0);
  const visitors = dep.visitorsPerDay * visitorSeason;

  if (resource === "electricity") {
    const light = dep.area * 7.8 * hours / 1000 * (1 - 0.42 * dep.ledShare) * (1 + Math.max(0, 17 - temp) / 90);
    const devices = (dep.staff * 0.38 + occupancy * 0.012) * hours * hidden.equipment;
    const cooling = dep.hasAc ? cdd * dep.area * 0.0092 * (1 + occupancy * 0.02) : 0;
    return Math.max(1, (light + devices + cooling) * hidden.meterBias * (0.96 + rnd() * 0.08));
  }
  if (resource === "heat" || resource === "gas") {
    const hdd21 = Math.max(0, 21 - temp) * days;
    const envelope = hdd21 * dep.area * 0.000032 * hidden.insulation;
    /* Инфильтрация: м³ × °C × 0,000335 = кВт·ч; 1163 кВт·ч = 1 Гкал.
       Коэффициенты здесь независимы от модели physics.js: это «скрытые»
       параметры отделения, которые модель должна выучить по истории. */
    const doorVolume = dep.doorType === "тамбур" ? 2.2 : dep.doorType === "открытая" ? 8 : 4.5;
    const door = dep.openingsPerDay * days * doorVolume * Math.max(0, 21 - temp) * 0.000335 * hidden.infiltration / 1163;
    const peopleCredit = Math.min(envelope + door, (occupancy * 28 + dep.staff * 95) * hours / 1000 / 1163);
    const gcal = Math.max(0, envelope + door - peopleCredit * 0.8) * hidden.meterBias * (0.95 + rnd() * 0.1);
    return resource === "gas" ? gcal * 135.9 * hidden.boiler : gcal;
  }
  if (resource === "water") {
    const q = (dep.staff * 0.052 + visitors * 0.0058) * days + (dep.cleaningsPerWeek || 4) * 0.17 * days / 7;
    return Math.max(0.5, q * hidden.leak * (0.94 + rnd() * 0.12));
  }
  return Math.max(0.1, dep.area * 0.0021 * days * hidden.equipment * (0.95 + rnd() * 0.1));
}

const QUALITY_EVENTS = {
  /* depIndex: { resource: { month: {type, factor} } } */
  3: { water: { "2025-07": { type: "скачок", factor: 1.75 }, "2025-08": { type: "скачок", factor: 1.65 } } },
  7: { electricity: { "2026-02": { type: "откат", factor: -0.06 }, "2026-03": { type: "пропуск" } } },
  12: { heat: { "2024-01": { type: "переполнение" } } },
  19: { gas: { "2025-12": { type: "скачок", factor: 1.42 }, "2026-01": { type: "скачок", factor: 1.38 } } },
  27: { electricity: { "2026-07": { type: "скачок", factor: 1.5 }, "2026-08": { type: "скачок", factor: 1.45 } } },
};

function makeDepartments(rnd) {
  const list = [];
  for (let i = 0; i < 120; i += 1) {
    const region = REGIONS[i % REGIONS.length];
    const visitors = 60 + Math.floor(rnd() * 260);
    const area = 68 + Math.floor(rnd() * 170);
    const hasGas = i % 9 === 0 || region.id === "novosibirsk" && i % 3 === 0;
    const hidden = {
      insulation: 0.82 + rnd() * 0.38,
      equipment: 0.78 + rnd() * 0.5,
      leak: i % 11 === 0 ? 1.45 + rnd() * 0.35 : 0.94 + rnd() * 0.12,
      meterBias: 0.96 + rnd() * 0.09,
      infiltration: 0.82 + rnd() * 0.42,
      boiler: 0.9 + rnd() * 0.16,
      visitMinutes: 4 + rnd() * 7,
    };
    list.push({
      id: `dep_${String(i + 1).padStart(3, "0")}`,
      name: `${["Отделение", "Почтамт", "Пункт выдачи"][i % 3]} ${100000 + i * 37}`,
      regionId: region.id,
      type: TYPE_LIST[i % TYPE_LIST.length],
      address: `${STREETS[i % STREETS.length]}, ${1 + (i % 89)}`,
      area,
      floors: 1 + (i % 3),
      schedule: ["Пн–Пт 09:00–18:00", "Пн–Пт 09:00–20:00, Сб 10:00–16:00", "Пн–Пт 08:00–21:00, Сб 10:00–17:00", "Ежедневно 09:00–18:00"][i % 4],
      hoursBase: [9, 9.6, 11.4, 9][i % 4],
      responsible: ["Иванова М. С.", "Петров А. В.", "Соколова Е. Н.", "Кузнецова О. П.", "Морозов Д. И.", "Белова Т. А."][i % 6],
      phone: `+7 (${100 + i % 900}) ${1000000 + i * 13}`,
      visitorsPerDay: visitors,
      visitorsByMonth: {},
      staff: 3 + (i % 9),
      doorType: ["тамбур", "обычная", "открытая"][i % 3],
      ledShare: Math.round((0.2 + rnd() * 0.7) * 100) / 100,
      heatSetpoint: Math.round((20 + rnd() * 3) * 2) / 2,
      acSetpoint: Math.round((23 + rnd() * 2) * 2) / 2,
      gasM3PerGcal: 135.9,
      hasAc: i % 3 !== 0,
      hasGas,
      openingsPerDay: 55 + Math.floor(rnd() * 190),
      cleaningsPerWeek: 3 + (i % 5),
      status: i % 23 === 0 ? "На ремонте" : "Активно",
      photo: null,
      custom: {
        passport: `ЭП-${2020 + i % 6}-${String(100 + i).padStart(4, "0")}`,
        renovationYear: 2008 + (i % 18),
        solarSide: i % 4 === 1,
      },
      hidden,
    });
    MONTHS.forEach((key) => {
      const month = Number(key.slice(5, 7));
      const season = { 1:.92, 2:.95, 3:1, 4:1.02, 5:1.05, 6:1.08, 7:.88, 8:.82, 9:1.04, 10:1.02, 11:1, 12:1.18 }[month];
      list.at(-1).visitorsByMonth[key] = Math.round(visitors * season * (0.97 + rnd() * 0.06));
    });
  }
  return list;
}

function makeMeters(departments, rnd) {
  const meters = [];
  departments.forEach((dep, di) => {
    const resources = ["electricity", "water", dep.hasGas ? "gas" : "heat"];
    resources.forEach((resource, ri) => {
      const multiplier = resource === "electricity" && di % 17 === 0 ? 30 : 1;
      const meter = {
        id: `meter_${dep.id}_${resource}`,
        departmentId: dep.id,
        resource,
        name: `${resource === "electricity" ? "Эл. энергия" : resource === "water" ? "Хол. вода" : resource === "gas" ? "Газ" : "Тепло"} · ввод ${ri + 1}`,
        initial: 1000 + di * 311 + ri * 157,
        multiplier,
        maxValue: 999999,
        replacedAt: di % 29 === 0 && resource === "electricity" ? "2025-06" : null,
        readings: [],
      };
      let cumulative = meter.initial;
      let wrapNext = false;
      MONTHS.forEach((key) => {
        if (meter.replacedAt === key) cumulative = 0;
        const event = QUALITY_EVENTS[di]?.[resource]?.[key];
        if (event?.type === "пропуск") return;
        const q = syntheticQuantity(dep, REGION_MAP[dep.regionId], resource, key, dep.hidden, rnd) * (event?.factor ?? 1);
        /* Счётчик показывает приведённые единицы; трансформаторный
           коэффициент применяется один раз — при расчёте расхода. */
        cumulative += q / multiplier;
        const wrapped = wrapNext;
        wrapNext = false;
        meter.readings.push({
          month: key,
          value: Math.round(cumulative * 100) / 100,
          takenAt: dateInMonth(key, 24 + Math.floor(rnd() * 5)),
          status: (wrapped ? "переполнение" : null) || event?.type || "ок",
          reset: meter.replacedAt === key || wrapped,
        });
        if (event?.type === "переполнение") {
          wrapNext = true;
          cumulative = 100 + q * 0.02 / multiplier;
        }
      });
      meters.push(meter);
    });
  });
  return meters;
}

function makeTasks(departments) {
  const types = ["Уборка", "Техническое обслуживание", "Поверка счётчика", "Ремонт", "Проверка вентиляции", "Замена ламп"];
  const out = [];
  for (let i = 0; i < 72; i += 1) {
    /* Первые две работы закрепляем за демо-отделениями ролей,
       чтобы фильтр «Моё отделение» и напоминания были видны сразу. */
    const dep = i < 2 ? departments[i] : departments[(i * 7) % departments.length];
    const offset = (i % 19) - 5;
    out.push({
      id: `task_${String(i + 1).padStart(3, "0")}`,
      departmentId: dep.id,
      title: `${types[i % types.length]} · ${dep.name}`,
      type: types[i % types.length],
      dueDate: localISO(new Date(new Date(`${PROJECT_TODAY}T12:00:00`).getTime() + offset * 86400000)),
      assignee: dep.responsible,
      contractor: i % 4 === 0 ? "ООО «ЭнергоСервис»" : "Своими силами",
      slaHours: 24 + (i % 4) * 12,
      laborMinutes: 20 + (i % 6) * 15,
      photoConfirm: i % 5 === 0,
      priority: offset < 0 ? "Высокий" : offset <= 3 ? "Средний" : "Обычный",
      done: i % 7 === 0,
      note: "",
    });
  }
  return out;
}

export function createSeedState() {
  const rnd = mulberry32(20261125);
  const departments = makeDepartments(rnd);
  const meters = makeMeters(departments, rnd);
  const resources = [
    { id: "electricity", name: "Электроэнергия", short: "Эл-во", unit: "кВт·ч", icon: "bolt", color: "#ffc93c", tariffUnit: "₽/кВт·ч", co2KgPerUnit: 0.45 },
    { id: "heat", name: "Тепло", short: "Тепло", unit: "Гкал", icon: "flame", color: "#ff6b6b", tariffUnit: "₽/Гкал", co2KgPerUnit: 200 },
    { id: "water", name: "Вода", short: "Вода", unit: "м³", icon: "water", color: "#4fd1c5", tariffUnit: "₽/м³", co2KgPerUnit: 0.3 },
    { id: "gas", name: "Газ", short: "Газ", unit: "м³", icon: "gas", color: "#a98bff", tariffUnit: "₽/м³", co2KgPerUnit: 2.0 },
  ];
  const tariffs = [];
  resources.forEach((r) => {
    const base = { electricity: 8.85, heat: 1840, water: 46.5, gas: 13.9 }[r.id] || 10;
    tariffs.push({ id: `t_${r.id}_old`, resource: r.id, regionId: "all", value: Math.round(base * 0.87 * 100) / 100, validFrom: "2023-12", validTo: "2025-12", vat: 20, dayZone: 1, nightZone: r.id === "electricity" ? 0.65 : null });
    tariffs.push({ id: `t_${r.id}_new`, resource: r.id, regionId: "all", value: base, validFrom: "2026-01", validTo: "2027-12", vat: 20, dayZone: 1, nightZone: r.id === "electricity" ? 0.55 : null });
  });
  [["heat", "moscow", 2050], ["electricity", "novosibirsk", 7.95], ["heat", "murmansk", 2240]].forEach(([resource, regionId, value], i) => {
    tariffs.push({ id: `t_region_${i}`, resource, regionId, value, validFrom: "2026-01", validTo: "2027-12", vat: 20, dayZone: 1, nightZone: null });
  });

  return {
    version: 2,
    revision: 0,
    settings: {
      role: "admin", userId: "u_admin", theme: "dark", tab: "dashboard",
      departmentId: "all", resource: "all", month: MONTHS.at(-1),
      /* Дата проекта в сиде фиксирована: контрольные числа и просроченные
         работы не меняются вместе с системным календарём. */
      today: PROJECT_TODAY,
      normalize: true, chartMode: "cost", journalMonth: PROJECT_TODAY.slice(0, 7),
    },
    users: DEMO_USERS.map((u) => ({ ...u })),
    departments,
    meters,
    tasks: makeTasks(departments),
    dictionaries: {
      objectTypes: [...TYPE_LIST],
      equipment: ["LED-освещение", "Кондиционер", "Газовый котёл", "Терморегулятор", "Тамбур-шлюз", "Видеонаблюдение", "Счётчик воды"],
      resources,
      works: ["Уборка", "Техническое обслуживание", "Поверка счётчика", "Ремонт", "Проверка вентиляции", "Замена ламп"],
      customFields: [
        { id: "passport", name: "Энергопаспорт №", type: "text", target: "department", affects: "" },
        { id: "renovationYear", name: "Год последнего капремонта", type: "number", target: "department", affects: "" },
        { id: "solarSide", name: "Солнечная сторона", type: "bool", target: "department", affects: "cooling" },
        { id: "sealDate", name: "Дата опломбирования", type: "date", target: "meter", affects: "" },
        { id: "workSla", name: "SLA, часы", type: "number", target: "task", affects: "" },
      ],
      tariffs,
    },
    recommendations: [],
    scenario: { heatSetpoint: 0, acSetpoint: 0, ledDelta: 0, doorDelta: 0, visitorsDelta: 0 },
    activity: [{ ts: `${PROJECT_TODAY}T09:00:00`, text: `Инициализировано: ${departments.length} отделений, ${MONTHS.length} месяцев, синтетический генератор v2.` }],
  };
}

const canStore = typeof window !== "undefined" && typeof localStorage !== "undefined";
let state = loadState();
const listeners = new Set();

function loadState() {
  if (!canStore) return createSeedState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createSeedState();
    const parsed = JSON.parse(raw);
    if (parsed?.version !== 2 || !Array.isArray(parsed.departments)) return createSeedState();
    return parsed;
  } catch { return createSeedState(); }
}

export function getState() { return state; }

function persist() {
  if (!canStore) return;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  catch (err) { console.warn("Не удалось сохранить состояние:", err); }
}

export function updateState(mutator, meta = "") {
  mutator(state);
  /* Инвалидация кэшей модели в офлайн-режиме: сервер делает то же через
     store.revision при каждой записи. */
  state.revision = (Number(state.revision) || 0) + 1;
  if (meta) {
    state.activity ||= [];
    state.activity.unshift({ ts: new Date().toISOString(), text: meta });
    state.activity = state.activity.slice(0, 100);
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

export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function snapshot() { return JSON.parse(JSON.stringify(state)); }
export function findDepartment(id) { return state.departments.find((d) => d.id === id) || null; }
export function regionOf(dep) { return REGION_MAP[dep?.regionId] || REGIONS[0]; }

/* --- Роли и область данных ------------------------------------------- */

export function currentUser(s = state) {
  return s.users?.find((u) => u.id === s.settings?.userId) || s.users?.[0] || DEMO_USERS[0];
}

export function scopedDepartments(s = state) {
  const user = currentUser(s);
  if (user.role === "admin" || user.role === "facility") return s.departments;
  if (user.role === "regional") return s.departments.filter((d) => d.regionId === user.regionId);
  return s.departments.filter((d) => d.id === user.departmentId);
}

export function isInScope(s, departmentId) {
  return scopedDepartments(s).some((d) => d.id === departmentId);
}

export function resourceMeta(s, id) {
  const custom = s.dictionaries?.resources?.find((r) => r.id === id || r === id);
  if (typeof custom === "object" && custom) return custom;
  return { id, name: String(id), short: String(id), unit: "ед.", icon: "file", color: "#8fa0bf", tariffUnit: "₽/ед.", co2KgPerUnit: 0.3 };
}
