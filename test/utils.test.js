import test from "node:test";
import assert from "node:assert/strict";
import { localISODate } from "../js/utils.js";

test("дата берётся из локального времени, а не из UTC", () => {
  assert.equal(localISODate(new Date(2026, 0, 1, 0, 30)), "2026-01-01");
  assert.equal(localISODate(new Date(2026, 10, 30, 23, 59)), "2026-11-30");
});
