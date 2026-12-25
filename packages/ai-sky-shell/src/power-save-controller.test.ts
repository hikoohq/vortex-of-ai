import * as assert from "node:assert/strict";
import { test } from "node:test";
import { PowerSaveController } from "./power-save-controller.js";

test("the power blocker follows preferences, active work, disconnect and quit", async () => {
  const active = new Set<number>();
  let count = 0;
  const controller = new PowerSaveController({
    blocker: {
      start(type) { assert.equal(type, "prevent-app-suspension"); active.add(count); return count++; },
      isStarted: id => active.has(id),
      stop(id) { assert.ok(active.delete(id)); },
    },
    logger: { warn(message) { assert.fail(message); } },
  });
  controller.setActiveWork(true);
  assert.equal(active.size, 0);
  controller.setEnabled(true);
  controller.setActiveWork(true);
  assert.deepEqual([...active], [0]);
  controller.setEnabled(false);
  assert.equal(active.size, 0);
  controller.setEnabled(true);
  controller.setActiveWork(false);
  assert.equal(active.size, 0);
  let finish!: (value: boolean) => void;
  const stale = controller.refresh(() => new Promise(resolve => { finish = resolve; }));
  controller.setActiveWork(false);
  finish(true);
  await stale;
  assert.equal(active.size, 0);
  await controller.refresh(async () => true);
  assert.deepEqual([...active], [2]);
  const late = controller.refresh(() => new Promise(resolve => { finish = resolve; }));
  controller.dispose();
  finish(true);
  await late;
  assert.equal(active.size, 0);
});
