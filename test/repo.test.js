import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("в репозитории зафиксированы LF и бинарные исключения", () => {
  const attrs = fs.readFileSync(path.join(root, ".gitattributes"), "utf8");
  assert.match(attrs, /^\* text=auto eol=lf$/m);
  assert.match(attrs, /^\*\.pdf binary$/m);
  try {
    const output = execFileSync("git", ["ls-files", "--eol"], { cwd: root, encoding: "utf8" });
    const crlfInIndex = output.split("\n").filter((line) => line.startsWith("i/crlf"));
    assert.deepEqual(crlfInIndex, [], "в индексе не должно быть CRLF");
  } catch (err) {
    if (err.code === "ENOENT") return; // git не установлен — проверяем только .gitattributes
    throw err;
  }
});
