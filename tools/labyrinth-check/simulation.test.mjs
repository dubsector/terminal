// Does the pacing learn? Made-up bots (sim.mjs) are run against the real
// pacing code for ninety days, with and without learning, over several seeds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { simulate, average, USUAL } from "./sim.mjs";

const SEEDS = [1, 2, 3, 4, 5, 6];
const both = (world, extra = {}) => ({
  learned: SEEDS.map((seed) => simulate({ world, days: 90, seed, ...extra })),
  steady: SEEDS.map((seed) => simulate({ world, days: 90, seed, learning: false, ...extra })),
});

test("wastes clearly more bot time than a fixed delay on the usual mix", () => {
  const { learned, steady } = both(() => USUAL);
  const before = average(steady, 0, 90);
  const early = average(learned, 0, 7);
  const settled = average(learned, 21, 90);
  assert.ok(early > before, `first week ${early.toFixed(1)} s should already beat steady ${before.toFixed(1)} s`);
  assert.ok(settled > before * 1.4, `settled ${settled.toFixed(1)} s should beat steady ${before.toFixed(1)} s by 40%`);
});

test("still learns when only a handful of bots come by each day", () => {
  const { learned, steady } = both(() => USUAL, { scale: 0.1 });
  assert.ok(average(learned, 21, 90) > average(steady, 21, 90) * 1.25);
});

test("costs little when the fixed delay was already the best choice", () => {
  // Every bot drops the host at its first timeout, a little past the steady delay.
  const world = () => ({ A: { volume: 25, mix: [[0.8, "quitter", { timeoutMs: 7500, maxErrors: 1, count: 10 }], [0.2, "peeker", {}]] } });
  const { learned, steady } = both(world);
  assert.ok(average(learned, 21, 90) > average(steady, 21, 90) * 0.88, "trying the other ways must not cost more than about a tenth");
});

test("is no worse when nothing it does can matter", () => {
  const world = () => ({ A: { volume: 25, mix: [[1, "peeker", {}]] } });
  const { learned, steady } = both(world);
  assert.ok(Math.abs(average(learned, 0, 90) - average(steady, 0, 90)) < 0.05);
});

test("changes its mind when the bots change", () => {
  const world = (day) =>
    day < 45
      ? { A: { volume: 30, mix: [[1, "patient", {}]] } }
      : { A: { volume: 30, mix: [[1, "quitter", { timeoutMs: 6000, maxErrors: 1, count: 10 }]] } };
  const { learned, steady } = both(world);
  assert.ok(average(learned, 14, 45) > average(steady, 14, 45) * 3, "patient bots should be held far longer");
  assert.ok(average(learned, 75, 90) > average(steady, 75, 90) * 2, "a month after the change it should have adapted");
});

test("cannot be talked into short delays by bots that fake impatience", () => {
  const world = () => ({ A: { volume: 30, mix: [[0.3, "gamer", {}], [0.7, "patient", {}]] } });
  const { learned, steady } = both(world);
  assert.ok(average(learned, 21, 90) > average(steady, 21, 90) * 2);
});

test("every delay stays inside the fixed limits", () => {
  const run = simulate({ world: () => USUAL, days: 30, seed: 9, options: { minMs: 2000, maxMs: 20000 } });
  const { policy } = run;
  for (const entry of Object.values(policy.types)) {
    assert.ok(entry.underMs >= 2000 && entry.underMs <= 20000);
    for (const weights of [entry.door, entry.file]) {
      const total = Object.values(weights).reduce((a, b) => a + b, 0);
      assert.ok(Math.abs(total - 1) < 0.01, "shares add up");
      assert.ok(Object.values(weights).every((w) => w >= 0.04), "every way keeps a share");
      assert.ok(weights.steady >= 0.08, "steady keeps its larger share");
    }
  }
});
