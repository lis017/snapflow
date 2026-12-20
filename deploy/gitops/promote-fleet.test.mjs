import assert from "node:assert/strict";
import test from "node:test";
import { promoteFleet } from "./promote-fleet.mjs";

const old = "a".repeat(40);
const revision = "b".repeat(40);
const canary = "canary";
const followers = ["east", "west", "central"];
const previous = { canary: old, east: old, west: old, central: old };

test("pins advance only after the previous cohort is verified", async () => {
  const emitted = [];
  const checks = [];
  const result = await promoteFleet({ canary, followers, cap: 2, current: previous, revision,
    publish: async pins => emitted.push(pins),
    verify: async (batch, target) => {
      assert.equal(emitted.length, checks.length + 1);
      assert.equal(target, revision);
      checks.push(batch);
      return [];
    },
  });
  assert.deepEqual(checks, [["canary"], ["east", "west"], ["central"]]);
  assert.deepEqual(emitted, [
    { ...previous, canary: revision },
    { ...previous, canary: revision, east: revision, west: revision },
    { canary: revision, east: revision, west: revision, central: revision },
  ]);
  assert.deepEqual(result.failed, []);
  assert.ok(Object.values(previous).every(pin => pin === old));
});

test("canary failure retains every follower pin at all widths", async () => {
  for (const cap of [1, 2, 3]) {
    const emitted = [];
    const result = await promoteFleet({ canary, followers, cap, current: previous, revision,
      publish: async pins => emitted.push(pins),
      verify: async batch => batch,
    });
    assert.deepEqual(emitted, [{ ...previous, canary: revision }]);
    assert.deepEqual(result.failed, ["canary"]);
  }
});

test("a failed follower and a rejected HTTP check both stop future releases", async () => {
  for (const failure of ["sync", "http"]) {
    const emitted = [];
    const operation = promoteFleet({ canary, followers, cap: 2, current: previous, revision,
      publish: async pins => emitted.push(pins),
      verify: async batch => {
        if (!batch.includes("east")) return [];
        if (failure === "http") throw new Error("HTTP contract did not match");
        return ["east"];
      },
    });
    if (failure === "http") await assert.rejects(operation, /HTTP contract/);
    else assert.deepEqual((await operation).failed, ["east"]);
    assert.equal(emitted.length, 2);
    assert.ok(emitted.every(pins => pins.central === old));
  }
});
