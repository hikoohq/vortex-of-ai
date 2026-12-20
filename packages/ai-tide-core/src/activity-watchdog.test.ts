import * as assert from "node:assert/strict";
import { test } from "node:test";
import { createActivityWatchdog } from "./activity-watchdog.js";

test("activity defers timeout until one full idle interval", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const onTimeout = t.mock.fn();
  const watchdog = createActivityWatchdog(10, onTimeout);
  for (let index = 0; index < 3; index++) {
    t.mock.timers.tick(9);
    watchdog.touch();
    assert.equal(watchdog.timedOut, false);
  }
  t.mock.timers.tick(10);
  assert.equal(watchdog.timedOut, true);
  watchdog.touch();
  t.mock.timers.tick(20);
  assert.equal(onTimeout.mock.callCount(), 1);
});

test("cleared and disabled watchdogs stay inactive", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const onTimeout = t.mock.fn();
  for (const timeout of [10, 0, -1]) {
    const watchdog = createActivityWatchdog(timeout, onTimeout);
    if (timeout > 0) {
      watchdog.clear();
      watchdog.clear();
    }
    watchdog.touch();
    t.mock.timers.tick(20);
    assert.equal(watchdog.timedOut, false);
  }
  assert.equal(onTimeout.mock.callCount(), 0);
});
