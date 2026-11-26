import test from "node:test";
import assert from "node:assert/strict";
import { localRequest } from "../js/api.js";
import { createSeedState, replaceState, snapshot } from "../js/data.js";

test("офлайн-фасад не отдаёт пароли в /me и /export", () => {
  replaceState(createSeedState());
  const me = localRequest("GET", "/me");
  assert.equal(me.status, 200);
  assert.ok(!JSON.stringify(me.data).includes("demo123"), "пароль попал в /me");

  const exported = localRequest("GET", "/export?format=json");
  assert.equal(exported.status, 200);
  assert.ok(!JSON.stringify(exported.data).includes("demo123"), "пароль попал в экспорт");
});

test("офлайн-фасад проверяет монотонность и повтор показаний", () => {
  replaceState(createSeedState());
  const meterId = "meter_dep_002_electricity";
  const state = snapshot();
  const meter = state.meters.find((m) => m.id === meterId);
  const months = meter.readings.map((r) => r.month).sort();
  const month = months.at(-1);
  const existing = meter.readings.find((r) => r.month === month).value;
  const [y, m] = months[0].split("-").map(Number);
  const beforeFirst = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, "0")}`;

  const duplicate = localRequest("POST", "/readings", { meterId, month, value: existing });
  assert.equal(duplicate.status, 409);

  const rollback = localRequest("POST", "/readings", { meterId, month: beforeFirst, value: existing + 10 });
  assert.equal(rollback.status, 400);

  const invalid = localRequest("POST", "/readings", { meterId, month: "2026-13", value: 1 });
  assert.equal(invalid.status, 400);
});
