/* ============================================================
   Почта·Энерго — HTTP-сервер без внешних зависимостей.
   Отдаёт интерфейс по белому списку и реализует /api/*:
   сессии, роли, CRUD, аналитику, экспорт, импорт и ИИ-адаптер.
   Хранилище — JSON-файл с атомарной записью и резервной копией.
   ============================================================ */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  createSeedState, REGION_MAP, PROJECT_TODAY, scopedDepartments,
} from "./js/data.js";
import {
  allMonths, networkStats, monthlySeries, anomalyList, recommendations,
  scenarioSavings, forecast, exportRows, departmentStats, assistantFacts, assistantAnswer,
} from "./js/model.js";
import { toCSV } from "./js/utils.js";

const execFileAsync = promisify(execFile);
const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 8080;
const dataFile = process.env.DATA_FILE || path.join(root, "data", "store.json");
const sessionTtlMs = 8 * 60 * 60 * 1000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};
const STATIC_ALLOW = new Set(["/index.html", "/styles.css", "/openapi.json"]);
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'",
};

/* --- Хранилище -------------------------------------------------------- */

function saveStore(value) {
  try {
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    /* Компактная запись: файл состояния ~2,5 МБ, отступы только увеличивают
       объём передаваемых данных и время записи. */
    value.revision = (Number(value.revision) || 0) + 1;
    const temp = `${dataFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value), "utf8");
    fs.renameSync(temp, dataFile);
    try { fs.copyFileSync(dataFile, `${dataFile}.bak`); } catch { /* копия необязательна */ }
  } catch (err) {
    throw new Error(`Не удалось записать хранилище ${dataFile}: ${err.message}. Проверьте права доступа к каталогу данных.`);
  }
}

function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    if (validateState(parsed)) {
      /* Старые демо-состояния получают ту же дату проекта, что и свежий сид:
         иначе сумма рекомендаций зависела бы от дня запуска сервера. */
      const hadToday = Boolean(parsed.settings.today);
      parsed.settings.today ||= PROJECT_TODAY;
      const migrated = applyDemoPassword(migratePasswords(parsed));
      if (!hadToday || migrated !== parsed) saveStore(migrated);
      return migrated;
    }
  } catch (err) {
    if (err.code === "EACCES" || err.code === "EPERM") {
      throw new Error(`Нет доступа к хранилищу ${dataFile}: ${err.message}. Проверьте права доступа к тому с данными.`);
    }
    console.warn("Не удалось прочитать хранилище, используется сид:", err.message);
  }
  const seed = applyDemoPassword(migratePasswords(createSeedState()));
  saveStore(seed);
  return seed;
}

let store = loadStore();
const sessions = new Map();
/* Один state на пользователя и ревизию: кэши модели (separate файл model.js)
   из model.js переживают повторные HTTP-запросы, пока данные не изменились. */
const scopedStates = new Map();
const SCOPED_STATE_LIMIT = 24;

/* Ограничение попыток входа: 5 неудач на логин+IP за 5 минут. */
const loginAttempts = new Map();
const loginLimit = { attempts: 5, windowMs: 5 * 60 * 1000 };

function checkLoginLimit(req, loginName) {
  const ip = req.socket?.remoteAddress || "unknown";
  const key = `${loginName}|${ip}`;
  const now = Date.now();
  const state = loginAttempts.get(key);
  if (!state || state.until <= now) {
    loginAttempts.set(key, { count: 0, until: now + loginLimit.windowMs });
    return loginAttempts.get(key);
  }
  if (state.count >= loginLimit.attempts) {
    throw apiError("Слишком много неудачных попыток входа. Повторите через 5 минут.", 429);
  }
  return state;
}

/* Кэш тяжёлых аналитических вызовов. Ключ включает ревизию хранилища,
   поэтому после любой записи результат пересчитывается. */
const analyticsCache = new Map();
const ANALYTICS_CACHE_LIMIT = 120;

function cachedAnalytics(user, p, q, compute) {
  const key = `${user.id}|${store.revision || 0}|${p}|${q.toString()}`;
  if (analyticsCache.has(key)) return analyticsCache.get(key);
  const value = compute();
  if (analyticsCache.size >= ANALYTICS_CACHE_LIMIT) analyticsCache.clear();
  analyticsCache.set(key, value);
  return value;
}

/* --- Пароли: только scrypt-хэши, сравнение в постоянное время ----------- */

export function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  return `scrypt$${salt}$${crypto.scryptSync(String(password), salt, 64).toString("hex")}`;
}

export function verifyPassword(stored, password) {
  if (typeof stored !== "string" || !stored.startsWith("scrypt$")) return false;
  const [, salt, expected] = stored.split("$");
  if (!salt || !expected) return false;
  const actual = crypto.scryptSync(String(password ?? ""), salt, 64);
  const expectedBuffer = Buffer.from(expected, "hex");
  return expectedBuffer.length === actual.length && crypto.timingSafeEqual(actual, expectedBuffer);
}

function migratePasswords(value) {
  let changed = false;
  const users = value.users.map((u) => {
    if (typeof u.password !== "string") return u;
    const { password, ...safe } = u;
    changed = true;
    return { ...safe, passwordHash: hashPassword(password) };
  });
  return changed ? { ...value, users } : value;
}

/* Пароль демо-пользователей можно заменить на деплое переменной DEMO_PASSWORD.
   Хранится только scrypt-хэш; при совпадении с окружением хэш не трогаем. */
function applyDemoPassword(value) {
  const password = process.env.DEMO_PASSWORD;
  if (!password) return value;
  let changed = false;
  const users = value.users.map((u) => {
    if (verifyPassword(u.passwordHash, password)) return u;
    changed = true;
    const { password: _plain, ...safe } = u;
    return { ...safe, passwordHash: hashPassword(password) };
  });
  return changed ? { ...value, users } : value;
}

function publicUser(user) {
  return {
    id: user.id, name: user.name, role: user.role,
    regionId: user.regionId ?? null, departmentId: user.departmentId ?? null,
  };
}

function validateState(value) {
  if (!value || typeof value !== "object" || value.version !== 2) return false;
  return ["departments", "meters", "tasks", "users"].every((key) => Array.isArray(value[key]))
    && value.dictionaries && ["objectTypes", "equipment", "resources", "works", "customFields", "tariffs"]
      .every((key) => Array.isArray(value.dictionaries[key]))
    && value.settings && typeof value.settings === "object";
}

function assertState(value) {
  if (!validateState(value)) throw apiError("Некорректная структура состояния", 400);
  return value;
}

function apiError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/* --- Авторизация и права ---------------------------------------------- */

function issueToken(user) {
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, { userId: user.id, expires: Date.now() + sessionTtlMs });
  return token;
}

function contextOf(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const session = sessions.get(token);
  if (!session || session.expires < Date.now()) return null;
  const user = store.users.find((u) => u.id === session.userId);
  return user ? { user, token } : null;
}

function requireContext(req) {
  const ctx = contextOf(req);
  if (!ctx) throw apiError("Требуется авторизация", 401);
  return ctx;
}

function requireWrite(user) {
  if (!["admin", "facility", "regional", "manager", "employee"].includes(user.role)) {
    throw apiError("Роль не имеет права изменения", 403);
  }
}

function requireAdmin(user) {
  if (user.role !== "admin") throw apiError("Только администратор может изменять справочники", 403);
}

function requireAnalytics(user) {
  if (user.role === "employee") throw apiError("Вашей роли недоступна аналитика сети", 403);
}

function canAccess(user, dep) {
  if (!dep) return false;
  if (user.role === "admin" || user.role === "facility") return true;
  if (user.role === "regional") return dep.regionId === user.regionId;
  return dep.id === user.departmentId;
}

function scopedState(user) {
  const key = `${user.id}|${store.revision || 0}`;
  if (scopedStates.has(key)) return scopedStates.get(key);
  const virtual = { ...store, users: [user], settings: { ...store.settings, userId: user.id } };
  const deps = scopedDepartments(virtual);
  const ids = new Set(deps.map((d) => d.id));
  const value = {
    ...store,
    settings: { ...store.settings, userId: user.id, role: user.role },
    departments: deps,
    meters: store.meters.filter((m) => ids.has(m.departmentId)),
    tasks: store.tasks.filter((t) => ids.has(t.departmentId)),
    activity: store.activity || [],
    /* Пароли и хэши никогда не покидают сервер. */
    users: [publicUser(user)],
  };
  if (scopedStates.size >= SCOPED_STATE_LIMIT) scopedStates.delete(scopedStates.keys().next().value);
  scopedStates.set(key, value);
  return value;
}

function scopedMeter(user, meterId) {
  const meter = store.meters.find((m) => m.id === meterId);
  if (!meter || !canAccess(user, store.departments.find((d) => d.id === meter.departmentId))) {
    throw apiError("Счётчик недоступен для вашей роли", 404);
  }
  return meter;
}

/* --- HTTP-утилиты ------------------------------------------------------ */

function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""), "utf8");
  res.writeHead(status, { "Content-Type": type, "Content-Length": payload.length, "Cache-Control": "no-store", ...SECURITY_HEADERS, ...extra });
  res.end(payload);
}

function json(res, status, data) { send(res, status, JSON.stringify(data)); }

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw apiError("Слишком большой запрос", 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); } catch { throw apiError("Ожидается корректный JSON", 400); }
}

function fail(res, err) {
  const status = err?.status || 500;
  if (status >= 500) console.error(err);
  json(res, status, { error: status >= 500 ? "Внутренняя ошибка сервера" : err.message, status });
}

/* --- Проверки сущностей ------------------------------------------------ */

/* Белые списки полей: id, роль, область данных и показания меняются
   только специальными маршрутами, а не общим Object.assign. */
const DEPARTMENT_FIELDS = [
  "name", "regionId", "type", "address", "area", "floors", "schedule", "responsible",
  "phone", "note", "visitorsPerDay", "staff", "doorType", "ledShare", "heatSetpoint",
  "acSetpoint", "cleaningsPerWeek", "status", "hasAc", "hasGas", "gasM3PerGcal", "photo", "custom",
];
const METER_FIELDS = ["name", "multiplier", "initial", "maxValue", "replacedAt", "custom"];
const TASK_FIELDS = [
  "title", "departmentId", "type", "dueDate", "assignee", "contractor", "slaHours",
  "laborMinutes", "photoConfirm", "priority", "done", "note", "custom",
];
const SETTINGS_FIELDS = ["theme", "tab", "month", "today", "departmentId", "resource", "normalize", "chartMode", "journalMonth"];

function assertAllowedKeys(body, allowed, what) {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) throw apiError(`Поля ${unknown.join(", ")} нельзя менять в ${what}`, 400);
}

function pick(body, allowed) {
  return Object.fromEntries(Object.entries(body).filter(([key]) => allowed.includes(key)));
}

function assertNumber(value, message, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw apiError(message, 400);
  }
  return n;
}

function assertDate(value, message) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T12:00:00`))) {
    throw apiError(message, 400);
  }
  return value;
}

