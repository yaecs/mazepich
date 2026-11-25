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
  createSeedState, REGION_MAP, scopedDepartments,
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
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  const temp = `${dataFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(temp, dataFile);
  try { fs.copyFileSync(dataFile, `${dataFile}.bak`); } catch { /* копия необязательна */ }
}

function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    if (validateState(parsed)) return parsed;
  } catch (err) {
    console.warn("Не удалось прочитать хранилище, используется сид:", err.message);
  }
  const seed = createSeedState();
  saveStore(seed);
  return seed;
}

let store = loadStore();
const sessions = new Map();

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

function canAccess(user, dep) {
  if (!dep) return false;
  if (user.role === "admin" || user.role === "facility") return true;
  if (user.role === "regional") return dep.regionId === user.regionId;
  return dep.id === user.departmentId;
}

function scopedState(user) {
  const virtual = { ...store, users: [user], settings: { ...store.settings, userId: user.id } };
  const deps = scopedDepartments(virtual);
  const ids = new Set(deps.map((d) => d.id));
  return {
    ...store,
    settings: { ...store.settings, userId: user.id, role: user.role },
    departments: deps,
    meters: store.meters.filter((m) => ids.has(m.departmentId)),
    tasks: store.tasks.filter((t) => ids.has(t.departmentId)),
    activity: store.activity || [],
  };
}

function scopedMeter(user, meterId) {
  const meter = store.meters.find((m) => m.id === meterId);
  if (!meter || !canAccess(user, store.departments.find((d) => d.id === meter.departmentId))) {
    throw apiError("Счётчик недоступен для вашей роли", 404);
  }
  return meter;
}

/**
 * Синхронизация браузерного кэша не должна уничтожать чужие данные.
 * Пользователь меняет только отделения своей области; остальные объекты
 * остаются в общем хранилище без изменений.
 */
function mergeScopedState(user, incoming) {
  const allowed = new Set(scopedState(user).departments.map((d) => d.id));
  const incomingDeps = new Set(incoming.departments.map((d) => d.id));
  const oldDep = new Map(store.departments.map((d) => [d.id, JSON.stringify(d)]));
  const oldMeter = new Map(store.meters.map((m) => [m.id, JSON.stringify(m)]));
  const oldTask = new Map(store.tasks.map((t) => [t.id, JSON.stringify(t)]));

  for (const dep of incoming.departments) {
    if (!allowed.has(dep.id) && JSON.stringify(dep) !== oldDep.get(dep.id)) {
      throw apiError("Изменение отделения вне вашей области данных запрещено", 403);
    }
    if (allowed.has(dep.id) && user.role === "regional" && dep.regionId !== user.regionId) {
      throw apiError("Региональный менеджер может менять только отделения своего региона", 403);
    }
  }
  for (const old of store.departments) {
    if (allowed.has(old.id) && !incomingDeps.has(old.id)) {
      throw apiError("Удаление отделения вашей ролью запрещено", 403);
    }
  }
  for (const item of incoming.meters) {
    if (!allowed.has(item.departmentId) && JSON.stringify(item) !== oldMeter.get(item.id)) {
      throw apiError("Изменение счётчика вне вашей области данных запрещено", 403);
    }
  }
  for (const item of incoming.tasks) {
    if (!allowed.has(item.departmentId) && JSON.stringify(item) !== oldTask.get(item.id)) {
      throw apiError("Изменение работы вне вашей области данных запрещено", 403);
    }
  }
  if (JSON.stringify(incoming.dictionaries) !== JSON.stringify(store.dictionaries)
    || JSON.stringify(incoming.users) !== JSON.stringify(store.users)) {
    throw apiError("Справочники и пользователи доступны только администратору", 403);
  }

  const visibleMeter = new Set(incoming.meters.filter((m) => allowed.has(m.departmentId)).map((m) => m.id));
  const visibleTask = new Set(incoming.tasks.filter((t) => allowed.has(t.departmentId)).map((t) => t.id));
  return {
    ...store,
    departments: store.departments.map((d) => allowed.has(d.id)
      ? (incoming.departments.find((x) => x.id === d.id) || d) : d),
    meters: [
      ...store.meters.filter((m) => !allowed.has(m.departmentId) || visibleMeter.has(m.id)),
      ...incoming.meters.filter((m) => allowed.has(m.departmentId) && !oldMeter.has(m.id)),
    ],
    tasks: [
      ...store.tasks.filter((t) => !allowed.has(t.departmentId) || visibleTask.has(t.id)),
      ...incoming.tasks.filter((t) => allowed.has(t.departmentId) && !oldTask.has(t.id)),
    ],
    activity: incoming.activity || store.activity,
    settings: {
      ...store.settings,
      month: incoming.settings?.month ?? store.settings?.month,
      tab: incoming.settings?.tab ?? store.settings?.tab,
      departmentId: allowed.has(incoming.settings?.departmentId)
        ? incoming.settings.departmentId : store.settings?.departmentId,
    },
    users: store.users,
    dictionaries: store.dictionaries,
  };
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

function validateDepartment(body, user, partial = false, allowSelfWrite = false) {
  if (!body || typeof body !== "object") throw apiError("Некорректное отделение", 400);
  const name = body.name;
  if (name !== undefined && (typeof name !== "string" || !name.trim())) throw apiError("Название отделения должно быть непустой строкой", 400);
  if (!partial && (typeof name !== "string" || !name.trim())) throw apiError("Укажите название отделения", 400);
  const regionId = body.regionId || (partial ? undefined : "moscow");
  if (regionId && !REGION_MAP[regionId]) throw apiError("Неизвестный регион", 400);
  if (!partial) {
    const area = Number(body.area);
    if (!Number.isFinite(area) || area <= 0) throw apiError("Площадь должна быть положительным числом", 400);
  }
  if (user.role === "regional" && regionId && regionId !== user.regionId) {
    throw apiError("Региональный менеджер может менять только отделения своего региона", 403);
  }
  if (["manager", "employee"].includes(user.role) && !allowSelfWrite) {
    throw apiError("Ваша роль не может создавать или удалять отделения", 403);
  }
  return body;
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

function validateReading(meter, body) {
  const month = String(body?.month || "");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw apiError("Месяц должен иметь формат ГГГГ-ММ", 400);
  const value = Number(body?.value);
  if (!Number.isFinite(value) || value < 0) throw apiError("Показание должно быть неотрицательным числом", 400);
  const previous = meter.readings.filter((r) => r.month < month).sort((a, b) => a.month.localeCompare(b.month)).at(-1);
  if (previous && value < Number(previous.value) && !body.reset) {
    throw apiError(`Откат показаний: предыдущее значение ${previous.value}, новое ${value}. Подтвердите замену счётчика флагом reset.`, 400);
  }
  return { month, value, takenAt: body.takenAt || null, status: body.status || "ок", reset: !!body.reset };
}

/* --- ИИ-адаптер: LLM объясняет уже вычисленные факты ------------------- */

async function assistant(ctx, question) {
  const state = scopedState(ctx.user);
  const facts = assistantFacts(state, question);
  const provider = process.env.LLM_PROVIDER || "";
  const key = process.env.LLM_API_KEY || "";
  const url = process.env.LLM_URL || "";
  if (!provider || !key || !url) {
    return { answer: assistantAnswer(state, question), source: "rules", provider: "локальный правиловый ответчик", factsRefs: ["/networkStats", "/analytics/anomalies", "/recommendations", "/forecast"] };
  }
  const prompt = `Вы — помощник по энергоэффективности. НЕ выполняйте расчёты сами. Объясните простыми словами только переданные факты, указав источник каждой цифры. Ответ — до 120 слов, на русском.\nВопрос: ${question}\nФакты (вычислены сервисом): ${JSON.stringify({
    month: facts.month,
    cost: facts.net.totals.cost,
    perM2: facts.net.totals.perM2,
    anomalies: facts.anomalies,
    recommendations: facts.recs,
    forecast: facts.forecast,
    doorCost: facts.doorCost,
  })}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: process.env.LLM_MODEL || "local", messages: [{ role: "user", content: prompt }], temperature: 0.2 }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const answer = data?.choices?.[0]?.message?.content || data?.answer || data?.response;
    if (!answer) throw new Error("Пустой ответ провайдера");
    return { answer, source: "llm", provider, factsRefs: ["/analytics/summary", "/analytics/anomalies", "/recommendations", "/forecast"] };
  } catch (err) {
    console.warn("LLM недоступен, используется правиловый ответ:", err.message);
    return { answer: assistantAnswer(state, question), source: "rules-fallback", provider, factsRefs: ["/analytics/summary", "/analytics/anomalies", "/recommendations", "/forecast"] };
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
    const user = store.users.find((u) => u.login === body.login && u.password === body.password);
    if (!user) throw apiError("Неверный логин или пароль", 401);
    const token = issueToken(user);
    return json(res, 200, { token, user: { id: user.id, name: user.name, role: user.role, regionId: user.regionId, departmentId: user.departmentId } });
  }

  const ctx = requireContext(req);
  const user = ctx.user;
  const scoped = scopedState(user);

  if (p === "/me" && method === "GET") {
    return json(res, 200, { user: { id: user.id, name: user.name, role: user.role, regionId: user.regionId, departmentId: user.departmentId }, departments: scoped.departments.length, scope: user.role });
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
    const body = validateDepartment(await readBody(req), user);
    const dep = { ...body, id: body.id || `dep_${crypto.randomUUID().slice(0, 8)}`, custom: body.custom || {} };
    if (!canAccess(user, dep)) throw apiError("Отделение вне вашей области данных", 403);
    store.departments.push(dep);
    store.meters.push(...createMetersFor(dep));
    saveStore(store);
    return json(res, 201, dep);
  }
  let match = p.match(/^\/departments\/([^/]+)$/);
  if (match) {
    const dep = store.departments.find((d) => d.id === match[1]);
    if (!canAccess(user, dep)) throw apiError("Отделение не найдено или недоступно", 404);
    if (method === "GET") return json(res, 200, dep);
    if (method === "PATCH") {
      requireWrite(user);
      const body = validateDepartment(await readBody(req), user, true, true);
      Object.assign(dep, body);
      saveStore(store);
      return json(res, 200, dep);
    }
    if (method === "DELETE") {
      requireWrite(user);
      if (["manager", "employee"].includes(user.role)) throw apiError("Ваша роль не может удалять отделения", 403);
      store.departments = store.departments.filter((d) => d.id !== dep.id);
      store.meters = store.meters.filter((m) => m.departmentId !== dep.id);
      store.tasks = store.tasks.filter((t) => t.departmentId !== dep.id);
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
    const body = await readBody(req);
    if (body.multiplier != null) {
      const mult = Number(body.multiplier);
      if (!Number.isFinite(mult) || mult <= 0) throw apiError("Коэффициент должен быть положительным числом", 400);
    }
    Object.assign(meter, body);
    saveStore(store);
    return json(res, 200, meter);
  }

  if (p === "/readings" && method === "POST") {
    requireWrite(user);
    const body = await readBody(req);
    const meter = scopedMeter(user, body.meterId);
    const reading = validateReading(meter, body);
    const existing = meter.readings.find((r) => r.month === reading.month);
    if (existing) Object.assign(existing, reading);
    else meter.readings.push(reading);
    meter.readings.sort((a, b) => a.month.localeCompare(b.month));
    saveStore(store);
    return json(res, 200, { meterId: meter.id, ...reading });
  }
  if (p === "/ocr" && method === "POST") {
    requireWrite(user);
    const body = await readBody(req);
    return json(res, 200, await ocrImage(body.image));
  }

  if (p === "/analytics/summary" && method === "GET") {
    const month = q.get("month") || allMonths(scoped).at(-1);
    return json(res, 200, networkStats(scoped, month, { normalize: q.get("normalize") !== "false" }));
  }
  if (p === "/analytics/series" && method === "GET") {
    return json(res, 200, monthlySeries(scoped, { normalize: q.get("normalize") !== "false", resource: q.get("resource") || "all" }));
  }
  if (p === "/analytics/anomalies" && method === "GET") {
    return json(res, 200, anomalyList(scoped, allMonths(scoped).slice(-12)));
  }
  if (p === "/recommendations" && method === "GET") return json(res, 200, recommendations(scoped));
  if (p === "/scenario" && method === "POST") {
    const body = await readBody(req);
    return json(res, 200, scenarioSavings(scoped, { scenario: body.scenario || body }));
  }
  if (p === "/forecast" && method === "GET") return json(res, 200, forecast(scoped));
  if (p === "/departments/summary" && method === "GET") {
    const month = q.get("month") || allMonths(scoped).at(-1);
    return json(res, 200, scoped.departments.map((d) => departmentStats(scoped, d, month)));
  }

  if (p === "/tasks" && method === "GET") return json(res, 200, { items: scoped.tasks, total: scoped.tasks.length });
  if (p === "/tasks" && method === "POST") {
    requireWrite(user);
    const body = await readBody(req);
    const dep = store.departments.find((d) => d.id === body.departmentId);
    if (!canAccess(user, dep)) throw apiError("Отделение недоступно", 404);
    if (!String(body.title || "").trim()) throw apiError("Укажите название работы", 400);
    const task = { id: body.id || `task_${crypto.randomUUID().slice(0, 8)}`, done: false, ...body };
    store.tasks.push(task);
    saveStore(store);
    return json(res, 201, task);
  }
  match = p.match(/^\/tasks\/([^/]+)$/);
  if (match && method === "PATCH") {
    requireWrite(user);
    const task = store.tasks.find((t) => t.id === match[1]);
    if (!task || !canAccess(user, store.departments.find((d) => d.id === task.departmentId))) throw apiError("Работа недоступна", 404);
    Object.assign(task, await readBody(req));
    saveStore(store);
    return json(res, 200, task);
  }

  if (p === "/dictionaries" && method === "GET") return json(res, 200, store.dictionaries);
  if (p.startsWith("/dictionaries/") && method === "POST") {
    requireAdmin(user);
    const kind = p.slice("/dictionaries/".length);
    if (!Array.isArray(store.dictionaries[kind])) throw apiError("Справочник не найден", 404);
    const item = await readBody(req);
    store.dictionaries[kind].push(item);
    saveStore(store);
    return json(res, 201, item);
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
    const incoming = assertState(body.state || body);
    const before = { departments: store.departments.length, meters: store.meters.length, tasks: store.tasks.length };
    store = incoming;
    saveStore(store);
    return json(res, 200, { ok: true, before, after: { departments: store.departments.length, meters: store.meters.length, tasks: store.tasks.length } });
  }

  /* Синхронизация локального кэша браузера с общим хранилищем. */
  if (p === "/state" && method === "GET") return json(res, 200, scoped);
  if (p === "/state" && method === "PUT") {
    requireWrite(user);
    const incoming = assertState(await readBody(req));
    store = user.role === "admin"
      ? { ...incoming, users: store.users }
      : mergeScopedState(user, incoming);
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
