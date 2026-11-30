import test from "node:test";
import assert from "node:assert/strict";
import {
  execFileHidden,
  execFileHiddenSync,
  spawnHiddenSync,
} from "./hidden-process.mjs";

test("统一隐藏子进程工具可正常执行并强制拒绝关闭 windowsHide", async () => {
  const syncResult = spawnHiddenSync(process.execPath, ["-e", "process.stdout.write('sync-ok')"], {
    encoding: "utf8",
  });
  assert.equal(syncResult.status, 0);
  assert.equal(syncResult.stdout, "sync-ok");

  const fileSyncOut = execFileHiddenSync(process.execPath, ["-e", "process.stdout.write('exec-sync-ok')"], {
    encoding: "utf8",
  });
  assert.equal(fileSyncOut, "exec-sync-ok");

  const { stdout } = await execFileHidden(process.execPath, ["-e", "process.stdout.write('exec-async-ok')"], {
    encoding: "utf8",
  });
  assert.equal(stdout, "exec-async-ok");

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