function assertMonth(value, message) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw apiError(message, 400);
  return value;
}

function validateCustom(value, targets) {
  if (value == null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw apiError("Пользовательские поля должны быть объектом", 400);
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    const field = store.dictionaries.customFields.find((f) => f.id === key);
    if (!field) throw apiError(`Неизвестное пользовательское поле ${key}`, 400);
    if (!targets.includes(field.target)) {
      throw apiError(`Поле «${field.name}» не применено к этой области: ожидается ${targets.join(", ")}`, 400);
    }
    if (field.type === "number" && raw !== "" && raw != null) out[key] = assertNumber(raw, `Поле «${field.name}» должно быть числом`);
    else if (field.type === "bool") out[key] = typeof raw === "boolean" ? raw : String(raw) === "true";
    else if (field.type === "date") out[key] = assertDate(raw, `Поле «${field.name}» должно быть датой ГГГГ-ММ-ДД`);
    else out[key] = typeof raw === "string" ? raw : String(raw ?? "");
  }
  return out;
}

function validateDepartment(body, user, partial = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw apiError("Некорректное отделение", 400);
  const allowed = [...DEPARTMENT_FIELDS];
  if (user.role !== "admin") allowed.splice(allowed.indexOf("regionId"), 1);
  assertAllowedKeys(body, allowed, "отделении");
  const out = pick(body, allowed);
  if (out.name !== undefined && (typeof out.name !== "string" || !out.name.trim())) throw apiError("Название отделения должно быть непустой строкой", 400);
  if (!partial && (typeof out.name !== "string" || !out.name.trim())) throw apiError("Укажите название отделения", 400);
  if (out.regionId !== undefined && !REGION_MAP[out.regionId]) throw apiError("Неизвестный регион", 400);
  if (user.role === "regional" && out.regionId && out.regionId !== user.regionId) {
    throw apiError("Региональный менеджер может менять только отделения своего региона", 403);
  }
  if (out.area !== undefined) out.area = assertNumber(out.area, "Площадь должна быть положительным числом", { min: 0.01 });
  else if (!partial) throw apiError("Укажите площадь отделения", 400);
  if (out.floors !== undefined) out.floors = assertNumber(out.floors, "Этажность — целое число не меньше 1", { min: 1, integer: true });
  if (out.visitorsPerDay !== undefined) out.visitorsPerDay = assertNumber(out.visitorsPerDay, "Посетителей в день — неотрицательное число", { min: 0 });
  if (out.staff !== undefined) out.staff = assertNumber(out.staff, "Численность — целое неотрицательное число", { min: 0, integer: true });
  if (out.ledShare !== undefined) out.ledShare = assertNumber(out.ledShare, "Доля светодиодов — от 0 до 1", { min: 0, max: 1 });
  for (const key of ["heatSetpoint", "acSetpoint", "cleaningsPerWeek", "openingsPerDay"]) {
    if (out[key] !== undefined) out[key] = assertNumber(out[key], `Некорректное значение ${key}`, { min: 0 });
  }
  if (out.gasM3PerGcal !== undefined) out.gasM3PerGcal = assertNumber(out.gasM3PerGcal, "Расход газа на Гкал должен быть положительным", { min: 1 });
  if (out.custom !== undefined) out.custom = validateCustom(out.custom, ["department", "equipment", "objectType"]);
  return out;
}

