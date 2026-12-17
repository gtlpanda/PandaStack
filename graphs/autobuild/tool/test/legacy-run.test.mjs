import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { project, run } from "../test-fixtures/project.mjs";

test("legacy and empty-services loops preserve commands, gate results and exits", () => {
  for (const script of [[{ build: "F-1" }], [{ billing: true }]]) {
    const results = [undefined, []].map(services => {
      const root = project(["F-1"]);
      const file = root + "/autobuild.json";
      const config = JSON.parse(readFileSync(file));
      config.services = services;
      config.gate = [{ name: "golden", command: "echo gate >> logs/ran" }];
      writeFileSync(file, JSON.stringify(config));
      execFileSync("git", ["-C", root, "commit", "-qam", "fixture"]);
      const r = run(root, script);
      return [r.code, r.calls, r.code === 0 ? readFileSync(root + "/logs/ran", "utf8") : ""];
    });
    assert.deepEqual(results[0], results[1]);
    assert.equal(results[0][0], script[0].build ? 0 : 9);
    if (script[0].build) assert.equal(results[0][2], "gate\ngate\n");
  }
});
