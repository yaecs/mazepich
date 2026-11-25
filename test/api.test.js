import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "postenergy-api-"));
const dataFile = path.join(tmp, "store.json");
const port = 19000 + Math.floor(Math.random() * 900);
const base = `http://localhost:${port}/api`;
let child;

before(async () => {
  child = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATA_FILE: dataFile },
    stdio: "ignore",
  });
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return;
    } catch { /* сервер ещё стартует */ }
    await delay(50);
  }
  throw new Error("Сервер не запустился за 4 секунды");
});

after(async () => {
  if (child && !child.killed) child.kill();
  if (child) await delay(150);
});

async function call(endpoint, { method = "GET", body, token } = {}) {
  const res = await fetch(base + endpoint, {
    method,
    headers: {
      Connection: "close",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get("content-type") || "";
  return { status: res.status, type, data: type.includes("json") ? await res.json() : await res.text() };
}

async function login(role) {
  const res = await call("/login", { method: "POST", body: { login: role, password: "demo123" } });
  assert.equal(res.status, 200, `вход ${role}`);
  return res.data.token;
}

test("здоровье, неизвестный маршрут и защита API", async () => {
  const health = await call("/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.storage, "json-file");
  const unknown = await call("/unknown");
  assert.equal(unknown.status, 404);
  assert.match(unknown.type, /json/);
  const noAuth = await call("/departments");
  assert.equal(noAuth.status, 401);
});

test("пять демо-ролей и ограничение области данных", async () => {
  const expected = { admin: 120, region: 20, exploit: 120, manager: 1, employee: 1 };
  for (const [loginName, count] of Object.entries(expected)) {
    const token = await login(loginName);
    const res = await call("/departments?limit=500", { token });
    assert.equal(res.status, 200, loginName);
    assert.equal(res.data.total, count, loginName);
  }
});

test("запрет изменения справочников не администратору", async () => {
  for (const role of ["region", "exploit", "manager", "employee"]) {
    const token = await login(role);
    const res = await call("/dictionaries/works", { method: "POST", body: { name: "тест" }, token });
    assert.equal(res.status, 403, role);
  }
  const admin = await login("admin");
  const res = await call("/dictionaries/works", { method: "POST", body: { name: "Проверка шланга" }, token: admin });
  assert.equal(res.status, 201);
});

test("отделение и счётчики создаются, монотонность показаний проверяется", async () => {
  const admin = await login("admin");
  const created = await call("/departments", {
    method: "POST",
    token: admin,
    body: { name: "Тестовое отделение", regionId: "moscow", area: 100, type: "Отделение", visitorsPerDay: 100, staff: 4 },
  });
  assert.equal(created.status, 201);
  const meters = await call(`/meters?departmentId=${created.data.id}`, { token: admin });
  assert.deepEqual(meters.data.items.map((m) => m.resource).sort(), ["electricity", "heat", "water"]);
  const reading = await call("/readings", {
    method: "POST", token: admin,
    body: { meterId: meters.data.items[0].id, month: "2026-11", value: 1000, takenAt: "2026-11-25" },
  });
  assert.equal(reading.status, 200);

  const seedMeters = await call("/meters?departmentId=dep_001&resource=electricity", { token: admin });
  const meterId = seedMeters.data.items[0].id;
  const current = seedMeters.data.items[0].readings.find((r) => r.month === "2026-10").value;
  const rollback = await call("/readings", {
    method: "POST", token: admin, body: { meterId, month: "2026-11", value: current - 10 },
  });
  assert.equal(rollback.status, 400);
  assert.match(rollback.data.error, /Откат показаний/);
});

test("сотрудник не может изменить чужое отделение, но видит своё", async () => {
  const employee = await login("employee");
  const own = await call("/departments/dep_002", { token: employee });
  assert.equal(own.status, 200);
  const foreign = await call("/departments/dep_003", { method: "PATCH", body: { name: "Взлом" }, token: employee });
  assert.equal(foreign.status, 404);
  const allowed = await call("/departments/dep_002", { method: "PATCH", body: { phone: "+7 900 000-00-00" }, token: employee });
  assert.equal(allowed.status, 200);

  const regional = await login("region");
  const inRegion = await call("/departments/dep_001", { method: "PATCH", body: { note: "проверка региона" }, token: regional });
  assert.equal(inRegion.status, 200);
  const outOfRegion = await call("/departments/dep_002", { method: "PATCH", body: { note: "вне региона" }, token: regional });
  assert.equal(outOfRegion.status, 404);
});

test("аналитика, рекомендации, прогноз и ИИ-адаптер доступны по API", async () => {
  const token = await login("admin");
  const summary = await call("/analytics/summary?month=2026-11", { token });
  assert.equal(summary.status, 200);
  assert.equal(summary.data.stats.length, 121);
  assert.ok(summary.data.totals.cost > 0);
  const anomalies = await call("/analytics/anomalies", { token });
  assert.ok(Array.isArray(anomalies.data));
  const recs = await call("/recommendations", { token });
  assert.ok(recs.data.length >= 5);
  const forecast = await call("/forecast", { token });
  assert.equal(forecast.data.next, "2026-12");
  const assistant = await call("/assistant", { method: "POST", body: { question: "Что делать с отоплением?" }, token });
  assert.equal(assistant.status, 200);
  assert.ok(["rules", "llm", "rules-fallback"].includes(assistant.data.source));
  assert.ok(assistant.data.factsRefs.length > 0);
});

test("экспорт CSV/JSON и синхронизация состояния", async () => {
  const token = await login("admin");
  const csv = await call("/export?format=csv", { token });
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  assert.ok(csv.data.startsWith("Месяц;"));
  const rawCsv = await fetch(`${base}/export?format=csv`, {
    headers: { Connection: "close", Authorization: `Bearer ${token}` },
  }).then((r) => r.arrayBuffer());
  assert.deepEqual(Array.from(new Uint8Array(rawCsv).slice(0, 3)), [0xEF, 0xBB, 0xBF]);
  const json = await call("/export?format=json", { token });
  assert.equal(json.data.departments.length, 121);

  const employee = await login("employee");
  const forbidden = await call("/state", { method: "PUT", token: employee, body: { ...json.data, departments: json.data.departments.map((d) => d.id === "dep_003" ? { ...d, name: "Чужое" } : d) } });
  assert.equal(forbidden.status, 403);
  const saved = await call("/state", { method: "PUT", token, body: json.data });
  assert.equal(saved.status, 200);
  assert.ok(fs.existsSync(dataFile));
  assert.ok(fs.existsSync(`${dataFile}.bak`));
});

test("ограниченная роль не стирает чужие отделения при синхронизации", async () => {
  const employee = await login("employee");
  const scoped = await call("/state", { token: employee });
  assert.equal(scoped.data.departments.length, 1);
  const changed = {
    ...scoped.data,
    departments: scoped.data.departments.map((d) => ({ ...d, phone: "+7 900 111-22-33" })),
  };
  const saved = await call("/state", { method: "PUT", token: employee, body: changed });
  assert.equal(saved.status, 200);

  const admin = await login("admin");
  const all = await call("/departments?limit=500", { token: admin });
  assert.equal(all.data.total, 121, "общее хранилище сохранило все отделения");
  assert.equal(all.data.items.find((d) => d.id === "dep_002").phone, "+7 900 111-22-33");
  assert.notEqual(all.data.items.find((d) => d.id === "dep_003").name, "Чужое");
});

test("openapi.json описывает реальные HTTP-маршруты", () => {
  const spec = JSON.parse(fs.readFileSync(path.join(root, "openapi.json"), "utf8"));
  assert.equal(spec.openapi, "3.0.3");
  for (const route of ["/login", "/departments", "/meters", "/readings", "/ocr", "/analytics/anomalies", "/recommendations", "/assistant", "/export", "/state"]) {
    assert.ok(spec.paths[route], `отсутствует маршрут ${route}`);
  }
});