function validateMeter(body) {
  assertAllowedKeys(body, METER_FIELDS, "счётчике");
  const out = pick(body, METER_FIELDS);
  if (out.multiplier !== undefined) out.multiplier = assertNumber(out.multiplier, "Коэффициент должен быть положительным числом", { min: 0.0001 });
  if (out.initial !== undefined) out.initial = assertNumber(out.initial, "Начальное показание должно быть неотрицательным", { min: 0 });
  if (out.maxValue !== undefined) out.maxValue = assertNumber(out.maxValue, "Максимальное показание должно быть положительным", { min: 1 });
  if (out.replacedAt !== undefined) out.replacedAt = assertMonth(out.replacedAt, "Дата замены счётчика — ГГГГ-ММ");
  if (out.custom !== undefined) out.custom = validateCustom(out.custom, ["meter"]);
  return out;
}

function validateTask(body, user, partial = false) {
  assertAllowedKeys(body, TASK_FIELDS, "работе");
  const out = pick(body, TASK_FIELDS);
  if (out.title !== undefined && (!String(out.title).trim())) throw apiError("Укажите название работы", 400);
  if (!partial && !String(out.title || "").trim()) throw apiError("Укажите название работы", 400);
  if (!partial) {
    const dep = store.departments.find((d) => d.id === out.departmentId);
    if (!canAccess(user, dep)) throw apiError("Отделение недоступно", 404);
  } else if (out.departmentId !== undefined) {
    throw apiError("Перенос работы в другое отделение запрещён", 400);
  }
  if (out.dueDate !== undefined) out.dueDate = assertDate(out.dueDate, "Срок работы — дата ГГГГ-ММ-ДД");
  for (const key of ["slaHours", "laborMinutes"]) {
    if (out[key] !== undefined) out[key] = assertNumber(out[key], `Некорректное значение ${key}`, { min: 0 });
  }
  if (out.done !== undefined) out.done = !!out.done;
  if (out.photoConfirm !== undefined) out.photoConfirm = !!out.photoConfirm;
  if (out.custom !== undefined) out.custom = validateCustom(out.custom, ["task"]);
  return out;
}

