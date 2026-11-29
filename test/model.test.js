import test from "node:test";
import assert from "node:assert/strict";
import { createSeedState, MONTHS, PROJECT_TODAY, scopedDepartments } from "../js/data.js";
import {
  allMonths, consumptionDetail, applicableResources, tariffFor, scenarioSavings,
  forecast, nextMonthKey, anomalyList, exportRows, energyPassportRows, recommendations,
  networkStats, monthlySeries, cacheStats, isMyDepartmentTask, valueForEveryone,
} from "../js/model.js";

const state = createSeedState();
const months = allMonths(state);

test("сид детерминирован и масштабируем: 36 месяцев, 120 отделений", () => {
  assert.equal(MONTHS.length, 36);
  assert.equal(state.departments.length, 120);
  assert.equal(state.meters.length, 360);
  assert.equal(PROJECT_TODAY, "2026-11-30");
  assert.equal(state.settings.today, PROJECT_TODAY, "дата сида фиксирована: контрольные числа не зависят от календаря");
  assert.deepEqual(createSeedState().departments[0], state.departments[0]);
  assert.ok(state.tasks.some((t) => t.departmentId === "dep_001"));
  assert.ok(state.tasks.some((t) => t.departmentId === "dep_002"));
});

test("нет двойного учёта газа и тепла", () => {
  const gasDep = state.departments.find((d) => d.hasGas);
  const resources = applicableResources(state, gasDep);
  assert.ok(resources.includes("gas"));
  assert.ok(!resources.includes("heat"));
  const meters = state.meters.filter((m) => m.departmentId === gasDep.id).map((m) => m.resource);
  assert.ok(!meters.includes("heat"));
});

test("расход считается по разности показаний с трансформаторным коэффициентом", () => {
  const meter = state.meters.find((m) => m.resource === "electricity" && m.multiplier === 30);
  assert.ok(meter);
  const month = "2026-10";
  const cur = meter.readings.find((r) => r.month === month).value;
  const prev = meter.readings.find((r) => r.month === "2026-09").value;
  const detail = consumptionDetail(meter, month, months);
  assert.ok(Math.abs(detail.value - (cur - prev) * 30) < 0.02);
});

test("пропуск, откат и замена счётчика не маскируются нулём", () => {
  const rollbackMeter = state.meters.find((m) => m.departmentId === "dep_008" && m.resource === "electricity");
  assert.equal(consumptionDetail(rollbackMeter, "2026-02", months).status, "откат показаний");
  assert.equal(consumptionDetail(rollbackMeter, "2026-03", months).status, "пропуск");
  assert.match(consumptionDetail(rollbackMeter, "2026-04", months).status, /пропуск месяца/);
  const replaced = state.meters.find((m) => m.replacedAt);
  const after = replaced.readings.find((r) => r.month === replaced.replacedAt);
  assert.equal(after.reset, true);
  assert.ok(consumptionDetail(replaced, replaced.replacedAt, months).value > 0);
});

test("тариф действует в своём периоде", () => {
  assert.ok(tariffFor(state, "heat", "moscow", "2025-12") < tariffFor(state, "heat", "moscow", "2026-01"));
  assert.equal(tariffFor(state, "heat", "moscow", "2026-01"), 2050);
});

test("сценарий считает только применимые ресурсы и CO₂ в тоннах", () => {
  const gasDep = state.departments.find((d) => d.hasGas);
  const scenario = { heatSetpoint: -2, acSetpoint: 0, ledDelta: 0, doorDelta: 0, visitorsDelta: 0 };
  const gasOnly = scenarioSavings(state, { scenario, departments: [gasDep] });
  const heatOnly = scenarioSavings(state, { scenario, departments: [state.departments.find((d) => !d.hasGas)] });
  assert.ok(gasOnly.saving >= 0 && heatOnly.saving > 0);
  assert.equal(gasOnly.co2Unit, "т CO₂-экв/год");
  assert.ok(gasOnly.co2 > 0);
});

test("прогноз на следующий месяц с доверительным диапазоном", () => {
  const f = forecast(state);
  assert.equal(f.next, nextMonthKey(months));
  assert.ok(f.low <= f.value && f.value <= f.high);
  assert.match(f.method, /ожидаемое\(next\)/);
});

