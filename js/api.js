/* ============================================================
   Клиентский адаптер API.
   Основной путь — реальный HTTP /api сервера. Если сервер недоступен,
   включается локальный фасад на том же состоянии (офлайн-режим).
   Токен хранится в localStorage; секреты LLM — только в окружении
   сервера и в этом файле никогда не попадают.
   ============================================================ */

import {
  getState, updateState, snapshot, replaceState, subscribe, findDepartment,
} from "./data.js";
import {
  networkStats, anomalyList, recommendations, exportRows, allMonths,
  departmentStats, assistantAnswer, forecast, scenarioSavings,
} from "./model.js";
import { deepClone, uid, toCSV } from "./utils.js";

const TOKEN_KEY = "postenergy_token";

export const ENDPOINTS = [
  { method: "GET", path: "/health", desc: "Проверка доступности сервера" },
  { method: "POST", path: "/login", desc: "Вход демо-пользователя, выдача токена" },
  { method: "GET", path: "/me", desc: "Текущая роль и область данных" },
  { method: "GET", path: "/departments?region=&type=&search=&limit=&offset=", desc: "Реестр отделений с фильтрами и пагинацией" },
  { method: "POST", path: "/departments", desc: "Создать отделение и счётчики" },
  { method: "GET", path: "/departments/{id}", desc: "Карточка отделения" },
  { method: "PATCH", path: "/departments/{id}", desc: "Обновить карточку" },
  { method: "DELETE", path: "/departments/{id}", desc: "Удалить отделение" },
  { method: "GET", path: "/meters?departmentId=&resource=", desc: "Счётчики и показания" },
  { method: "PATCH", path: "/meters/{id}", desc: "Коэффициент, дата поверки, замена" },
  { method: "POST", path: "/readings", desc: "Показание с проверкой монотонности" },
  { method: "POST", path: "/ocr", desc: "Распознавание фото (подтверждение человеком обязательно)" },
  { method: "GET", path: "/analytics/summary?month=&normalize=", desc: "Сводка по сети и отделениям" },
  { method: "GET", path: "/analytics/series", desc: "Месячные ряды факта и модели" },
  { method: "GET", path: "/analytics/anomalies", desc: "Аномалии четырьмя методами с причиной и ₽" },
  { method: "GET", path: "/recommendations", desc: "Рекомендации с эффектом в ₽/год" },
  { method: "POST", path: "/scenario", desc: "Сценарное моделирование" },
  { method: "GET", path: "/forecast", desc: "Прогноз с доверительным диапазоном" },
  { method: "GET", path: "/tasks", desc: "Журнал работ" },
  { method: "POST", path: "/tasks", desc: "Создать работу" },
  { method: "PATCH", path: "/tasks/{id}", desc: "Отметить выполнение, SLA, подрядчик" },
  { method: "GET", path: "/dictionaries", desc: "Справочники и тарифы" },
  { method: "POST", path: "/dictionaries/{kind}", desc: "Добавить элемент справочника (администратор)" },
  { method: "POST", path: "/assistant", desc: "Объяснение вычисленных фактов через LLM-адаптер" },
  { method: "GET", path: "/export?format=csv|json", desc: "Выгрузка для 1С и Excel" },
  { method: "POST", path: "/import", desc: "Импорт состояния (администратор)" },
  { method: "GET", path: "/state", desc: "Состояние в области данных пользователя" },
  { method: "PUT", path: "/state", desc: "Синхронизация кэша браузера с сервером" },
];

export const openapiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Почта·Энерго API",
    version: "2.0.0",
    description: "Открытый API для интеграции с 1С и внешними системами. Все цифры рассчитаны сервером; LLM получает только готовые факты.",
  },
  servers: [{ url: "/api" }],
  components: {
    securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "token" } },
  },
  security: [{ bearerAuth: [] }],
  paths: ENDPOINTS.reduce((acc, e) => {
    const p = e.path.split("?")[0];
    acc[p] ||= {};
    acc[p][e.method.toLowerCase()] = {
      summary: e.desc,
      responses: { 200: { description: "Успешно" }, 400: { description: "Ошибка валидации" }, 401: { description: "Нет авторизации" }, 403: { description: "Недостаточно прав" }, 404: { description: "Не найдено" } },
    };
    return acc;
  }, {}),
};

function token() {
  try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}

function saveToken(value) {
  try { localStorage.setItem(TOKEN_KEY, value || ""); } catch { /* приватный режим */ }
}