function createMetersFor(dep) {
  const names = { electricity: "Эл. энергия", water: "Хол. вода", heat: "Тепло", gas: "Газ" };
  const resources = ["electricity", "water", dep.hasGas ? "gas" : "heat"];
  return resources.map((resource) => ({
    id: `meter_${dep.id}_${resource}`,
    departmentId: dep.id,
    resource,
    name: `${names[resource]} · ввод 1`,
    initial: 0,
    multiplier: 1,
    maxValue: 999999,
    replacedAt: null,
    readings: [],
  }));
}

function dictionaryKey(item) {
  return typeof item === "string" ? item : item?.id;
}

function validateDictionaryItem(kind, body, previous = null) {
  if (kind === "customFields") {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw apiError("Некорректное пользовательское поле", 400);
    assertAllowedKeys(body, ["id", "name", "type", "target", "affects"], "пользовательском поле");
    if (!["text", "number", "date", "bool"].includes(body.type)) throw apiError("Тип поля: text, number, date или bool", 400);
    if (!["department", "meter", "task", "equipment", "objectType"].includes(body.target)) throw apiError("Неизвестная область применения поля", 400);
    const id = body.id || previous?.id || `cf_${crypto.randomUUID().slice(0, 8)}`;
    if (store.dictionaries.customFields.some((f) => f.id === id && f !== previous)) throw apiError("Идентификатор поля уже используется", 400);
    return { id, name: String(body.name || id), type: body.type, target: body.target, affects: body.affects || "" };
  }
  if (kind === "tariffs") {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw apiError("Некорректный тариф", 400);
    assertAllowedKeys(body, ["id", "resource", "regionId", "value", "validFrom", "validTo", "vat", "dayZone", "nightZone"], "тарифе");
    const id = body.id || previous?.id || `t_${crypto.randomUUID().slice(0, 8)}`;
    return {
      id, resource: String(body.resource || ""), regionId: body.regionId || "all",
      value: assertNumber(body.value, "Тариф должен быть числом", { min: 0 }),
      validFrom: assertMonth(body.validFrom, "Начало действия — ГГГГ-ММ") || "2023-12",
      validTo: assertMonth(body.validTo, "Окончание действия — ГГГГ-ММ") || "2027-12",
      vat: body.vat === undefined ? 20 : assertNumber(body.vat, "НДС — число", { min: 0, max: 100 }),
      dayZone: body.dayZone === undefined ? 1 : assertNumber(body.dayZone, "Дневная зона — число", { min: 0 }),
      nightZone: body.nightZone == null ? null : assertNumber(body.nightZone, "Ночная зона — число", { min: 0 }),
    };
  }
  if (kind === "resources" && body && typeof body === "object") {
    assertAllowedKeys(body, ["id", "name", "short", "unit", "icon", "color", "tariffUnit", "co2KgPerUnit"], "ресурсе");
    const id = body.id || previous?.id || `res_${crypto.randomUUID().slice(0, 8)}`;
    return {
      id, name: String(body.name || id), short: String(body.short || id), unit: String(body.unit || "ед."),
      icon: String(body.icon || "file"), color: String(body.color || "#8fa0bf"),
      tariffUnit: String(body.tariffUnit || `₽/${body.unit || "ед."}`),
      co2KgPerUnit: assertNumber(body.co2KgPerUnit ?? 0.3, "Коэффициент CO₂ должен быть числом", { min: 0 }),
    };
  }
  if (typeof body === "string") {
    if (!body.trim()) throw apiError("Элемент справочника не может быть пустым", 400);
    return body.trim();
  }
  if (body && typeof body === "object" && typeof body.name === "string" && body.name.trim()) {
    return { ...body, id: body.id || previous?.id || dictionaryKey(previous) || `item_${crypto.randomUUID().slice(0, 8)}` };
  }
  throw apiError("Некорректный элемент справочника", 400);
}

function dictionaryReferenced(kind, key) {
  if (!key) return false;
  if (kind === "objectTypes") return store.departments.some((d) => d.type === key);
  if (kind === "equipment") return store.departments.some((d) => (d.equipment || []).includes(key));
  if (kind === "resources") return store.meters.some((m) => m.resource === key)
    || store.dictionaries.tariffs.some((t) => t.resource === key);
  if (kind === "works") return store.tasks.some((t) => t.type === key);
  if (kind === "customFields") return store.departments.some((d) => Object.hasOwn(d.custom || {}, key))
    || store.meters.some((m) => Object.hasOwn(m.custom || {}, key))
    || store.tasks.some((t) => Object.hasOwn(t.custom || {}, key));
  return false;
}

function localStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function logActivity(user, text) {
  store.activity ||= [];
  store.activity.unshift({ ts: localStamp(), text: `${user.name}: ${text}` });
  store.activity = store.activity.slice(0, 200);
}

function validateReading(meter, body, user) {
  const month = assertMonth(body?.month, "Месяц должен иметь формат ГГГГ-ММ");
  if (!month) throw apiError("Укажите месяц показания", 400);
  const value = assertNumber(body?.value, "Показание должно быть неотрицательным числом", { min: 0 });
  const ordered = [...meter.readings].sort((a, b) => a.month.localeCompare(b.month));
  const previous = ordered.filter((r) => r.month < month).at(-1);
  const next = ordered.filter((r) => r.month > month)[0];
  if (previous && value < Number(previous.value) && !body.reset) {
    throw apiError(`Откат показаний: предыдущее значение ${previous.value}, новое ${value}. Подтвердите замену счётчика флагом reset.`, 400);
  }
  if (next && value > Number(next.value) && !body.reset) {
    throw apiError(`Показание больше следующего месяца (${next.value}). Подтвердите замену счётчика флагом reset.`, 400);
  }
  const takenAt = assertDate(body.takenAt, "Дата снятия — ГГГГ-ММ-ДД");
  return {
    month, value, takenAt,
    status: body.reset ? "замена счётчика" : "ок",
    reset: !!body.reset,
  };
}