test("аномалии находят заданный скачок и объясняют его", () => {
  const list = anomalyList(state, months.slice(-12));
  const spike = list.find((a) => a.departmentId === "dep_028" && a.month === "2026-07" && a.resource === "electricity");
  assert.ok(spike, "заданный скачок должен быть найден");
  assert.ok(spike.reason.length > 10);
  assert.ok(["высокая", "средняя", "низкая"].includes(spike.confidence));
});

test("заготовка энергопаспорта содержит реквизиты, EnPI и 12 периодов", () => {
  const dep = state.departments[0];
  const rows = energyPassportRows(state, dep);
  assert.deepEqual(rows[0], ["Раздел", "Показатель", "Значение", "Ед."]);
  assert.ok(rows.some((r) => r[1] === "261-ФЗ, ГОСТ Р ИСО 50001"));
  assert.ok(rows.some((r) => r[1] === "Средний расход на площадь"));
  assert.equal(rows.filter((r) => r[0] === "Период" && r[1].startsWith("20")).length, 12);
});

test("эффект рекомендаций не зависит от системной даты, пока задана дата проекта", () => {
  const base = recommendations(state).reduce((sum, r) => sum + r.saving, 0);
  assert.ok(base > 0);
  const explicit = createSeedState();
  explicit.settings.today = PROJECT_TODAY;
  assert.equal(recommendations(explicit).reduce((sum, r) => sum + r.saving, 0), base);
  const earlier = createSeedState();
  earlier.settings.today = "2026-11-01";
  assert.notEqual(recommendations(earlier).reduce((sum, r) => sum + r.saving, 0), base);
});

test("сводка и экспорт не содержат NaN", () => {
  const net = networkStats(state, "2026-11", { months });
  assert.equal(net.stats.length, 120);
  assert.ok(net.totals.cost > 0);
  const rows = exportRows(state);
  assert.ok(rows.length > 1000);
  assert.ok(!rows.slice(1).some((row) => row.some((cell) => String(cell).includes("NaN"))));
  assert.ok(recommendations(state).every((r) => Number.isFinite(r.saving)));
});

test("ряды и аномалии переиспользуют расчёты отделений и месяцев", () => {
  const state = createSeedState();
  const start = cacheStats(state);
  monthlySeries(state);
  const afterSeries = cacheStats(state);
  assert.ok(afterSeries.departmentStats.misses > 0);
  assert.ok(afterSeries.ratios.misses > 0);
  anomalyList(state, months.slice(-12));
  const afterAnomalies = cacheStats(state);
  assert.ok(afterAnomalies.departmentStats.hits > afterSeries.departmentStats.hits);
  assert.ok(afterAnomalies.ratios.misses === afterSeries.ratios.misses, "аномалии не пересчитывают отношения заново");
});

test("область данных по ролям ограничена", () => {
  const manager = createSeedState();
  manager.settings.userId = "u_manager";
  assert.equal(scopedDepartments(manager).length, 1);
  const regional = createSeedState();
  regional.settings.userId = "u_regional";
  assert.equal(scopedDepartments(regional).length, 20);
});

test("польза для всех считается из состояния и ограничивается по ролям", () => {
  const everyone = valueForEveryone(state);
  assert.equal(everyone.departments, 120);
  assert.equal(everyone.meters, 360);
  assert.ok(everyone.autoHoursPerMonth > 0);
  assert.ok(everyone.contractorTasks > 0);
  assert.ok(everyone.laborHours > 0);
  assert.ok(everyone.terminalVisits > 0);
  assert.ok(Number.isFinite(everyone.avgSlaHours));

  const employee = createSeedState();
  employee.settings.userId = "u_employee";
  const own = valueForEveryone(employee);
  assert.equal(own.departments, 1);
  assert.equal(own.meters, 3);
});

test("фильтр «моё отделение» использует текущего пользователя, а не имя исполнителя", () => {
  const employee = createSeedState();
  employee.settings.userId = "u_employee";
  assert.ok(isMyDepartmentTask(employee, { departmentId: "dep_002", assignee: "Любой исполнитель" }));
  assert.ok(isMyDepartmentTask(employee, state.tasks.find((t) => t.departmentId === "dep_002")));
  assert.ok(!isMyDepartmentTask(employee, { departmentId: "dep_003", assignee: "Иванова" }));
  assert.ok(!isMyDepartmentTask(state, { departmentId: "dep_002", assignee: "Иванова" }));
});
