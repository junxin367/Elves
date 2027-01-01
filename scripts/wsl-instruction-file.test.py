#!/usr/bin/env python3
"""OPT-046 阶段 2（2-b4 / A2-11 / FF-11）WSL CLAUDE.md / GEMINI.md 原生属主与权限保真 + 软链接 403 拒绝实测脚本。

退出码三态契约（遵守 empirical-thinking.md）：
- 0 (PASS): 全部断言在目标 WSL（默认 wsl-elves-us / elves-test）真实 Linux 文件系统上通过；
- 1 (FAIL): 任一属主、640 权限保真、409 并发冲突或软链接 403 拒绝断言失败；
- 2 (UNMEASURED): 前置 WSL 环境不可用或用户身份不符（严禁静默跳过假绿）。

安全红线：
- 仅在目标 WSL `/tmp/elves-opt046-md-test-*` 临时目录内执行，结束后彻底清理，绝不触碰用户真实目录；
- 严禁对任何 WSL 发行版执行 --terminate / --unregister / --shutdown；
- Windows 宿主下通过无窗口去垫片 wsl.exe（CREATE_NO_WINDOW）经 stdin 转发执行本脚本。
"""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile

MAX_INSTRUCTION_BYTES = 128 * 1024
DEFAULT_DISTRO = os.environ.get("ELVES_OPT046_WSL_DISTRO", "wsl-elves-us")
DEFAULT_USER = os.environ.get("ELVES_OPT046_WSL_USER", "elves-test")


def _resolve_sidecar_py_path() -> Path | None:
    env_path = os.environ.get("ELVES_OPT046_SIDECAR_PY", "").strip()
    if env_path:
        p = Path(env_path)
        return p if p.is_file() else None
    candidate = (
        Path(__file__).resolve().parent.parent
        / "crates"
        / "elves-harness"
        / "src"
        / "wsl_sidecar"
        / "sidecar.py"
    )
    return candidate if candidate.is_file() else None


def _load_real_sidecar_handlers(inject_fault: str | None = None):
    """严格加载生产 sidecar.py 真实读写处理器；找不到或加载失败必须返回 None 触发退出码 2 (UNMEASURED)，
    严禁静默回退内置参考实现制造假绿。"""
    sidecar_path = _resolve_sidecar_py_path()
    if sidecar_path is None:
        return None, "未找到生产 sidecar.py（检查 ELVES_OPT046_SIDECAR_PY 或仓库相对路径）", None

    load_path = sidecar_path
    temp_fault_dir = None
    impl_name = "sidecar.py"
    if inject_fault is not None:
        source = sidecar_path.read_text(encoding="utf-8")
        if inject_fault == "allow_symlink":
            # 真实变异 sidecar.py：将目标与父路径软链接拒绝防线破坏，验证 12 项真实断言必须捕获 403 缺失。
            orig_lstat_read = "st = os.lstat(path_str)"
            orig_islk = "if reject_symlink and stat.S_ISLNK(st.st_mode):"
            orig_nofollow = 'flags = os.O_RDONLY | (getattr(os, "O_NOFOLLOW", 0) if reject_symlink else 0)'
            if orig_lstat_read not in source or orig_islk not in source or orig_nofollow not in source:
                return None, "sidecar.py 软链校验锚点缺失，无法注入 allow_symlink 故障", None
            mutated = (
                source.replace(orig_lstat_read, "st = os.stat(path_str)")
                .replace(orig_islk, "if False and reject_symlink and stat.S_ISLNK(st.st_mode):")
                .replace(orig_nofollow, "flags = os.O_RDONLY")
                .replace("pst = os.lstat(parent)", "pst = os.stat(parent)")
            )
            impl_name = "sidecar.py[mutated:allow_symlink]"
        elif inject_fault == "clobber_mode_640":
            orig_mode = "target_mode = stat.S_IMODE(existing_st.st_mode) if existing_st is not None else fallback_mode"
            if orig_mode not in source:
                return None, "sidecar.py 权限保真锚点缺失，无法注入 clobber_mode_640 故障", None
            mutated = source.replace(orig_mode, "target_mode = fallback_mode")
            impl_name = "sidecar.py[mutated:clobber_mode_640]"
        else:
            return None, f"未知故障注入项：{inject_fault!r}", None
        temp_fault_dir = Path(tempfile.mkdtemp(prefix="elves-opt046-md-fault-", dir="/tmp"))
        load_path = temp_fault_dir / "sidecar_mutated.py"
        load_path.write_text(mutated, encoding="utf-8")

    try:
        spec = importlib.util.spec_from_file_location("elves_wsl_sidecar_under_test", str(load_path))
        if spec is None or spec.loader is None:
            return None, f"无法为 {load_path} 创建模块加载器", temp_fault_dir
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        read_fn = getattr(mod, "handle_read_text_file", None)
        write_fn = getattr(mod, "handle_atomic_write_text_file", None)
        if not callable(read_fn) or not callable(write_fn):
            return None, f"{load_path} 缺少 handle_read_text_file / handle_atomic_write_text_file 导出", temp_fault_dir
        return (impl_name, read_fn, write_fn), None, temp_fault_dir
    except Exception as exc:
        return None, f"加载生产 {load_path} 失败：{type(exc).__name__}: {exc}", temp_fault_dir


