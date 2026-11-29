import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createSeedState } from "../js/data.js";
import { computeFacts, rub, rubExact } from "../scripts/facts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readDoc = (name) => fs.readFileSync(path.join(root, name), "utf8");
const facts = JSON.parse(readDoc("docs/facts.json"));

test("docs/facts.json совпадает с вычислениями на чистом сиде", () => {
  assert.deepEqual(facts, computeFacts(createSeedState()));
});

test("презентация и документация используют числа из facts.json", () => {
  const slides = readDoc("docs/presentation.html");
  const calc = readDoc("docs/CALCULATIONS.md");
  const readme = readDoc("README.md");
  const cast = readDoc("docs/SCREENCAST.md");

  for (const file of [slides, calc, readme]) {
    assert.ok(file.includes(`${facts.months.from}…${facts.months.to}`), "диапазон месяцев");
  }
  assert.ok(slides.includes(rub(facts.recommendations.saving)), "сумма эффектов на слайдах");
  assert.ok(calc.includes(rubExact(facts.recommendations.saving)), "сумма эффектов в CALCULATIONS.md");
  assert.ok(readme.includes(rubExact(facts.recommendations.saving)), "сумма эффектов в README");
  assert.ok(slides.includes(rub(facts.cost)), "факт за месяц на слайде");
  assert.ok(slides.includes(rub(facts.expectedCost)), "ожидание на слайде");
  assert.ok(slides.includes(rub(facts.normalizedCost)), "приведённая стоимость на слайде");
  assert.ok(slides.includes(rub(facts.forecast.value)), "прогноз на слайде");
  assert.ok(calc.includes(rubExact(facts.scenario.saving)), "сценарий в CALCULATIONS.md");
  assert.ok(calc.includes(rubExact(facts.forecast.low)), "нижняя граница прогноза");
  assert.ok(calc.includes(rubExact(facts.forecast.high)), "верхняя граница прогноза");
  assert.ok(calc.includes(rubExact(facts.anomalyLoss)), "потери аномалий с копейками");
  assert.ok(cast.includes(String(facts.anomalies)), "число аномалий в сценарии скринкаста");
});
