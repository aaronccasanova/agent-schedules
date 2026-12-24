import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createScheduler } from "../packages/core/src/index.mjs";
import { validateResult } from "../packages/core/src/validation.mjs";

export async function createDeliveryFixture(testContext, { settings, ...schedulerOptions } = {}) {
  const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "schedules-delivery-"));
  const manifestFilePath = path.join(instanceDirPath, "instance.json");
  const databaseFilePath = path.join(instanceDirPath, "instance.sqlite");
  const context = { instanceManifestFilePath: manifestFilePath };
  const scheduler = createScheduler(schedulerOptions);
  const command = {
    kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"],
    workingDirPath: instanceDirPath, acceptanceBoundary: "commandCompleted", replaySafety: { mode: "repeatSafe" },
  };

  testContext.after(() => fs.rmSync(instanceDirPath, { recursive: true, force: true }));

  await call("createInstance", {
    requestId: "instance", instanceId: "test", manifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } }, settings: settings ?? {},
  });

  return { context, databaseFilePath, scheduler, call, command, createAction, createSchedule };

  async function call(operation, input = {}, options) {
    const result = await scheduler.execute(operation, input, context, options);

    validateResult(operation, result);
    assert.equal(result.ok, true, JSON.stringify(result.error));

    return result.data;
  }

  async function createAction(actionId, config = command) {
    return call("createAction", { actionId, config, requestId: "action-" + actionId });
  }

  async function createSchedule(scheduleId, actionId, overrides = {}) {
    const definition = {
      action: { actionId }, time: { kind: "at", at: "2026-01-01T00:00:00Z" },
      payload: { reminder: scheduleId }, destination: scheduleId, ...overrides,
    };

    return call("createSchedule", { scheduleId, definition, requestId: "schedule-" + scheduleId });
  }
}
