import assert from "node:assert/strict";

const sha = /^[a-f0-9]{40}$/;

// Keep an unapproved Application pinned to its current immutable revision.
export async function promoteFleet({ canary, followers, cap, current, revision, publish, verify }) {
  const names = [canary, ...followers];
  assert.ok(Number.isInteger(cap) && cap > 0 && cap <= followers.length, "Invalid follower cap");
  assert.equal(new Set(names).size, names.length, "Duplicate deployment target");
  assert.ok(sha.test(revision) && names.every(name => sha.test(current[name])), "Expected full commit IDs");

  const pins = { ...current };
  const batches = [[canary]];
  for (let i = 0; i < followers.length; i += cap) batches.push(followers.slice(i, i + cap));

  for (const batch of batches) {
    for (const name of batch) pins[name] = revision;
    await publish({ ...pins });
    const failed = await verify(batch, revision);
    if (failed.length) return { pins, failed };
  }
  return { pins, failed: [] };
}