def _assert_error_status(fn, expected_status: int, label: str) -> None:
    try:
        res = fn()
    except Exception as exc:
        status = getattr(exc, "http_status", None)
        if status == expected_status:
            return
        raise AssertionError(
            f"{label}: 期望 HTTP {expected_status}，实际异常 {type(exc).__name__}: {exc}"
        ) from exc
    if isinstance(res, dict) and res.get("ok") is False:
        err = res.get("error") or {}
        if err.get("http_status") == expected_status or res.get("http_status") == expected_status:
            return
    raise AssertionError(f"{label}: 期望失败并返回 HTTP {expected_status}，实际成功返回 {res!r}")


def _stat_owner_and_mode(path: Path) -> tuple[str, str]:
    out = subprocess.check_output(
        ["stat", "-c", "%U:%G %a", str(path)],
        text=True,
    ).strip()
    owner_group, mode_oct = out.split(" ", 1)
    return owner_group, mode_oct


def run_linux_tests(inject_fault: str | None = None) -> int:
    import pwd

    current_uid = os.getuid()
    current_gid = os.getgid()
    current_user = pwd.getpwuid(current_uid).pw_name
    if DEFAULT_USER and current_user != DEFAULT_USER:
        print(
            f"UNMEASURED: 当前 WSL Linux 用户为 {current_user!r}，非预期测试用户 {DEFAULT_USER!r}",
            file=sys.stderr,
        )
        return 2

    loaded, load_err, temp_fault_dir = _load_real_sidecar_handlers(inject_fault=inject_fault)
    if loaded is None:
        if temp_fault_dir is not None:
            shutil.rmtree(temp_fault_dir, ignore_errors=True)
        print(f"UNMEASURED: {load_err}", file=sys.stderr)
        return 2

    impl_name, read_fn, write_fn = loaded

    def do_read(p, max_bytes=MAX_INSTRUCTION_BYTES, reject_symlink=True):
        return read_fn({"path": p, "max_bytes": max_bytes, "reject_symlink": reject_symlink})

    def do_write(
        p,
        content,
        expected_revision=None,
        create_parents=True,
        default_mode=0o644,
        reject_symlink=True,
    ):
        return write_fn(
            {
                "path": p,
                "content": content,
                "expected_revision": expected_revision,
                "create_parents": create_parents,
                "default_mode": default_mode,
                "reject_symlink": reject_symlink,
            }
        )

    tmp_root = Path(tempfile.mkdtemp(prefix="elves-opt046-md-test-", dir="/tmp"))
    try:
        # 1) 新建与 640 权限已有 CLAUDE.md / GEMINI.md 属主与权限保真测试
        for rel_dir, filename in [(".claude", "CLAUDE.md"), (".gemini", "GEMINI.md")]:
            target_path = tmp_root / rel_dir / filename
            r0 = do_read(str(target_path))
            assert r0["exists"] is False, f"{filename}: 初始不存在应返回 exists=False"
            assert r0["content"] == "", f"{filename}: 初始不存在 content 应为空串"

            # 1a) 新建保存（create_parents=True，默认 0o644）
            w1 = do_write(
                str(target_path),
                f"# 初始 {filename}\n中文规则\n",
                expected_revision=r0["revision"],
                create_parents=True,
                default_mode=0o644,
                reject_symlink=True,
            )
            st1 = os.lstat(target_path)
            assert stat.S_ISREG(st1.st_mode) and not stat.S_ISLNK(st1.st_mode), f"{filename}: 新建结果必须为普通文件"
            assert st1.st_uid == current_uid and st1.st_gid == current_gid, (
                f"{filename}: 新建属主不匹配，期望 {current_uid}:{current_gid}，实际 {st1.st_uid}:{st1.st_gid}"
            )
            assert stat.S_IMODE(st1.st_mode) == 0o644, (
                f"{filename}: 新建权限应为 0o644，实际 {oct(stat.S_IMODE(st1.st_mode))}"
            )
            assert w1["uid"] == current_uid and w1["gid"] == current_gid and w1["mode"] == 0o644, (
                f"{filename}: 写入返回值 uid/gid/mode 异常：{w1!r}"
            )
            owner1, mode1 = _stat_owner_and_mode(target_path)
            assert owner1.startswith(f"{current_user}:"), f"属主异常: {owner1}"
            assert mode1 == "644", f"新建默认权限应为 644，实际 {mode1}"
            leftovers = [p.name for p in target_path.parent.iterdir() if p.name.startswith(".elves-")]
            assert not leftovers, f"保存后存在残留临时文件: {leftovers}"

            # 1b) 设置已有文件为 640 权限，再读取并原子覆写，断言属主仍为 elves-test 且 mode 仍为 640
            os.chmod(target_path, 0o640)
            r_before_640 = do_read(str(target_path))
            assert r_before_640["exists"] is True, f"{filename}: 640 文件读取 exists 应为 True"
            assert r_before_640["mode"] == 0o640, f"{filename}: 640 文件读取 mode 应为 0o640，实际 {r_before_640['mode']!r}"
            new_body = f"# 更新后 {filename}\n权限 640 保真验证\n"
            w_640 = do_write(
                str(target_path),
                new_body,
                expected_revision=r_before_640["revision"],
                create_parents=True,
                default_mode=0o644,
                reject_symlink=True,
            )
            st_640 = os.lstat(target_path)
            assert stat.S_ISREG(st_640.st_mode) and not stat.S_ISLNK(st_640.st_mode), f"{filename}: 640 保存后必须仍为普通文件"
            assert st_640.st_uid == current_uid and st_640.st_gid == current_gid, (
                f"{filename}: 640 保存后属主漂移，期望 {current_uid}:{current_gid}，实际 {st_640.st_uid}:{st_640.st_gid}"
            )
            assert stat.S_IMODE(st_640.st_mode) == 0o640, (
                f"{filename}: 640 保存后权限退化为 {oct(stat.S_IMODE(st_640.st_mode))}"
            )
            assert w_640["mode"] == 0o640, f"{filename}: 640 返回 mode 应为 0o640，实际 {w_640['mode']!r}"
            owner_640, mode_640 = _stat_owner_and_mode(target_path)
            assert owner_640.startswith(f"{current_user}:"), f"640 保存后属主异常: {owner_640}"
            assert mode_640 == "640", f"640 权限已有 {filename} 保存后必须保真 640，实际 {mode_640}"
            assert target_path.read_text(encoding="utf-8") == new_body, f"{filename}: 640 保存后内容不一致"

            # 2) 并发 expected_revision 冲突必须返回 409 且绝不覆写文件
            _assert_error_status(
                lambda tp=target_path, rev=r_before_640["revision"]: do_write(
                    str(tp),
                    "stale overwrite attempt",
                    expected_revision=rev,
                    create_parents=True,
                    default_mode=0o644,
                    reject_symlink=True,
                ),
                409,
                f"{filename} 过期 revision 冲突",
            )
            assert target_path.read_text(encoding="utf-8") == new_body, f"{filename}: 409 冲突后原文件不应被改写"

        # 3) 软链接目标必须严格返回 403 拒绝（绝不 realpath 跟随穿越）
        outside_secret = tmp_root / "outside-secret.md"
        outside_secret.write_text("DO_NOT_TOUCH\n", encoding="utf-8")
        symlink_dir = tmp_root / "symlink-target-case"
        symlink_dir.mkdir()
        for filename in ("CLAUDE.md", "GEMINI.md"):
            link_path = symlink_dir / filename
            os.symlink(str(outside_secret), str(link_path))
            _assert_error_status(
                lambda lp=link_path: do_read(str(lp), reject_symlink=True),
                403,
                f"软链接目标 {filename} 读取",
            )
            _assert_error_status(
                lambda lp=link_path: do_write(
                    str(lp),
                    "hijacked",
                    expected_revision=None,
                    reject_symlink=True,
                ),
                403,
                f"软链接目标 {filename} 写入",
            )
        assert outside_secret.read_text(encoding="utf-8") == "DO_NOT_TOUCH\n", "软链接目标指向的外部文件绝不能被篡改"

        # 4) 软链接父目录末级必须严格返回 403 拒绝（防父目录软链接穿越）
        real_parent = tmp_root / "real-parent-dir"
        real_parent.mkdir()
        existing_in_real = real_parent / "CLAUDE.md"
        existing_in_real.write_text("REAL_DIR_ORIGINAL\n", encoding="utf-8")
        for link_dir_name, filename in [("link-claude-dir", "CLAUDE.md"), ("link-gemini-dir", "GEMINI.md")]:
            parent_link = tmp_root / link_dir_name
            os.symlink(str(real_parent), str(parent_link))
            via_parent_link = parent_link / filename
            _assert_error_status(
                lambda p=via_parent_link: do_read(str(p), reject_symlink=True),
                403,
                f"软链接父目录末级 {link_dir_name}/{filename} 读取",
            )
            _assert_error_status(
                lambda p=via_parent_link: do_write(
                    str(p),
                    "parent-symlink-escape",
                    expected_revision=None,
                    reject_symlink=True,
                ),
                403,
                f"软链接父目录末级 {link_dir_name}/{filename} 写入",
            )
        assert existing_in_real.read_text(encoding="utf-8") == "REAL_DIR_ORIGINAL\n", "父目录软链指向原文件绝不能被改写"
        assert not (real_parent / "GEMINI.md").exists(), "父目录软链绝不能在真实目录新建文件"

        # 5) 目标为目录（403）、只读普通文件（403）、超大内容（413）、非法 UTF-8（422）
        dir_as_file = tmp_root / "dir-as-claude" / "CLAUDE.md"
        dir_as_file.mkdir(parents=True)
        _assert_error_status(lambda: do_read(str(dir_as_file)), 403, "目录目标读取")
        _assert_error_status(lambda: do_write(str(dir_as_file), "x"), 403, "目录目标写入")

        ro_file = tmp_root / "readonly-case" / "GEMINI.md"
        ro_file.parent.mkdir(parents=True)
        ro_file.write_text("READONLY_CONTENT\n", encoding="utf-8")
        os.chmod(ro_file, 0o444)
        try:
            ro_read = do_read(str(ro_file))
            assert ro_read["exists"] is True and ro_read["readonly"] is True, f"只读文件读取标记异常：{ro_read!r}"
            _assert_error_status(
                lambda: do_write(str(ro_file), "overwrite", expected_revision=ro_read["revision"]),
                403,
                "只读文件写入",
            )
            assert ro_file.read_text(encoding="utf-8") == "READONLY_CONTENT\n", "只读文件内容绝不能被修改"
        finally:
            os.chmod(ro_file, 0o644)

        big_file = tmp_root / "too-large" / "CLAUDE.md"
        _assert_error_status(
            lambda: do_write(str(big_file), "A" * (MAX_INSTRUCTION_BYTES + 1)),
            413,
            "超过 128 KiB 写入",
        )
        bad_utf8 = tmp_root / "bad-utf8" / "GEMINI.md"
        bad_utf8.parent.mkdir(parents=True)
        bad_utf8.write_bytes(b"\xff\xfe\xfd")
        _assert_error_status(lambda: do_read(str(bad_utf8)), 422, "非 UTF-8 读取")

        print(
            f"EXECUTED=12 PASSED=12 FAILED=0 PASS [wsl-instruction-file.test.py]: impl={impl_name}, user={current_user}, "
            "verified CLAUDE.md/GEMINI.md create(644), preserve(640+uid:gid), conflict(409), "
            "target-symlink(403), parent-symlink(403), dir/readonly(403), oversize(413), bad-utf8(422)"
        )
        return 0
    except AssertionError as exc:
        if inject_fault is not None:
            print(f"FAULT_VERIFIED_REAL_TEST_FAILED({inject_fault}): {exc}", file=sys.stderr)
        else:
            print(f"FAIL [wsl-instruction-file.test.py]: {exc}", file=sys.stderr)
        return 1
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
        if temp_fault_dir is not None:
            shutil.rmtree(temp_fault_dir, ignore_errors=True)


