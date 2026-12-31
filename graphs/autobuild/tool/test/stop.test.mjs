// The rules of a stop request: who ends the process, the way out when nothing does, and which failed steps it may explain.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { endedBySignal, runSpec } from "../lib/proc.mjs";
import { cutOff, stopControl } from "../lib/stop.mjs";

function control(options = {}) {
  const calls = [];
  const stop = stopControl({ log: (line) => calls.push(line), endSessions: async () => { calls.push("sessions ended"); }, exit: () => calls.push("exit"), ...options });
  return { stop, calls };
}

test("a stop during a session or a wait ends the sessions, then the process, once", async () => {
  const { stop, calls } = control();
  stop.onSignal("SIGINT");
  stop.onSignal("SIGTERM");
  await sleep(5);
  assert.deepEqual(calls, ["interrupted; stopping the running session", "sessions ended", "exit"]);
  assert.equal(stop.requested, "SIGINT");
  assert.equal(stop.signal.aborted, true);
});

test("work that unwinds ends by itself: no exit, and the request stays known", async () => {
  const { stop, calls } = control();
  const seen = await stop.unwinds(async () => { stop.onSignal("SIGTERM"); await sleep(5); return stop.check(); });
  assert.equal(seen, "SIGTERM");
  stop.dispose();
  assert.equal(calls.includes("exit"), false);
});

test("check() inside unwinding work does not end the unwinding", async () => {
  const { stop, calls } = control();
  await stop.unwinds(async () => { await stop.check(); stop.onSignal("SIGTERM"); await sleep(5); });
  stop.dispose();
  assert.equal(calls.includes("exit"), false);
});

test("unwinding that hangs, or whose sessions cannot be ended, has a way out", async () => {
  for (const endSessions of [async () => {}, () => new Promise(() => {}), async () => { throw new Error("no such process"); }]) {
    const { stop, calls } = control({ endSessions, limitMs: 20 });
    void stop.unwinds(() => new Promise(() => {}));
    stop.onSignal("SIGINT");
    await sleep(5);
    assert.equal(calls.includes("exit"), false, "not before the limit");
    await sleep(60);
    assert.equal(calls.at(-1), "exit");
    assert.match(calls.at(-2), /did not end within 0\.02 s/);
  }
});

test("a run that ended keeps no timer that could end the process later", async () => {
  const { stop, calls } = control({ limitMs: 20 });
  await stop.unwinds(async () => stop.onSignal("SIGINT"));
  stop.dispose();
  await sleep(60);
  assert.equal(calls.includes("exit"), false);
});

test("only a failure that the stop can explain is cut off", () => {
  const passed = { ok: true }, failed = { ok: false }, killed = { ok: false, endedBySignal: true };
  for (const [requested, steps, expected] of [
    [null, [failed], false], [null, [killed], false], // a step can end by a signal without any stop
    ["SIGTERM", [passed, failed], false], ["SIGTERM", [passed, killed], true],
    ["SIGINT", [passed, failed], true], ["SIGINT", [killed], true],
    ["SIGINT", [passed], false], ["SIGTERM", [], false],
  ]) assert.equal(cutOff(requested, steps), expected, JSON.stringify([requested, steps]));
});

test("a step ended by a stop request is told apart from one that failed, crashed or ran out of time", () => {
  const run = (script, timeoutMs = 10_000) => runSpec({ argv: ["bash", "-c", script], cwd: process.cwd(), env: process.env, timeoutMs }).endedBySignal ?? false;
  for (const signal of ["HUP", "INT", "TERM"]) assert.equal(run(`kill -${signal} $$; sleep 5`), true, signal);
  assert.equal(run("exit 130"), true, "a shell reports a child that Ctrl-C ended");
  for (const script of ["exit 0", "exit 1", "exit 2", "exit 127", "exit 128", "exit 137", "kill -KILL $$", "kill -SEGV $$"]) assert.equal(run(script), false, script);
  assert.equal(run("sleep 5", 100), false, "a time limit");
  assert.equal(endedBySignal({ status: null, signal: null }), false);
});
