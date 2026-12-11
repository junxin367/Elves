import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import {
  execFileHidden,
  execFileHiddenSync,
  spawnHidden,
  spawnHiddenSync,
} from "./hidden-process.mjs";

test("统一隐藏子进程工具可正常执行并强制拒绝关闭 windowsHide", async () => {
  const syncResult = spawnHiddenSync(process.execPath, ["-e", "process.stdout.write('sync-ok')"], {
    encoding: "utf8",
  });
  assert.equal(syncResult.status, 0);
  assert.equal(syncResult.stdout, "sync-ok");

  const asyncOut = await new Promise((resolve, reject) => {
    const child = spawnHidden(process.execPath, ["-e", "process.stdout.write('spawn-ok')"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", chunk => out += chunk.toString("utf8"));
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(out) : reject(new Error(`exit ${code}`)));
  });
  assert.equal(asyncOut, "spawn-ok");

  const fileSyncOut = execFileHiddenSync(process.execPath, ["-e", "process.stdout.write('exec-sync-ok')"], {
    encoding: "utf8",
  });
  assert.equal(fileSyncOut, "exec-sync-ok");

  const { stdout } = await execFileHidden(process.execPath, ["-e", "process.stdout.write('exec-async-ok')"], {
    encoding: "utf8",
  });
  assert.equal(stdout, "exec-async-ok");

  assert.throws(
    () => spawnHidden(process.execPath, ["-v"], { windowsHide: false }),
    /禁止关闭 windowsHide/,
  );
  assert.throws(
    () => spawnHiddenSync(process.execPath, ["-v"], { windowsHide: false }),
    /禁止关闭 windowsHide/,
  );
  assert.throws(
    () => execFileHiddenSync(process.execPath, ["-v"], { windowsHide: false }),
    /禁止关闭 windowsHide/,
  );
  await assert.rejects(
    () => execFileHidden(process.execPath, ["-v"], { windowsHide: false }),
    /禁止关闭 windowsHide/,
  );
});