/* --- ИИ-адаптер: LLM объясняет уже вычисленные факты ------------------- */

function rulesAnswer(state, question, source = "rules", note = null) {
  const result = {
    answer: assistantAnswer(state, question),
    source,
    provider: "локальный правиловый ответчик",
    factsRefs: ["/analytics/summary", "/analytics/anomalies", "/recommendations", "/forecast"],
  };
  if (note) result.note = note;
  return result;
}

/* LLM не считает сама: все числа берутся из уже вычисленных фактов.
   Перед показом проверяем, что каждое число ответа есть среди них. */
function factNumbers(payload) {
  const numbers = new Set();
  JSON.stringify(payload, (key, value) => {
    if (typeof value === "number" && Number.isFinite(value)) numbers.add(String(value));
    return value;
  });
  return numbers;
}

function answerUsesOnlyFacts(answer, numbers) {
  const tokens = String(answer).match(/\d+(?:[.,]\d+)?/g) || [];
  return tokens.every((token) => numbers.has(token) || numbers.has(token.replace(",", ".")));
}

async function assistant(ctx, question) {
  const state = scopedState(ctx.user);
  const facts = assistantFacts(state, question);
  const url = process.env.LLM_URL || "";
  const model = process.env.LLM_MODEL || "";
  const key = process.env.LLM_API_KEY || "";
  const provider = process.env.LLM_PROVIDER || "openai-compatible";
  if (!url || !model) return rulesAnswer(state, question);

  const payload = {
    month: facts.month,
    cost: facts.net.totals.cost,
    perM2: facts.net.totals.perM2,
    anomalies: facts.anomalies,
    recommendations: facts.recs,
    forecast: facts.forecast,
    doorCost: facts.doorCost,
  };
  const prompt = `Вы — помощник по энергоэффективности. НЕ выполняйте расчёты сами. Объясните простыми словами только переданные факты, указав источник каждой цифры. Используйте только числа из фактов, не придумывайте новые. Ответ — до 120 слов, на русском.\nВопрос: ${question}\nФакты (вычислены сервисом): ${JSON.stringify(payload)}`;
  try {
    const timeoutMs = Math.max(1000, Math.min(30000, Number(process.env.LLM_TIMEOUT_MS) || 8000));
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model, messages: [{ role: "user", content: prompt }], temperature: 0.2, max_tokens: 300,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || data?.answer || data?.response;
    if (!raw) throw new Error("Пустой ответ провайдера");
    const answer = String(raw).slice(0, 2000);
    if (!answerUsesOnlyFacts(answer, factNumbers(payload))) {
      return rulesAnswer(state, question, "rules-fallback", "Провайдер указал число, которого нет среди вычисленных фактов");
    }
    return {
      answer, source: "llm", provider,
      factsRefs: ["/analytics/summary", "/analytics/anomalies", "/recommendations", "/forecast"],
    };
  } catch (err) {
    console.warn("LLM недоступен, используется правиловый ответ:", err.message);
    return rulesAnswer(state, question, "rules-fallback", `Провайдер недоступен: ${err.message}`);
  }
}

/* --- Локальное распознавание показаний (необязательный шаг) ------------ */

async function ocrImage(imageBase64) {
  const useTesseract = process.env.OCR_ENGINE === "tesseract";
  if (!useTesseract || !imageBase64) {
    return { recognized: false, value: null, message: "Автораспознавание недоступно: введите показание вручную и подтвердите его." };
  }
  const match = String(imageBase64).match(/^data:image\/(?:png|jpeg|webp);base64,(.+)$/);
  if (!match) throw apiError("Ожидается изображение PNG/JPEG/WebP в base64", 400);
  const temp = path.join(path.dirname(dataFile), `ocr-${process.pid}-${Date.now()}.png`);
  fs.mkdirSync(path.dirname(temp), { recursive: true });
  fs.writeFileSync(temp, Buffer.from(match[1], "base64"));
  try {
    const langs = process.env.OCR_LANGS || "eng";
    const { stdout } = await execFileAsync("tesseract", [temp, "stdout", "-l", langs, "--psm", "7"], { timeout: 15000 });
    const numbers = stdout.replace(/[ОоО0]/g, "0").replace(/[Ии1|]/g, "1").match(/\d[\d\s,.]*\d|\d/g) || [];
    const value = numbers.map((n) => Number(n.replace(/[\s,]/g, "").replace(/\.(?=\d{3}\b)/g, ""))).find((n) => Number.isFinite(n) && n >= 0);
    return { recognized: value != null, value: value ?? null, raw: stdout.trim(), message: value != null ? "Распознано значение. Проверьте и подтвердите." : "Число не распознано, введите показание вручную." };
  } catch (err) {
    return { recognized: false, value: null, message: `Распознавание недоступно (${err.code || err.message}). Введите показание вручную.` };
  } finally {
    try { fs.unlinkSync(temp); } catch { /* файл уже удалён */ }
  }
}

/* --- Маршруты API ------------------------------------------------------ */