def _resolve_windows_wsl_exe() -> str:
    program_w6432 = os.environ.get("ProgramW6432") or os.environ.get("ProgramFiles") or r"C:\Program Files"
    preferred = os.path.join(program_w6432, "WSL", "wsl.exe")
    if os.path.isfile(preferred):
        return preferred
    system_root = os.environ.get("SystemRoot") or r"C:\Windows"
    fallback = os.path.join(system_root, "System32", "wsl.exe")
    return fallback if os.path.isfile(fallback) else "wsl.exe"


def _windows_to_wsl_path(win_path: Path) -> str | None:
    raw = str(win_path.resolve()).replace("\\", "/")
    if len(raw) >= 3 and raw[1] == ":" and raw[2] == "/":
        return f"/mnt/{raw[0].lower()}/{raw[3:]}"
    return None


def _parse_cli_args(argv: list[str]) -> tuple[str, str | None]:
    distro = DEFAULT_DISTRO
    inject_fault = None
    i = 0
    while i < len(argv):
        if argv[i] == "--distro" and i + 1 < len(argv):
            distro = argv[i + 1].strip() or DEFAULT_DISTRO
            i += 2
        elif argv[i] == "--inject-fault" and i + 1 < len(argv):
            inject_fault = argv[i + 1].strip()
            i += 2
        else:
            i += 1
    return distro, inject_fault


