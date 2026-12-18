"""Run the full backend unittest suite and refresh all backend-tests.json reports.

Only refreshes reports when the full suite passes, so the release publisher's
freshness/status checks cannot be satisfied by a partial or failing run.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIRS = [
    "deletion",
    "import-sites",
    "reminder-rules-edit",
    "external-allocations",
    "dispatch-date",
    "bulk-edit",
    "bulk-node-status",
    "material-import",
    "reminders-edit",
    "design-change",
]


def main() -> int:
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    completed = subprocess.run(
        [sys.executable, "-m", "unittest", "discover", "-s", "tests"],
        cwd=str(ROOT),
        env=env,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
    )
    output = (completed.stdout or "") + (completed.stderr or "")
    print(output, end="")
    match = re.search(r"Ran (\d+) tests?", output)
    total = int(match.group(1)) if match else 0
    passed = completed.returncode == 0
    if not passed:
        print(f"Backend suite failed (exit {completed.returncode}); reports not refreshed.", file=sys.stderr)
        return completed.returncode or 1
    report = {
        "status": "passed",
        "verified_at": datetime.now(timezone.utc).isoformat(),
        "counts": {"total": total, "passed": total, "failed": 0, "errors": 0, "skipped": 0},
        "note": f"python -m unittest discover -s tests: Ran {total} tests OK",
        "source": "tools/run_backend_report.py",
    }
    for name in REPORT_DIRS:
        path = ROOT / "test-artifacts" / name / "backend-tests.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"WROTE {path.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
