import test from "node:test";
import assert from "node:assert/strict";
import {
  hoursFromSchedule, occupancyFor, expectedConsumption, normalizeConsumption,
  gasFactor, seasonOf, climate,
} from "../js/physics.js";
import { REGION_MAP } from "../js/data.js";

const region = { temps: Array(12).fill(-5), normTemps: Array(12).fill(-5) };
const dep = {
  area: 100, staff: 5, visitorsPerDay: 200, visitMinutes: 6,
  schedule: "Пн–Пт 09:00–18:00", openingsPerDay: 100, doorType: "обычная",
  heatSetpoint: 22, acSetpoint: 24, ledShare: 0.5, hasAc: true, gasM3PerGcal: 135.9,
};

test("расписание: средние часы в сутки по дням недели, а не сумма интервалов", () => {
  assert.ok(Math.abs(hoursFromSchedule("Пн–Пт 09:00–21:00, Сб 10:00–17:00") - 67 / 7) < 1e-9);
  assert.ok(Math.abs(hoursFromSchedule("Пн-Пт 09:00-18:00") - 45 / 7) < 1e-9);
  assert.equal(hoursFromSchedule("Ежедневно 09:00–18:00"), 9);
});

test("одновременная заполняемость учитывает длительность визита", () => {
  const hours = hoursFromSchedule(dep.schedule);
  const occupancy = occupancyFor(dep, "2026-01", hours);
  assert.ok(Math.abs(occupancy - 200 * (6 / 60) / hours) < 1e-9);
});

test("внутреннее тепло уменьшает отопление и не даёт отрицательный расход", () => {
  const winter = "2026-01";
  const low = expectedConsumption({ ...dep, visitorsPerDay: 50 }, region, "heat", winter).value;
  const high = expectedConsumption({ ...dep, visitorsPerDay: 400 }, region, "heat", winter).value;
  assert.ok(high < low, `${high} должно быть меньше ${low}`);
  const extreme = expectedConsumption({ ...dep, visitorsPerDay: 100000 }, region, "heat", winter).value;
  assert.ok(extreme >= 0);
});

test("нормализация сохраняет фактическую аномалию", () => {
  const month = "2026-01";
  const model = expectedConsumption(dep, region, "electricity", month).value;
  const actual = model * 1.2;
  const normalized = normalizeConsumption(dep, region, "electricity", month, actual);
  assert.ok(normalized > 0);
  const normalizedModel = expectedConsumption(dep, region, "electricity", month).value;
  assert.ok(Math.abs(normalized / normalizedModel - 1.2) < 0.2);
});

test("газ: обоснованный коэффициент и сезонность", () => {
  assert.ok(Math.abs(gasFactor(dep) - 135.9) < 0.01);
  assert.equal(seasonOf("2026-01").id, "winter");
  assert.equal(seasonOf("2026-07").id, "summer");
  const moscow = REGION_MAP.moscow;
  assert.ok(climate(moscow, "2026-01").hdd > climate(moscow, "2026-07").hdd);
});