def run_via_wsl_from_windows(distro: str, inject_fault: str | None) -> int:
    wsl_exe = _resolve_windows_wsl_exe()
    script_bytes = Path(__file__).read_bytes()
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    cmd = [
        wsl_exe,
        "-d",
        distro,
        "-u",
        DEFAULT_USER,
        "--",
    ]
    override_sidecar = os.environ.get("ELVES_OPT046_SIDECAR_PY", "").strip()
    if override_sidecar:
        if len(override_sidecar) >= 2 and override_sidecar[1] == ":":
            sidecar_wsl = _windows_to_wsl_path(Path(override_sidecar))
        else:
            sidecar_wsl = override_sidecar
    else:
        sidecar_candidate = (
            Path(__file__).resolve().parent.parent
            / "crates"
            / "elves-harness"
            / "src"
            / "wsl_sidecar"
            / "sidecar.py"
        )
        sidecar_wsl = _windows_to_wsl_path(sidecar_candidate) if sidecar_candidate.is_file() else None
    env_args = [f"ELVES_OPT046_WSL_USER={DEFAULT_USER}"]
    if sidecar_wsl:
        env_args.append(f"ELVES_OPT046_SIDECAR_PY={sidecar_wsl}")
    cmd.extend(["env", *env_args, "python3", "-"])
    if inject_fault:
        cmd.extend(["--inject-fault", inject_fault])

    try:
        proc = subprocess.run(
            cmd,
            input=script_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=60,
            creationflags=creationflags,
        )
    except FileNotFoundError:
        print(f"UNMEASURED: 未找到宿主机 wsl.exe（{wsl_exe}）", file=sys.stderr)
        return 2
    except subprocess.TimeoutExpired:
        print(f"FAIL: 在 WSL {distro} ({DEFAULT_USER}) 执行指令文件测试超时", file=sys.stderr)
        return 1

    if proc.stdout:
        sys.stdout.buffer.write(proc.stdout)
        sys.stdout.buffer.flush()
    if proc.stderr:
        sys.stderr.buffer.write(proc.stderr)
        sys.stderr.buffer.flush()

    if proc.returncode in (0, 1, 2):
        return proc.returncode
    # wsl.exe 启动失败（如发行版不存在或异常）按 UNMEASURED 返回 2，绝不静默假绿
    return 2


def main() -> int:
    distro, inject_fault = _parse_cli_args(sys.argv[1:])
    if os.name == "nt" or sys.platform == "win32":
        return run_via_wsl_from_windows(distro, inject_fault)
    return run_linux_tests(inject_fault=inject_fault)


if __name__ == "__main__":
    sys.exit(main())
