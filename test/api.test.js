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

test("экспорт CSV/JSON и синхронизация только настроек интерфейса", async () => {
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

  const saved = await call("/state", { method: "PUT", token, body: { settings: { month: "2026-10" } } });
  assert.equal(saved.status, 200);
  assert.ok(fs.existsSync(dataFile));
  assert.ok(fs.existsSync(`${dataFile}.bak`));
});

test("PUT /state не принимает сущности и не обходит проверку показаний", async () => {
  const employee = await login("employee");
  const scoped = await call("/state", { token: employee });
  assert.equal(scoped.data.departments.length, 1);
  const meter = scoped.data.meters.find((m) => m.resource === "electricity");
  const latest = [...meter.readings].sort((a, b) => a.month.localeCompare(b.month)).at(-1);
  const body = {
    ...scoped.data,
    departments: scoped.data.departments.map((d) => ({ ...d, phone: "+7 900 111-22-33" })),
    meters: scoped.data.meters.map((m) => m.id === meter.id
      ? { ...m, readings: m.readings.map((r) => r.month === latest.month ? { ...r, value: 0 } : r) }
      : m),
  };
  const rejected = await call("/state", { method: "PUT", token: employee, body });
  assert.equal(rejected.status, 400);
  assert.match(rejected.data.error, /REST/);

  const admin = await login("admin");
  const all = await call("/departments?limit=500", { token: admin });
  assert.equal(all.data.total, 121, "общее хранилище сохранило все отделения");
  assert.notEqual(all.data.items.find((d) => d.id === "dep_002").phone, "+7 900 111-22-33");
  const after = await call(`/meters/${meter.id}`, { token: employee });
  assert.equal(after.data.readings.find((r) => r.month === latest.month).value, latest.value);
});

test("пароли и хэши не попадают в API и экспорт", async () => {
  const employee = await login("employee");
  for (const endpoint of ["/me", "/state", "/export?format=json"]) {
    const res = await call(endpoint, { token: employee });
    assert.equal(res.status, 200, endpoint);
    const users = res.data.users || (res.data.user ? [res.data.user] : []);
    assert.ok(users.length > 0, endpoint);
    for (const u of users) {
      assert.equal(u.password, undefined, `${endpoint}: пароль`);
      assert.equal(u.passwordHash, undefined, `${endpoint}: хэш`);
    }
  }
});

test("массовое присваивание и некорректные значения отклоняются", async () => {
  const employee = await login("employee");
  const before = await call("/departments/dep_002", { token: employee });
  const hacked = await call("/departments/dep_002", {
    method: "PATCH", token: employee,
    body: { id: "dep_hacked", regionId: "sochi", area: -5 },
  });
  assert.ok(hacked.status >= 400);
  const after = await call("/departments/dep_002", { token: employee });
  assert.equal(after.data.id, "dep_002");
  assert.equal(after.data.regionId, before.data.regionId);
  assert.ok(after.data.area > 0);

  const admin = await login("admin");
  const badArea = await call("/departments/dep_002", { method: "PATCH", token: admin, body: { area: -5 } });
  assert.equal(badArea.status, 400);
  const badFloors = await call("/departments/dep_002", { method: "PATCH", token: admin, body: { floors: 1.5 } });
  assert.equal(badFloors.status, 400);

  const task = await call("/tasks", { method: "POST", token: employee, body: { title: "Проверка SLA", departmentId: "dep_002", dueDate: "2026-12-01" } });
  assert.equal(task.status, 201);
  const moved = await call(`/tasks/${task.data.id}`, { method: "PATCH", token: employee, body: { departmentId: "dep_003" } });
  assert.ok(moved.status >= 400);
});

test("пользовательские поля проверяются по типу и области применения", async () => {
  const admin = await login("admin");
  const created = await call("/dictionaries/customFields", {
    method: "POST", token: admin,
    body: { id: "meterCheckDate", name: "Поверка счётчика", type: "date", target: "meter" },
  });
  assert.equal(created.status, 201);

  const wrongTarget = await call("/departments/dep_002", {
    method: "PATCH", token: admin, body: { custom: { meterCheckDate: "2026-12-01" } },
  });
  assert.equal(wrongTarget.status, 400);
  assert.match(wrongTarget.data.error, /области/);

  const badDate = await call("/meters/meter_dep_002_electricity", {
    method: "PATCH", token: admin, body: { custom: { meterCheckDate: "не дата" } },
  });
  assert.equal(badDate.status, 400);

  const goodDate = await call("/meters/meter_dep_002_electricity", {
    method: "PATCH", token: admin, body: { custom: { meterCheckDate: "2026-12-01" } },
  });
  assert.equal(goodDate.status, 200);
  assert.equal(goodDate.data.custom.meterCheckDate, "2026-12-01");
});