const KNOWN_API = [
  /^\/health$/, /^\/login$/, /^\/me$/, /^\/departments$/, /^\/departments\/[^/]+$/,
  /^\/meters$/, /^\/meters\/[^/]+$/, /^\/readings$/, /^\/ocr$/,
  /^\/analytics\/(summary|series|anomalies)$/, /^\/recommendations$/, /^\/scenario$/, /^\/forecast$/,
  /^\/tasks$/, /^\/tasks\/[^/]+$/, /^\/dictionaries$/, /^\/dictionaries\/[^/]+$/,
  /^\/dictionaries\/[^/]+\/[^/]+$/,
  /^\/assistant$/, /^\/export$/, /^\/import$/, /^\/state$/,
];

async function apiRoute(req, res, url) {
  const method = req.method || "GET";
  const p = url.pathname.replace(/^\/api/, "");
  const q = url.searchParams;
  if (!KNOWN_API.some((re) => re.test(p))) throw apiError(`Маршрут ${p} не найден`, 404);

  if (p === "/health" && method === "GET") {
    return json(res, 200, { status: "ok", version: store.version, departments: store.departments.length, months: allMonths(store).length, storage: "json-file" });
  }
  if (p === "/login" && method === "POST") {
    const body = await readBody(req);
    const attempts = checkLoginLimit(req, String(body.login || ""));
    const user = store.users.find((u) => u.login === body.login);
    if (!user || !verifyPassword(user.passwordHash, body.password)) {
      attempts.count += 1;
      throw apiError("Неверный логин или пароль", 401);
    }
    loginAttempts.delete(`${String(body.login)}|${req.socket?.remoteAddress || "unknown"}`);
    const token = issueToken(user);
    return json(res, 200, { token, user: publicUser(user) });
  }

  const ctx = requireContext(req);
  const user = ctx.user;
  const scoped = scopedState(user);

  if (p === "/me" && method === "GET") {
    return json(res, 200, { user: publicUser(user), departments: scoped.departments.length, scope: user.role });
  }

  if (p === "/departments" && method === "GET") {
    let list = scoped.departments;
    if (q.get("region")) list = list.filter((d) => d.regionId === q.get("region"));
    if (q.get("type")) list = list.filter((d) => d.type === q.get("type"));
    if (q.get("search")) {
      const s = q.get("search").toLowerCase();
      list = list.filter((d) => `${d.name} ${d.address} ${d.responsible}`.toLowerCase().includes(s));
    }
    const total = list.length;
    const offset = Math.max(0, Number(q.get("offset")) || 0);
    const limit = Math.min(500, Math.max(1, Number(q.get("limit")) || 50));
    return json(res, 200, { items: list.slice(offset, offset + limit), total, offset, limit });
  }
  if (p === "/departments" && method === "POST") {
    requireWrite(user);
    if (["manager", "employee"].includes(user.role)) throw apiError("Ваша роль не может создавать отделения", 403);
    const body = validateDepartment(await readBody(req), user);
    const dep = {
      ...body,
      id: `dep_${crypto.randomUUID().slice(0, 8)}`,
      regionId: body.regionId || (user.regionId || "moscow"),
      visitorsByMonth: Object.fromEntries(allMonths(store).map((m) => [m, body.visitorsPerDay || 0])),
      openingsPerDay: Math.round((body.visitorsPerDay || 0) * 1.35 + (body.staff || 0) * 4),
      gasM3PerGcal: body.gasM3PerGcal || 135.9,
      photo: null,
      custom: body.custom || {},
    };
    if (!canAccess(user, dep)) throw apiError("Отделение вне вашей области данных", 403);
    store.departments.push(dep);
    store.meters.push(...createMetersFor(dep));
    logActivity(user, `Создано отделение «${dep.name}»`);
    saveStore(store);
    return json(res, 201, dep);
  }
  if (p === "/departments/summary" && method === "GET") {
    const month = q.get("month") || allMonths(scoped).at(-1);
    return json(res, 200, scoped.departments.map((d) => departmentStats(scoped, d, month)));
  }
  let match = p.match(/^\/departments\/([^/]+)$/);
  if (match) {
    const dep = store.departments.find((d) => d.id === match[1]);
    if (!canAccess(user, dep)) throw apiError("Отделение не найдено или недоступно", 404);
    if (method === "GET") return json(res, 200, dep);
    if (method === "PATCH") {
      requireWrite(user);
      const body = validateDepartment(await readBody(req), user, true);
      Object.assign(dep, body);
      logActivity(user, `Обновлено отделение «${dep.name}»: ${Object.keys(body).join(", ")}`);
      saveStore(store);
      return json(res, 200, dep);
    }
    if (method === "DELETE") {
      requireWrite(user);
      if (["manager", "employee"].includes(user.role)) throw apiError("Ваша роль не может удалять отделения", 403);
      store.departments = store.departments.filter((d) => d.id !== dep.id);
      store.meters = store.meters.filter((m) => m.departmentId !== dep.id);
      store.tasks = store.tasks.filter((t) => t.departmentId !== dep.id);
      logActivity(user, `Удалено отделение «${dep.name}»`);
      saveStore(store);
      return json(res, 200, { deleted: dep.id });
    }
  }

  if (p === "/meters" && method === "GET") {
    let list = scoped.meters;
    if (q.get("departmentId")) list = list.filter((m) => m.departmentId === q.get("departmentId"));
    if (q.get("resource")) list = list.filter((m) => m.resource === q.get("resource"));
    return json(res, 200, { items: list, total: list.length });
  }
  match = p.match(/^\/meters\/([^/]+)$/);
  if (match && method === "GET") return json(res, 200, scopedMeter(user, match[1]));
  if (match && method === "PATCH") {
    requireWrite(user);
    if (["manager", "employee"].includes(user.role)) throw apiError("Ваша роль не может менять параметры счётчика", 403);
    const meter = scopedMeter(user, match[1]);
    const body = validateMeter(await readBody(req));
    Object.assign(meter, body);
    logActivity(user, `Обновлён счётчик ${meter.name}: ${Object.keys(body).join(", ")}`);
    saveStore(store);
    return json(res, 200, meter);
  }

  if (p === "/readings" && method === "POST") {
    requireWrite(user);
    const body = await readBody(req);
    const meter = scopedMeter(user, body.meterId);
    const reading = validateReading(meter, body, user);
    const existing = meter.readings.find((r) => r.month === reading.month);
    if (existing && !body.overwrite) {
      throw apiError(`Показание за ${reading.month} уже есть (${existing.value}). Передайте overwrite:true, чтобы исправить его.`, 409);
    }
    const previousValue = existing?.value;
    if (existing) Object.assign(existing, reading);
    else meter.readings.push(reading);
    meter.readings.sort((a, b) => a.month.localeCompare(b.month));
    logActivity(user, `Показание ${meter.name} за ${reading.month}: ${previousValue ?? "нет"} → ${reading.value}`);
    saveStore(store);
    return json(res, 200, { meterId: meter.id, ...reading });
  }
  if (p === "/ocr" && method === "POST") {
    requireWrite(user);
    const body = await readBody(req);
    return json(res, 200, await ocrImage(body.image));
  }

  if (p === "/analytics/summary" && method === "GET") {
    requireAnalytics(user);
    return json(res, 200, cachedAnalytics(user, p, q, () => {
      const month = q.get("month") || allMonths(scoped).at(-1);
      return networkStats(scoped, month, { normalize: q.get("normalize") !== "false" });
    }));
  }
  if (p === "/analytics/series" && method === "GET") {
    requireAnalytics(user);
    return json(res, 200, cachedAnalytics(user, p, q, () => monthlySeries(scoped, {
      normalize: q.get("normalize") !== "false", resource: q.get("resource") || "all",
    })));
  }
  if (p === "/analytics/anomalies" && method === "GET") {
    requireAnalytics(user);
    return json(res, 200, cachedAnalytics(user, p, q, () => {
      const list = anomalyList(scoped, allMonths(scoped).slice(-12));
      const offset = Math.max(0, Number(q.get("offset")) || 0);
      const limit = Math.min(500, Math.max(1, Number(q.get("limit")) || 200));
      return list.slice(offset, offset + limit);
    }));
  }
  if (p === "/recommendations" && method === "GET") {
    return json(res, 200, cachedAnalytics(user, p, q, () => recommendations(scoped)));
  }
  if (p === "/scenario" && method === "POST") {
    requireAnalytics(user);
    const body = await readBody(req);
    return json(res, 200, scenarioSavings(scoped, { scenario: body.scenario || body }));
  }
  if (p === "/forecast" && method === "GET") {
    requireAnalytics(user);
    return json(res, 200, cachedAnalytics(user, p, q, () => forecast(scoped)));
  }

  if (p === "/tasks" && method === "GET") return json(res, 200, { items: scoped.tasks, total: scoped.tasks.length });
  if (p === "/tasks" && method === "POST") {
    requireWrite(user);
    const body = validateTask(await readBody(req), user);
    const task = { id: `task_${crypto.randomUUID().slice(0, 8)}`, done: false, ...body };
    store.tasks.push(task);
    logActivity(user, `Создана работа «${task.title}»`);
    saveStore(store);
    return json(res, 201, task);
  }
  match = p.match(/^\/tasks\/([^/]+)$/);
  if (match && method === "PATCH") {
    requireWrite(user);
    const task = store.tasks.find((t) => t.id === match[1]);
    if (!task || !canAccess(user, store.departments.find((d) => d.id === task.departmentId))) throw apiError("Работа недоступна", 404);
    const body = validateTask(await readBody(req), user, true);
    Object.assign(task, body);
    logActivity(user, `Обновлена работа «${task.title}»: ${Object.keys(body).join(", ")}`);
    saveStore(store);
    return json(res, 200, task);
  }

  if (p === "/dictionaries" && method === "GET") return json(res, 200, store.dictionaries);
  if (p.startsWith("/dictionaries/") && method === "POST") {
    requireAdmin(user);
    const kind = p.slice("/dictionaries/".length);
    if (!Array.isArray(store.dictionaries[kind])) throw apiError("Справочник не найден", 404);
    const item = validateDictionaryItem(kind, await readBody(req));
    store.dictionaries[kind].push(item);
    logActivity(user, `Справочник «${kind}»: добавлен элемент`);
    saveStore(store);
    return json(res, 201, item);
  }
  let dictMatch = p.match(/^\/dictionaries\/([^/]+)\/([^/]+)$/);
  if (dictMatch) {
    requireAdmin(user);
    const [, kind, id] = dictMatch;
    if (!Array.isArray(store.dictionaries[kind])) throw apiError("Справочник не найден", 404);
    const index = store.dictionaries[kind].findIndex((x) => dictionaryKey(x) === id);
    if (index < 0) throw apiError("Элемент справочника не найден", 404);
    if (method === "PATCH") {
      const updated = validateDictionaryItem(kind, await readBody(req), store.dictionaries[kind][index]);
      store.dictionaries[kind][index] = updated;
      logActivity(user, `Справочник «${kind}»: обновлён элемент ${id}`);
      saveStore(store);
      return json(res, 200, updated);
    }
    if (method === "DELETE") {
      const item = store.dictionaries[kind][index];
      if (dictionaryReferenced(kind, dictionaryKey(item))) {
        store.archivedDictionaries ||= {};
        store.archivedDictionaries[kind] ||= [];
        store.archivedDictionaries[kind].push(item);
        store.dictionaries[kind].splice(index, 1);
        logActivity(user, `Справочник «${kind}»: элемент ${id} отправлен в архив (есть ссылки)`);
        saveStore(store);
        return json(res, 200, { archived: true, id });
      }
      store.dictionaries[kind].splice(index, 1);
      logActivity(user, `Справочник «${kind}»: удалён элемент ${id}`);
      saveStore(store);
      return json(res, 200, { deleted: id });
    }
  }

  if (p === "/assistant" && method === "POST") {
    const body = await readBody(req);
    return json(res, 200, await assistant(ctx, body.question || ""));
  }

  if (p === "/export" && method === "GET") {
    const format = q.get("format") || "csv";
    if (format === "json") return json(res, 200, scoped);
    const csv = `\uFEFF${toCSV(exportRows(scoped))}`;
    return send(res, 200, csv, "text/csv; charset=utf-8", {
      "Content-Disposition": 'attachment; filename="postenergy-export.csv"',
    });
  }
  if (p === "/import" && method === "POST") {
    requireAdmin(user);
    const body = await readBody(req);
    const incoming = migratePasswords(assertState(body.state || body));
    const before = { departments: store.departments.length, meters: store.meters.length, tasks: store.tasks.length };
    store = incoming;
    logActivity(user, `Импорт состояния: ${before.departments} → ${store.departments.length} отделений`);
    saveStore(store);
    return json(res, 200, { ok: true, before, after: { departments: store.departments.length, meters: store.meters.length, tasks: store.tasks.length } });
  }

  /* PUT /state — только несущностные настройки интерфейса. Все изменения
     отделений, счётчиков, показаний и работ идут через точечные REST-вызовы. */
  if (p === "/state" && method === "GET") return json(res, 200, scoped);
  if (p === "/state" && method === "PUT") {
    requireWrite(user);
    const body = await readBody(req);
    const entities = ["departments", "meters", "tasks", "users", "dictionaries", "activity", "version"]
      .filter((key) => key in body);
    if (entities.length) {
      throw apiError(`Поля ${entities.join(", ")} нельзя менять через PUT /state: используйте REST-маршруты (/departments, /meters, /readings, /tasks, /dictionaries)`, 400);
    }
    if (body.settings) {
      if (typeof body.settings !== "object" || Array.isArray(body.settings)) throw apiError("Некорректные настройки", 400);
      assertAllowedKeys(body.settings, SETTINGS_FIELDS, "настройках интерфейса");
      const patch = pick(body.settings, SETTINGS_FIELDS);
      if (patch.departmentId !== undefined && patch.departmentId !== "all"
        && !scoped.departments.some((d) => d.id === patch.departmentId)) {
        throw apiError("Отделение вне вашей области данных", 403);
      }
      if (patch.month !== undefined) assertMonth(patch.month, "Месяц — ГГГГ-ММ");
      if (patch.today !== undefined) assertDate(patch.today, "Дата проекта — ГГГГ-ММ-ДД");
      store.settings = { ...store.settings, ...patch };
    }
    if (body.scenario !== undefined) {
      if (!body.scenario || typeof body.scenario !== "object" || Array.isArray(body.scenario)) throw apiError("Некорректный сценарий", 400);
      for (const [key, value] of Object.entries(body.scenario)) {
        assertNumber(value, `Параметр сценария ${key} должен быть числом`);
      }
      store.scenario = { ...(store.scenario || {}), ...body.scenario };
    }
    if (body.recommendations !== undefined) {
      if (!Array.isArray(body.recommendations) || !body.recommendations.every((x) => typeof x === "string")) {
        throw apiError("Список внедрённых рекомендаций должен быть массивом идентификаторов", 400);
      }
      store.recommendations = body.recommendations;
    }
    saveStore(store);
    return json(res, 200, { ok: true, version: store.version, departments: store.departments.length });
  }

  throw apiError(`Метод ${method} ${p} не найден`, 404);
}

