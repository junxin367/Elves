/**
 * 统一后台子进程调用工具（Node.js 脚本侧）。
 * 用户要求把命令调用统一封装为工具，避免各脚本单独引入 `node:child_process` 遗漏 `windowsHide: true`。
 * 本模块强制开启 `windowsHide: true`，并由 `crates/elves-core/tests/command_policy.rs` 门禁禁止其他脚本绕过。
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function hiddenOptions(options = {}) {
  if (options && options.windowsHide === false) {
    throw new Error("后台脚本命令禁止关闭 windowsHide；如需可见交互终端请走显式交互入口");
  }
  return { ...options, windowsHide: true };
}

export function spawnHidden(file, args = [], options = {}) {
  return spawn(file, args, hiddenOptions(options));
}

export function spawnHiddenSync(file, args = [], options = {}) {
  return spawnSync(file, args, hiddenOptions(options));
}

export function execFileHiddenSync(file, args = [], options = {}) {
  return execFileSync(file, args, hiddenOptions(options));
}

export async function execFileHidden(file, args = [], options = {}) {
  return execFileAsync(file, args, hiddenOptions(options));
}