export function remoteStatus() {
  return { connected: !!token(), ready: remoteReady, error: syncError };
}

async function http(method, path, body = null) {
  const res = await fetch(`/api${path}`, {
    method: String(method).toUpperCase(),
    headers: {
      ...(body !== null ? { "Content-Type": "application/json" } : {}),
      ...(token() ? { Authorization: `Bearer ${token()}` } : {}),
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get("content-type") || "";
  const data = type.includes("json") ? await res.json() : await res.text();
  return { status: res.status, data };
}

/* --- Локальный фасад: офлайн-режим и быстрые вычисления в браузере ----- */

function ok(data) { return { status: 200, data }; }
function fail(message, status = 404) { return { status, data: { error: message } }; }

export function localRequest(method, path, body = null) {
  const m = String(method).toUpperCase();
  const url = new URL(path, "http://local.api");
  const p = url.pathname;
  const q = url.searchParams;
  const s = getState();

  if (p === "/health") return ok({ status: "ok", version: s.version, departments: s.departments.length, offline: true });
  if (p === "/login") {
    const user = s.users?.find((u) => u.login === body?.login && u.password === body?.password);
    return user ? ok({ token: "local", user }) : fail("Неверный логин или пароль", 401);
  }
  if (p === "/me") return ok({ user: s.users?.[0], scope: "offline" });
  if (p === "/departments" && m === "GET") {
    let list = deepClone(s.departments);
    if (q.get("region")) list = list.filter((d) => d.regionId === q.get("region"));
    if (q.get("type")) list = list.filter((d) => d.type === q.get("type"));
    return ok(list);
  }
  if (p === "/departments" && m === "POST") {
    const dep = { ...body, id: body?.id || uid("dep") };
    updateState((st) => st.departments.push(dep), `Офлайн: создано отделение ${dep.name}`);
    return ok(dep);
  }
  let match = p.match(/^\/departments\/([^/]+)$/);
  if (match) {
    const dep = findDepartment(match[1]);
    if (!dep) return fail("Отделение не найдено");
    if (m === "GET") return ok(deepClone(dep));
    if (m === "PATCH") { updateState(() => Object.assign(dep, body)); return ok(deepClone(dep)); }
    if (m === "DELETE") {
      updateState((st) => {
        st.departments = st.departments.filter((d) => d.id !== dep.id);
        st.meters = st.meters.filter((x) => x.departmentId !== dep.id);
        st.tasks = st.tasks.filter((t) => t.departmentId !== dep.id);
      });
      return ok({ deleted: dep.id });
    }
  }
  if (p === "/meters" && m === "GET") {
    let list = deepClone(s.meters);
    if (q.get("departmentId")) list = list.filter((x) => x.departmentId === q.get("departmentId"));
    if (q.get("resource")) list = list.filter((x) => x.resource === q.get("resource"));
    return ok(list);
  }
  if (p === "/readings" && m === "POST") {
    const meter = s.meters.find((x) => x.id === body?.meterId);
    if (!meter) return fail("Счётчик не найден");
    if (!body.month || !Number.isFinite(Number(body.value))) return fail("Некорректные данные показания", 400);
    updateState(() => {
      const existing = meter.readings.find((r) => r.month === body.month);
      if (existing) Object.assign(existing, body);
      else meter.readings.push({ month: body.month, value: Number(body.value), takenAt: body.takenAt || null, status: "ок" });
      meter.readings.sort((a, b) => a.month.localeCompare(b.month));
    });
    return ok({ meterId: meter.id, ...body });
  }
  if (p === "/analytics/summary" && m === "GET") {
    const month = q.get("month") || allMonths(s).at(-1);
    return ok(networkStats(s, month, { normalize: q.get("normalize") !== "false" }));
  }
  if (p === "/analytics/anomalies") return ok(anomalyList(s));
  if (p === "/recommendations") return ok(recommendations(s));
  if (p === "/forecast") return ok(forecast(s));
  if (p === "/scenario" && m === "POST") return ok(scenarioSavings(s, { scenario: body?.scenario || body }));
  if (p === "/tasks" && m === "GET") return ok(deepClone(s.tasks));
  if (p === "/tasks" && m === "POST") {
    const task = { id: uid("task"), done: false, ...body };
    updateState((st) => st.tasks.push(task));
    return ok(task);
  }
  match = p.match(/^\/tasks\/([^/]+)$/);
  if (match && m === "PATCH") {
    const task = s.tasks.find((t) => t.id === match[1]);
    if (!task) return fail("Работа не найдена");
    updateState(() => Object.assign(task, body));
    return ok(deepClone(task));
  }
  if (p === "/dictionaries" && m === "GET") return ok(deepClone(s.dictionaries));
  match = p.match(/^\/dictionaries\/([^/]+)$/);
  if (match && m === "POST") {
    const kind = match[1];
    if (!(kind in s.dictionaries)) return fail("Справочник не найден");
    updateState((st) => st.dictionaries[kind].push(body), `Офлайн: добавлен элемент справочника ${kind}`);
    return ok(body);
  }
  if (p === "/assistant" && m === "POST") {
    return ok({ answer: assistantAnswer(s, body?.question || ""), source: "rules", factsRefs: ["/analytics/summary", "/analytics/anomalies", "/recommendations", "/forecast"] });
  }
  if (p === "/ocr" && m === "POST") {
    return ok({ recognized: false, value: null, message: "Автораспознавание недоступно: введите показание вручную и подтвердите его." });
  }
  if (p === "/export" && m === "GET") {
    if (q.get("format") === "json") return ok(snapshot());
    return ok(toCSV(exportRows(s)));
  }
  return fail(`Маршрут ${m} ${p} не найден`);
}

/** HTTP-first: реальный сервер, при недоступности — локальный фасад. */
export async function request(method, path, body = null) {
  if (typeof fetch === "function") {
    try { return await http(method, path, body); }
    catch { /* сеть недоступна — работаем офлайн */ }
  }
  return localRequest(method, path, body);
}

export async function login(loginName, password) {
  const result = await request("POST", "/login", { login: loginName, password });
  if (result.status === 200 && result.data?.token) {
    clearTimeout(syncTimer);
    saveToken(result.data.token);
  }
  return result;
}

export async function loginAs(userId) {
  const s = getState();
  const user = s.users?.find((u) => u.id === userId);
  if (!user) return null;
  return login(user.login, user.password || "demo123");
}

let remoteReady = false;
let syncError = null;
let syncTimer = null;
let applyingRemote = false;

/**
 * Смена роли: сначала отменяем отложенную запись старым токеном, затем
 * получаем новую сессию и состояние строго в области данных новой роли.
 */
export async function switchRole(userId) {
  clearTimeout(syncTimer);
  const s = getState();
  const user = s.users?.find((u) => u.id === userId);
  if (!user) return null;
  applyingRemote = true;
  updateState((st) => {
    st.settings.role = user.role;
    st.settings.userId = user.id;
    if (user.departmentId) st.settings.departmentId = user.departmentId;
  });
  applyingRemote = false;

  const result = await login(user.login, user.password || "demo123");
  if (result.status !== 200) {
    syncError = result.data?.error || "Не удалось сменить роль";
    return result;
  }
  try {
    const remote = await http("GET", "/state");
    if (remote.status === 200 && Array.isArray(remote.data?.departments)) {
      applyingRemote = true;
      replaceState(remote.data);
      applyingRemote = false;
      syncError = null;
    } else {
      syncError = remote.data?.error || "Сервер недоступен, включён офлайн-режим";
    }
  } catch {
    syncError = "Сервер недоступен, включён офлайн-режим";
  }
  return result;
}

/** Поднимает сессию и подтягивает общее хранилище при запуске интерфейса. */
export async function initRemote() {
  const s = getState();
  const user = s.users?.find((u) => u.id === s.settings?.userId) || s.users?.[0];
  if (user) await switchRole(user.id);
  remoteReady = true;
  return remoteStatus();
}

subscribe((s) => {
  if (!remoteReady || applyingRemote || !token()) return;
  clearTimeout(syncTimer);
  const scheduledToken = token();
  syncTimer = setTimeout(async () => {
    /* Роль могла смениться, пока запись была отложена: не шлём старым токеном. */
    if (token() !== scheduledToken) return;
    const result = await request("PUT", "/state", s);
    syncError = result.status === 200 ? null : (result.data?.error || "Не удалось синхронизировать изменения");
  }, 350);
});

export const api = { request, localRequest, login, loginAs, switchRole, initRemote, remoteStatus, endpoints: ENDPOINTS, openapiSpec };

if (typeof window !== "undefined") window.PostEnergyAPI = api;
