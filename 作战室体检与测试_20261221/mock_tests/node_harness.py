"""Isolated Node.js ESM harness for read-only mock regression testing.

Every invocation runs inside a fresh tempfile.TemporaryDirectory() so tests never
touch live data/, config/, logs/, memory/, or output/ directories.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[2]
RESULT_MARKER = "__HARNESS_RESULT__"


def resolve_node_executable() -> str:
    preferred = Path(r"D:\nodejs\node.exe")
    if preferred.is_file():
        return str(preferred)
    found = shutil.which("node")
    if found:
        return found
    raise RuntimeError("Node.js executable not found (checked D:\\nodejs\\node.exe and PATH)")


NODE_EXE = resolve_node_executable()


def run_node_scenario(esm_body: str, payload: dict[str, Any] | None = None, timeout: int = 25) -> dict[str, Any]:
    """Execute an async ESM scenario inside an isolated temp directory.

    The injected scope provides:
      - input: parsed JSON payload dict
      - tmpDir: isolated temporary directory path (auto-removed after run)
      - rootUrl: file:/// URL to PROJECT_ROOT (for read-only module imports)
      - mod(relPath): helper returning dynamic import() of PROJECT_ROOT/relPath
      - emit(obj): helper that writes the single JSON result marker line
    """
    wrapper = f"""
import fs from 'node:fs';
import path from 'node:path';
import {{ pathToFileURL }} from 'node:url';

const rawInput = fs.readFileSync(0, 'utf8');
const env = JSON.parse(rawInput);
const input = env.payload || {{}};
const tmpDir = env.tmpDir;
const rootDir = env.rootDir;
const rootUrl = pathToFileURL(rootDir + path.sep).href;
const mod = (relPath) => import(new URL(relPath, rootUrl).href);
const emit = (obj) => {{
  process.stdout.write('\\n{RESULT_MARKER}' + JSON.stringify(obj) + '\\n');
}};

try {{
{esm_body}
}} catch (err) {{
  emit({{ __harnessError: true, name: err?.name || 'Error', message: err?.message || String(err), stack: err?.stack || '' }});
  process.exitCode = 2;
}}
"""
    with tempfile.TemporaryDirectory(prefix="warroom_audit_") as tmp_dir:
        stdin_obj = {
            "payload": payload or {},
            "tmpDir": tmp_dir,
            "rootDir": str(PROJECT_ROOT),
        }
        proc = subprocess.run(
            [NODE_EXE, "--input-type=module", "--eval", wrapper],
            input=json.dumps(stdin_obj, ensure_ascii=False),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=tmp_dir,
            timeout=timeout,
            env={**os.environ, "NO_COLOR": "1"},
        )

        marker_line = None
        for line in reversed(proc.stdout.splitlines()):
            if line.startswith(RESULT_MARKER):
                marker_line = line[len(RESULT_MARKER) :]
                break

        if marker_line is None:
            raise AssertionError(
                f"Node harness exited with code {proc.returncode} without result marker.\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )

        result = json.loads(marker_line)
        if result.get("__harnessError"):
            raise AssertionError(
                f"Node harness error ({result.get('name')}): {result.get('message')}\n{result.get('stack', '')}"
            )
        if proc.returncode != 0:
            raise AssertionError(
                f"Node harness exited with code {proc.returncode}.\nSTDERR:\n{proc.stderr}"
            )
        return result