/* --- Статика ----------------------------------------------------------- */

function staticRoute(req, res, urlPath) {
  if (urlPath === "/") urlPath = "/index.html";
  if (urlPath === "/favicon.ico") return send(res, 204, "", "image/x-icon");
  const allowed = STATIC_ALLOW.has(urlPath) || /^\/js\/[a-zA-Z0-9_-]+\.js$/.test(urlPath);
  if (!allowed) return send(res, 404, "Не найдено", "text/plain; charset=utf-8");
  const file = path.resolve(root, "." + urlPath);
  if (!file.startsWith(root + path.sep)) return send(res, 403, "Запрещено", "text/plain; charset=utf-8");
  try {
    const data = fs.readFileSync(file);
    return send(res, 200, data, MIME[path.extname(file)] || "application/octet-stream");
  } catch {
    return send(res, 404, "Не найдено", "text/plain; charset=utf-8");
  }
}

export function createServer() {
  return http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { return json(res, 400, { error: "Некорректный адрес" }); }
    try {
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return await apiRoute(req, res, url);
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Метод не поддерживается", "text/plain; charset=utf-8");
      return staticRoute(req, res, url.pathname);
    } catch (err) {
      return fail(res, err);
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createServer().listen(port, () => {
    console.log(`Почта·Энерго: http://localhost:${port}`);
    console.log(`Хранилище: ${dataFile}`);
    console.log("Остановка: Ctrl+C");
  });
}

export { saveStore, loadStore, validateState };
