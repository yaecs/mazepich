/* ============================================================
   Открытый API-фасад. Реализован локально на том же состоянии,
   что и интерфейс. Готов к замене на HTTP-адаптер 1С/учётной системы.
   ============================================================ */

import { getState, updateState, snapshot, REGION_MAP, findDepartment } from "./data.js";
import { networkStats, anomalyList, recommendations, exportRows, allMonths, departmentStats } from "./model.js";
import { deepClone, uid, toCSV } from "./utils.js";

export const ENDPOINTS = [
  { method: "GET", path: "/health", desc: "Проверка доступности и версия данные" },
  { method: "GET", path: "/departments", desc: "Реестр отделений с фильтрами region, type" },
  { method: "POST", path: "/departments", desc: "Создать карточку отделения" },
  { method: "GET", path: "/departments/{id}", desc: "Карточка отделения" },
  { method: "PATCH", path: "/departments/{id}", desc: "Обновить карточку" },
  { method: "DELETE", path: "/departments/{id}", desc: "Удалить отделение" },
  { method: "GET", path: "/meters?departmentId=&resource=", desc: "Счётчики и показания" },
  { method: "POST", path: "/readings", desc: "Добавить/обновить показание {meterId, month, value}" },
  { method: "GET", path: "/analytics/summary?month=&normalize=", desc: "Сводка по сети и отделениям" },
  { method: "GET", path: "/analytics/anomalies", desc: "Обнаруженные аномалии" },
  { method: "GET", path: "/recommendations", desc: "Рекомендации с оценкой эффекта" },
  { method: "GET", path: "/tasks", desc: "Журнал эксплуатационных работ" },
  { method: "POST", path: "/tasks", desc: "Создать работу" },
  { method: "PATCH", path: "/tasks/{id}", desc: "Отметить выполнение/изменить работу" },
  { method: "GET", path: "/dictionaries", desc: "Настраиваемые справочники и тарифы" },
  { method: "POST", path: "/dictionaries/{kind}", desc: "Добавить элемент справочника" },
  { method: "GET", path: "/export?format=csv|json", desc: "Выгрузка для 1С и Excel" },
];

export const openapiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Почта·Энерго API",
    version: "1.0.0",
    description: "Локальный API-фасад веб-сервиса energy-эффективности отделений. Реализация — js/api.js, адаптер 1С подключается поверх request().",
  },
  servers: [{ url: "http://localhost:8080/api" }],
  paths: ENDPOINTS.reduce((acc, e) => {
    const p = e.path.split("?")[0];
    acc[p] ||= {};
    acc[p][e.method.toLowerCase()] = {
      summary: e.desc,
      responses: { 200: { description: "Успешно" }, 404: { description: "Не найдено" } },
    };
    return acc;
  }, {}),
};

function ok(data) { return { status: 200, data }; }
function fail(message, status = 404) { return { status, data: { error: message } }; }

export async function request(method, path, body = null) {
  const m = String(method).toUpperCase();
  const url = new URL(path, "http://local.api");
  const p = url.pathname;
  const q = url.searchParams;
  const state = getState();

  if (p === "/health") return ok({ status: "ok", version: state.version, departments: state.departments.length });
  if (p === "/departments" && m === "GET") {
    let list = deepClone(state.departments);
    if (q.get("region")) list = list.filter((d) => d.regionId === q.get("region"));
    if (q.get("type")) list = list.filter((d) => d.type === q.get("type"));
    return ok(list);
  }
  if (p === "/departments" && m === "POST") {
    const dep = { ...body, id: body?.id || uid("dep") };
    updateState((s) => s.departments.push(dep), `API: создано отделение ${dep.name}`);
    return ok(dep);
  }
  let match = p.match(/^\/departments\/([^/]+)$/);
  if (match) {
    const dep = findDepartment(match[1]);
    if (!dep) return fail("Отделение не найдено");
    if (m === "GET") return ok(deepClone(dep));
    if (m === "PATCH") {
      updateState(() => Object.assign(dep, body), `API: обновлено отделение ${dep.name}`);
      return ok(deepClone(dep));
    }
    if (m === "DELETE") {
      updateState((s) => {
        s.departments = s.departments.filter((d) => d.id !== dep.id);
        s.meters = s.meters.filter((x) => x.departmentId !== dep.id);
        s.tasks = s.tasks.filter((t) => t.departmentId !== dep.id);
      }, `API: удалено отделение ${dep.name}`);
      return ok({ deleted: dep.id });
    }
  }
  if (p === "/meters" && m === "GET") {
    let list = deepClone(state.meters);
    if (q.get("departmentId")) list = list.filter((x) => x.departmentId === q.get("departmentId"));
    if (q.get("resource")) list = list.filter((x) => x.resource === q.get("resource"));
    return ok(list);
  }
  if (p === "/readings" && m === "POST") {
    const meter = state.meters.find((x) => x.id === body?.meterId);
    if (!meter) return fail("Счётчик не найден");
    if (!body.month || !Number.isFinite(Number(body.value))) return fail("Некорректные данные показания", 400);
    updateState(() => {
      const existing = meter.readings.find((r) => r.month === body.month);
      if (existing) existing.value = Number(body.value);
      else meter.readings.push({ month: body.month, value: Number(body.value) });
      meter.readings.sort((a, b) => a.month.localeCompare(b.month));
    }, `API: показание ${meter.id} за ${body.month}`);
    return ok({ meterId: meter.id, month: body.month, value: Number(body.value) });
  }
  if (p === "/analytics/summary" && m === "GET") {
    const month = q.get("month") || allMonths(state).at(-1);
    return ok(networkStats(state, month, { normalize: q.get("normalize") !== "false" }));
  }
  if (p === "/analytics/anomalies" && m === "GET") return ok(anomalyList(state));
  if (p === "/recommendations" && m === "GET") return ok(recommendations(state));
  if (p === "/tasks" && m === "GET") return ok(deepClone(state.tasks));
  if (p === "/tasks" && m === "POST") {
    const task = { id: uid("task"), done: false, ...body };
    updateState((s) => s.tasks.push(task), `API: создана работа ${task.title}`);
    return ok(task);
  }
  match = p.match(/^\/tasks\/([^/]+)$/);
  if (match && m === "PATCH") {
    const task = state.tasks.find((t) => t.id === match[1]);
    if (!task) return fail("Работа не найдена");
    updateState(() => Object.assign(task, body), `API: обновлена работа ${task.title}`);
    return ok(deepClone(task));
  }
  if (p === "/dictionaries" && m === "GET") return ok(deepClone(state.dictionaries));
  match = p.match(/^\/dictionaries\/([^/]+)$/);
  if (match && m === "POST") {
    const kind = match[1];
    if (!(kind in state.dictionaries)) return fail("Справочник не найден");
    const item = typeof body === "object" ? body : { name: String(body) };
    updateState((s) => s.dictionaries[kind].push(item), `API: добавлен элемент справочника ${kind}`);
    return ok(item);
  }
  if (p === "/export" && m === "GET") {
    if (q.get("format") === "json") return ok(snapshot());
    return ok(toCSV(exportRows(state)));
  }
  return fail(`Маршрут ${m} ${p} не найден`);
}

export const api = { request, endpoints: ENDPOINTS, openapiSpec };

if (typeof window !== "undefined") window.PostEnergyAPI = api;
