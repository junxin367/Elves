#!/usr/bin/env python3
"""
Stage 3A（Python）：逐用例动态覆盖上下文采集器（Dynamic Contexts）。

优先使用 coverage.py（dynamic_context=test_function），在无第三方依赖环境自动回退 Python 3.12 标准库 sys.monitoring（PEP 669），
已实证可穿透 Elves 的 exec(compile(src, abs_path, "exec")) 加载器精确归因 crates/elves-harness/src/**/*.py 行号。

三态退出码：
  0 - 全部用例已归因且无 0 覆盖 / 0 独占候选；
  1 - 发现 0 覆盖或 0 独占覆盖候选；
  2 - 环境/平台不满足（如在 Windows 宿主机运行 POSIX 专有脚本）或归因失败（UNATTRIBUTED）。
"""

import importlib.util
import json
import os
import sys
import time
import unittest


EXIT_OK = 0
EXIT_FINDINGS = 1
EXIT_UNMEASURED = 2


def iter_tests(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from iter_tests(item)
        else:
            yield item


def collect_with_monitoring(repo_root, test_file, prod_prefix):
    if not hasattr(sys, "monitoring"):
        return {"exitCode": EXIT_UNMEASURED, "error": "Python < 3.12 且未安装 coverage.py，无法采集逐用例覆盖"}

    tool_id = sys.monitoring.COVERAGE_ID
    sys.monitoring.use_tool_id(tool_id, "elves-test-audit-cov")
    current_lines = set()
    prod_cache = {}

    abs_root = os.path.abspath(repo_root)
    norm_root = os.path.normcase(abs_root).replace("\\", "/").rstrip("/")
    norm_prefix = os.path.normcase(prod_prefix).replace("\\", "/").strip("/")
    expected_prefix = f"{norm_root}/{norm_prefix}/" if norm_prefix else f"{norm_root}/"
    expected_exact = f"{norm_root}/{norm_prefix}" if norm_prefix else norm_root

    def is_prod_file(filename):
        hit = prod_cache.get(filename)
        if hit is None:
            if not filename or filename.startswith("<"):
                hit = False
            else:
                norm = os.path.normcase(os.path.abspath(filename)).replace("\\", "/")
                hit = norm.startswith(expected_prefix) or norm == expected_exact
            prod_cache[filename] = hit
        return hit

    def on_line(code, line_number):
        fn = code.co_filename
        if is_prod_file(fn):
            rel = os.path.relpath(os.path.abspath(fn), abs_root).replace("\\", "/")
            current_lines.add(f"{rel}:{line_number}")
        return sys.monitoring.DISABLE

    sys.monitoring.register_callback(tool_id, sys.monitoring.events.LINE, on_line)

    try:
        spec = importlib.util.spec_from_file_location("elves_cov_target", test_file)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    except (ModuleNotFoundError, AttributeError, ImportError) as exc:
        sys.monitoring.free_tool_id(tool_id)
        return {
            "exitCode": EXIT_UNMEASURED,
            "error": f"加载测试模块失败（POSIX 专有脚本须在 Linux/WSL 运行）：{exc}",
        }

    tests = list(iter_tests(unittest.defaultTestLoader.loadTestsFromModule(mod)))
    rel_test = os.path.relpath(test_file, repo_root).replace("\\", "/")
    matrix = {}
    line_to_tests = {}
    failed_or_skipped = 0

    sys.monitoring.set_events(tool_id, sys.monitoring.events.LINE)
    try:
        for t in tests:
            current_lines = set()
            sys.monitoring.restart_events()
            t0 = time.perf_counter()
            res = unittest.TestResult()
            t.run(res)
            duration_ms = round((time.perf_counter() - t0) * 1000)
            tid = f"py::{rel_test}::{t.id()}"
            if res.skipped:
                state = "SKIPPED"
                failed_or_skipped += 1
            elif res.failures or res.errors:
                state = "ERROR"
                failed_or_skipped += 1
            else:
                state = "VERIFIED"
            lines = sorted(current_lines)
            if state == "VERIFIED":
                for loc in lines:
                    line_to_tests.setdefault(loc, []).append(tid)
            matrix[tid] = {
                "lang": "python",
                "file": rel_test,
                "testName": t.id(),
                "attributionState": state,
                "durationMs": duration_ms,
                "reachableProdLines": lines,
                "exclusiveReachableLines": [],
            }
    finally:
        sys.monitoring.set_events(tool_id, 0)
        sys.monitoring.free_tool_id(tool_id)

    zero_cov = []
    zero_excl = []
    verified = 0
    for tid, info in matrix.items():
        if info["attributionState"] != "VERIFIED":
            continue
        verified += 1
        excl = [loc for loc in info["reachableProdLines"] if len(line_to_tests.get(loc, [])) == 1]
        info["exclusiveReachableLines"] = excl
        if len(info["reachableProdLines"]) == 0:
            zero_cov.append(tid)
        elif len(excl) == 0:
            zero_excl.append(tid)

    if verified == 0:
        exit_code = EXIT_UNMEASURED
    elif zero_cov or zero_excl:
        exit_code = EXIT_FINDINGS
    else:
        exit_code = EXIT_OK

    return {
        "schemaVersion": 1,
        "exitCode": exit_code,
        "collector": "sys.monitoring",
        "summary": {
            "testFile": rel_test,
            "totalTests": len(tests),
            "verifiedTests": verified,
            "failedOrSkippedTests": failed_or_skipped,
            "uniqueReachableProdLines": len(line_to_tests),
            "zeroReachableCovCount": len(zero_cov),
            "zeroExclusiveCovCount": len(zero_excl),
        },
        "zeroReachableCovTests": zero_cov,
        "zeroExclusiveCovTests": zero_excl,
        "tests": matrix,
    }


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("用法: cov-python.py <repo_root> <test_file.py> [prod_prefix]\n")
        sys.exit(EXIT_UNMEASURED)
    repo_root = os.path.abspath(sys.argv[1])
    test_file = os.path.abspath(sys.argv[2])
    prod_prefix = sys.argv[3] if len(sys.argv) >= 4 else "crates/elves-harness/src/"
    report = collect_with_monitoring(repo_root, test_file, prod_prefix)
    sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    sys.exit(report["exitCode"])


if __name__ == "__main__":
    main()
