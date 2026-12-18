"""断点续跑执行器：按计划顺序执行步骤，任一时刻退出后可再次运行从断点继续。

用法：
  python tools/resumable.py --plan tools/resume_plan.json --status test-artifacts/resume-status.json

机制：
- 每步开始前把 running 状态原子写入状态文件，步骤成功后写 passed；
- 再次运行会跳过已 passed 的步骤，重新执行 running/failed/未开始的步骤；
- 通过独占锁文件避免同一个状态文件被同时执行两次；进程已退出留下的旧锁会被清理；
- 步骤命令使用绝对可执行文件路径和独立参数数组，不依赖 cmd 引号；
- 每步日志写到状态文件旁的 resume-logs/<step-id>.log。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_json(path: Path, default):
    if not path.is_file():
        return default
    return json.loads(path.read_text(encoding="utf-8-sig"))


def save_json(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == 259
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def acquire_lock(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    for _ in range(2):
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, json.dumps({"pid": os.getpid(), "at": now()}).encode("utf-8"))
            os.close(fd)
            return
        except FileExistsError:
            try:
                holder = load_json(path, {})
                if not pid_alive(int(holder.get("pid", 0))):
                    path.unlink(missing_ok=True)
                    continue
            except Exception:
                path.unlink(missing_ok=True)
                continue
            raise RuntimeError(f"Another resumable run holds the lock: {path}")
    raise RuntimeError(f"Could not acquire lock: {path}")


def release_lock(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--plan", required=True)
    parser.add_argument("--status", required=True)
    parser.add_argument("--force", action="store_true", help="re-run passed steps")
    parser.add_argument("--from", dest="start_at", default="", help="start at this step id")
    parser.add_argument("--only", default="", help="run only this step id")
    args = parser.parse_args()

    plan_path = Path(args.plan).resolve()
    status_path = Path(args.status).resolve()
    plan = load_json(plan_path, None)
    if not plan or not isinstance(plan.get("steps"), list):
        raise SystemExit(f"Invalid plan: {plan_path}")
    plan_sha = hashlib.sha256(json.dumps(plan, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()
    lock_path = status_path.with_name(status_path.name + ".lock")
    acquire_lock(lock_path)
    try:
        state = load_json(status_path, {})
        if state.get("plan_sha") != plan_sha:
            state = {"plan_path": str(plan_path), "plan_sha": plan_sha, "updated_at": now(), "steps": {}}
        state.setdefault("steps", {})
        started = not args.start_at
        for step in plan["steps"]:
            step_id = str(step["id"])
            if args.start_at and step_id == args.start_at:
                started = True
            if not started:
                print(f"SKIP(before start) {step_id}")
                continue
            if args.only and step_id != args.only:
                continue
            previous = state["steps"].get(step_id, {})
            if previous.get("status") == "passed" and not args.force:
                print(f"SKIP(done) {step_id}")
                continue
            command = step["command"]
            if isinstance(command, str):
                command = [command]
            command = [str(part) for part in command]
            cwd = Path(step.get("cwd") or plan_path.parent.parent).resolve()
            log_dir = status_path.parent / "resume-logs"
            log_dir.mkdir(parents=True, exist_ok=True)
            log_path = log_dir / f"{step_id}.log"
            attempts = int(previous.get("attempts", 0)) + 1
            state["steps"][step_id] = {
                "name": step.get("name", step_id),
                "command": command,
                "status": "running",
                "attempts": attempts,
                "started_at": now(),
                "log": str(log_path),
            }
            state["updated_at"] = now()
            save_json(status_path, state)
            print(f"RUN {step_id}: {step.get('name', '')}", flush=True)
            started_at = time.time()
            try:
                with log_path.open("w", encoding="utf-8", errors="replace") as log:
                    completed = subprocess.run(
                        command,
                        cwd=str(cwd),
                        stdout=log,
                        stderr=subprocess.STDOUT,
                        encoding="utf-8",
                        errors="replace",
                        timeout=step.get("timeout"),
                    )
                code = completed.returncode
            except subprocess.TimeoutExpired:
                code = 124
                with log_path.open("a", encoding="utf-8", errors="replace") as log:
                    log.write("\n[TIMEOUT]\n")
            except Exception as exc:  # command not found etc.
                code = 127
                with log_path.open("a", encoding="utf-8", errors="replace") as log:
                    log.write(f"\n[ERROR] {exc}\n")
            entry = state["steps"][step_id]
            entry.update(
                exit_code=code,
                finished_at=now(),
                duration_seconds=round(time.time() - started_at, 1),
                status="passed" if code == 0 else "failed",
            )
            state["updated_at"] = now()
            save_json(status_path, state)
            print(f"{entry['status'].upper()} {step_id} exit={code} ({entry['duration_seconds']}s)", flush=True)
            if code != 0:
                print(f"Stopped at step {step_id}; fix the cause and rerun the same command to resume.", flush=True)
                return code
        print("ALL STEPS PASSED", flush=True)
        return 0
    finally:
        release_lock(lock_path)


if __name__ == "__main__":
    sys.exit(main())
