#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
One-click cross-platform installer & environment checker for AI Roundtable
(Google Antigravity <-> ChatGPT / Codex <-> Official Gemini Web).

Zero third-party dependencies (Python 3.9+ stdlib only).

Usage:
  python install.py               # Install plugin, Codex bridge, and browser extension
  python install.py --check       # Dry-run environment check without modifying files
  python install.py --skip-codex  # Install Antigravity plugin only (skip ~/.codex setup)
  python install.py --uninstall   # Remove managed MCP block and installed plugin files
"""

from __future__ import annotations

import argparse
import glob
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

REPO_ROOT = Path(__file__).resolve().parent
PLUGIN_NAME = "chatgpt-workspace"

MANAGED_BEGIN = "# BEGIN ANTIGRAVITY-PROJECTS-MCP MANAGED BLOCK"
MANAGED_END = "# END ANTIGRAVITY-PROJECTS-MCP MANAGED BLOCK"


def get_paths() -> dict[str, Path]:
    home = Path.home()
    codex_dir = Path(os.environ.get("CODEX_HOME") or (home / ".codex"))
    agy_data_dir = Path(
        os.environ.get("ANTIGRAVITY_DATA_DIR") or (home / ".gemini" / "antigravity")
    )
    agy_config_dir = Path(
        os.environ.get("ANTIGRAVITY_CONFIG_DIR") or (home / ".gemini" / "config")
    )
    return {
        "home": home,
        "codex_dir": codex_dir,
        "codex_config": codex_dir / "config.toml",
        "codex_skill": codex_dir / "skills" / "antigravity-sync" / "SKILL.md",
        "agy_data_dir": agy_data_dir,
        "agy_config_dir": agy_config_dir,
        "plugin_dir": agy_config_dir / "plugins" / PLUGIN_NAME,
        "ext_dir": agy_data_dir / "scratch" / "ai-roundtable" / "gemini-web-extension",
    }


def detect_node() -> tuple[bool, str]:
    node_bin = shutil.which("node")
    if not node_bin:
        return False, "node not found on PATH (Node.js >= 22.5.0 required for node:sqlite)"
    try:
        proc = subprocess.run(
            [node_bin, "-e", "require('node:sqlite'); console.log(process.versions.node)"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        ver = (proc.stdout or "").strip()
        if proc.returncode == 0 and ver:
            return True, f"v{ver} ({node_bin}, node:sqlite OK)"
        err = (proc.stderr or "").strip().splitlines()
        msg = err[-1] if err else "node:sqlite unavailable"
        return False, f"node found ({node_bin}) but node:sqlite check failed: {msg}"
    except Exception as exc:
        return False, f"failed to run node ({node_bin}): {exc}"


def detect_codex() -> tuple[bool, str]:
    env_bin = os.environ.get("CODEX_BIN", "").strip()
    if env_bin and os.path.isfile(env_bin):
        return True, env_bin

    local_app = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    candidates = sorted(
        glob.glob(os.path.join(local_app, "OpenAI", "Codex", "bin", "*", "codex.exe")),
        key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0,
        reverse=True,
    )
    candidates.extend(
        sorted(
            glob.glob(r"C:\Program Files\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe"),
            reverse=True,
        )
    )
    which_hit = shutil.which("codex")
    if which_hit:
        candidates.append(which_hit)

    for cand in candidates:
        if cand and os.path.isfile(cand):
            return True, cand
    return False, "codex CLI not detected yet (install/sign in to ChatGPT / Codex desktop client)"


def run_check(paths: dict[str, Path]) -> int:
    print("=== AI Roundtable Environment Check ===")
    py_ok = sys.version_info >= (3, 9)
    print(f"[{'OK' if py_ok else 'FAIL'}] Python: {sys.version.split()[0]} ({sys.executable})")

    node_ok, node_info = detect_node()
    print(f"[{'OK' if node_ok else 'FAIL'}] Node.js: {node_info}")

    codex_ok, codex_info = detect_codex()
    print(f"[{'OK' if codex_ok else 'WARN'}] Codex CLI: {codex_info}")

    print(f"[INFO] Target Antigravity plugin dir : {paths['plugin_dir']}")
    print(f"[INFO] Target Codex config.toml      : {paths['codex_config']}")
    print(f"[INFO] Target Gemini Web extension   : {paths['ext_dir']}")

    if not py_ok or not node_ok:
        print("\nEnvironment check failed: please ensure Python >= 3.9 and Node.js >= 22.5.0 are installed.")
        return 1
    print("\nEnvironment check passed. Run `python install.py` to install.")
    return 0


def format_toml_single_quoted(val: str) -> str:
    # TOML literal single-quoted strings avoid Windows backslash escaping pitfalls.
    if "'" not in val:
        return f"'{val}'"
    escaped = val.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def build_codex_managed_block(python_exe: str, plugin_dir: Path) -> str:
    server_script = str(plugin_dir / "scripts" / "antigravity_mcp_server.py")
    py_str = format_toml_single_quoted(python_exe)
    script_str = format_toml_single_quoted(server_script)
    cwd_str = format_toml_single_quoted(str(plugin_dir))
    return "\n".join(
        [
            MANAGED_BEGIN,
            "[mcp_servers.antigravity_projects]",
            f"command = {py_str}",
            f"args = [\"-u\", {script_str}]",
            f"cwd = {cwd_str}",
            "startup_timeout_sec = 30",
            "tool_timeout_sec = 360",
            "",
            "[mcp_servers.antigravity_projects.env]",
            'PYTHONIOENCODING = "utf-8"',
            'PYTHONUTF8 = "1"',
            "",
            "[mcp_servers.antigravity_projects.tools.antigravity_discuss]",
            'approval_mode = "auto"',
            "output_token_limit = 25000",
            MANAGED_END,
        ]
    )


def strip_managed_block(toml_text: str) -> str:
    pattern = re.compile(
        re.escape(MANAGED_BEGIN) + r".*?" + re.escape(MANAGED_END) + r"\r?\n?",
        re.DOTALL,
    )
    return pattern.sub("", toml_text)


def install_all(paths: dict[str, Path], skip_codex: bool, skip_extension: bool) -> int:
    py_ok = sys.version_info >= (3, 9)
    node_ok, node_info = detect_node()
    if not py_ok or not node_ok:
        print(f"[ERROR] Prerequisite check failed. Python={sys.version.split()[0]}, Node={node_info}")
        return 1

    plugin_dir = paths["plugin_dir"]
    plugin_dir.mkdir(parents=True, exist_ok=True)

    # 1. Copy core Antigravity plugin files (non-destructive to any extra user skills)
    shutil.copy2(REPO_ROOT / "plugin.json", plugin_dir / "plugin.json")
    for folder in ["assets", "scripts", "sidecars", "skills"]:
        src_folder = REPO_ROOT / folder
        dst_folder = plugin_dir / folder
        shutil.copytree(src_folder, dst_folder, dirs_exist_ok=True)

    # 2. Generate or merge mcp_config.json with current machine's Python & plugin path
    mcp_cfg_path = plugin_dir / "mcp_config.json"
    existing_mcp: dict = {}
    if mcp_cfg_path.is_file():
        try:
            existing_mcp = json.loads(mcp_cfg_path.read_text(encoding="utf-8"))
        except Exception:
            existing_mcp = {}
    if not isinstance(existing_mcp, dict):
        existing_mcp = {}
    servers = existing_mcp.setdefault("mcpServers", {})
    servers["chatgpt-projects"] = {
        "command": sys.executable,
        "args": [
            "-u",
            str(plugin_dir / "scripts" / "chatgpt_mcp_server.py"),
        ],
        "cwd": str(plugin_dir),
        "env": {
            "PYTHONIOENCODING": "utf-8",
            "PYTHONUTF8": "1",
        },
    }
    mcp_cfg_path.write_text(
        json.dumps(existing_mcp, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"[OK] Installed Antigravity plugin -> {plugin_dir}")

    # 3. Stage Chrome / Edge Gemini Web sync extension
    if not skip_extension:
        ext_dir = paths["ext_dir"]
        ext_dir.mkdir(parents=True, exist_ok=True)
        for item in (REPO_ROOT / "gemini-web-extension").iterdir():
            if item.is_file():
                shutil.copy2(item, ext_dir / item.name)
        print(f"[OK] Staged Chrome/Edge Gemini sync extension -> {ext_dir}")

    # 4. Configure ChatGPT / Codex desktop client MCP + skill
    if not skip_codex:
        codex_skill_dst = paths["codex_skill"]
        codex_skill_dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(
            REPO_ROOT / "codex-skills" / "antigravity-sync" / "SKILL.md",
            codex_skill_dst,
        )

        codex_cfg_path = paths["codex_config"]
        codex_cfg_path.parent.mkdir(parents=True, exist_ok=True)
        old_toml = codex_cfg_path.read_text(encoding="utf-8") if codex_cfg_path.is_file() else ""
        cleaned = strip_managed_block(old_toml).rstrip()
        block = build_codex_managed_block(sys.executable, plugin_dir)
        new_toml = (cleaned + "\n\n" + block + "\n") if cleaned else (block + "\n")
        codex_cfg_path.write_text(new_toml, encoding="utf-8")
        print(f"[OK] Registered Codex MCP & antigravity-sync skill -> {codex_cfg_path}")

    print("\nInstallation complete!")
    print("1. Restart Google Antigravity (and enable 'ChatGPT Workspace & Roundtable' in Plugins if needed).")
    print("2. Restart ChatGPT / Codex desktop client so `antigravity_projects` MCP loads.")
    print("3. Open Roundtable in Antigravity's right auxiliary pane or visit http://127.0.0.1:18765 in your browser.")
    return 0


def uninstall_all(paths: dict[str, Path]) -> int:
    codex_cfg_path = paths["codex_config"]
    if codex_cfg_path.is_file():
        old_toml = codex_cfg_path.read_text(encoding="utf-8")
        new_toml = strip_managed_block(old_toml)
        if new_toml != old_toml:
            codex_cfg_path.write_text(new_toml, encoding="utf-8")
            print(f"[OK] Removed managed antigravity_projects block from {codex_cfg_path}")

    codex_skill_dir = paths["codex_skill"].parent
    if codex_skill_dir.is_dir():
        shutil.rmtree(codex_skill_dir)
        print(f"[OK] Removed Codex skill {codex_skill_dir}")

    plugin_dir = paths["plugin_dir"]
    if plugin_dir.is_dir():
        shutil.rmtree(plugin_dir)
        print(f"[OK] Removed Antigravity plugin {plugin_dir}")

    print("\nUninstall complete. (Saved roundtable rooms under scratch/ai-roundtable/rooms were preserved.)")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="AI Roundtable cross-platform installer")
    parser.add_argument("--check", action="store_true", help="Check prerequisites without modifying files")
    parser.add_argument("--skip-codex", action="store_true", help="Skip configuring ~/.codex/config.toml")
    parser.add_argument("--skip-extension", action="store_true", help="Skip staging Chrome/Edge Gemini extension")
    parser.add_argument("--uninstall", action="store_true", help="Remove installed plugin and managed Codex MCP block")
    args = parser.parse_args()

    paths = get_paths()
    if args.check:
        return run_check(paths)
    if args.uninstall:
        return uninstall_all(paths)
    return install_all(paths, skip_codex=args.skip_codex, skip_extension=args.skip_extension)


if __name__ == "__main__":
    raise SystemExit(main())