test("сводка отделений доступна по отдельному маршруту", async () => {
  const token = await login("admin");
  const res = await call("/departments/summary?month=2026-11", { token });
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.data));
  assert.equal(res.data.length, 121);
});

test("матрица ролей: сотрудник не имеет аналитики и сценариев", async () => {
  const employee = await login("employee");
  for (const endpoint of ["/analytics/summary", "/analytics/series", "/analytics/anomalies", "/forecast"]) {
    const res = await call(endpoint, { token: employee });
    assert.equal(res.status, 403, endpoint);
  }
  const scenario = await call("/scenario", { method: "POST", token: employee, body: { heatSetpoint: -1 } });
  assert.equal(scenario.status, 403);
  for (const role of ["admin", "region", "exploit", "manager"]) {
    const token = await login(role);
    const res = await call("/analytics/summary", { token });
    assert.equal(res.status, 200, role);
  }
});

test("существующее показание не перезаписывается молча", async () => {
  const admin = await login("admin");
  const meters = await call("/meters?departmentId=dep_001&resource=electricity", { token: admin });
  const meterId = meters.data.items[0].id;
  const existing = meters.data.items[0].readings.find((r) => r.month === "2026-10");
  const duplicate = await call("/readings", {
    method: "POST", token: admin,
    body: { meterId, month: "2026-10", value: existing.value + 1 },
  });
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.data.error, /уже есть/);
  const overwrite = await call("/readings", {
    method: "POST", token: admin,
    body: { meterId, month: "2026-10", value: existing.value + 1, overwrite: true },
  });
  assert.equal(overwrite.status, 200);
  const activity = await call("/state", { token: admin });
  assert.ok(activity.data.activity.some((a) => a.text.includes("Показание") && a.text.includes("2026-10")));
});

test("кэш аналитики инвалидируется после изменения данных", async () => {
  const admin = await login("admin");
  const before = await call("/analytics/summary?month=2026-11", { token: admin });
  const area = before.data.totals.area;
  const dep = await call("/departments/dep_001", { token: admin });
  const patch = await call("/departments/dep_001", {
    method: "PATCH", token: admin, body: { area: dep.data.area + 1 },
  });
  assert.equal(patch.status, 200);
  const after = await call("/analytics/summary?month=2026-11", { token: admin });
  assert.equal(after.data.totals.area, area + 1);
});

test("хранилище сериализуется компактно", async () => {
  const admin = await login("admin");
  await call("/state", { method: "PUT", token: admin, body: { settings: { month: "2026-09" } } });
  const raw = fs.readFileSync(dataFile, "utf8");
  assert.ok(raw.includes('"departments"'), "в файле должно быть состояние");
  assert.ok(!raw.includes('\n  "'), "ожидалась компактная запись без отступов");
});

test("openapi.json описывает реальные HTTP-маршруты", () => {
  const spec = JSON.parse(fs.readFileSync(path.join(root, "openapi.json"), "utf8"));
  assert.equal(spec.openapi, "3.0.3");
  for (const route of ["/login", "/departments", "/meters", "/readings", "/ocr", "/analytics/anomalies", "/recommendations", "/assistant", "/export", "/state"]) {
    assert.ok(spec.paths[route], `отсутствует маршрут ${route}`);
  }
});

/* Последний тест: запись за 2026-12 сдвигает окно прогноза, поэтому она не
   должна влиять на контрольные числа предыдущих проверок. */
test("шаг скринкаста: сотрудник вводит показание за 2026-12", async () => {
  const employee = await login("employee");
  const meters = await call("/meters?departmentId=dep_002&resource=electricity", { token: employee });
  assert.equal(meters.status, 200);
  const meter = meters.data.items[0];
  assert.equal(meter.id, "meter_dep_002_electricity");
  const last = [...meter.readings].sort((a, b) => a.month.localeCompare(b.month)).at(-1);
  assert.equal(last.month, "2026-11", "сид заканчивается ноябрём 2026");
  const saved = await call("/readings", {
    method: "POST", token: employee,
    body: { meterId: meter.id, month: "2026-12", value: last.value + 120, takenAt: "2026-12-01" },
  });
  assert.equal(saved.status, 200, saved.data.error || "");
  assert.equal(saved.data.month, "2026-12");
  const after = await call(`/meters/${meter.id}`, { token: employee });
  assert.equal(after.data.readings.find((r) => r.month === "2026-12").value, last.value + 120);
});
