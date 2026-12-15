#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Shared real-time model discussion bridge for Option A & Option B:
- `call_chatgpt_discuss`: invokes local ChatGPT / Codex CLI (`codex.exe exec` / `resume`)
  in safe read-only sandbox mode with recursion guard, preserving multi-turn `thread_id`,
  and supporting concrete model + thinking/reasoning effort selection.
- `call_antigravity_discuss`: invokes Google Antigravity (`Gemini 4 Carbon`, `Gemini 4 Argon`,
  `Gemini 3.8 Flash`, `Opus 5.5`, etc.) via the local `chatgpt-workspace/roundtable` sidecar
  HTTP bridge, preserving multi-turn `conversation_id` and supporting model + thinking level selection.
"""

import glob
import json
import os
import re
import shutil
import sqlite3
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

CODEX_DIR = os.environ.get("CODEX_HOME", os.path.join(os.path.expanduser("~"), ".codex"))
AGY_DATA_DIR = os.environ.get(
    "ANTIGRAVITY_DATA_DIR", os.path.join(os.path.expanduser("~"), ".gemini", "antigravity")
)
AGY_CONFIG_DIR = os.environ.get(
    "ANTIGRAVITY_CONFIG_DIR", os.path.join(os.path.expanduser("~"), ".gemini", "config")
)

PLUGIN_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SIDECAR_RUNTIME_FILE = os.path.join(
    PLUGIN_DIR, "sidecars", "roundtable", ".runtime.json"
)
SCRATCH_RUNTIME_FILE = os.path.join(
    AGY_DATA_DIR, "scratch", "ai-roundtable", ".runtime.json"
)


def _clean_path(p: Optional[str]) -> str:
    if not p:
        return ""
    s = str(p).strip()
    if s.startswith("\\\\?\\"):
        s = s[4:]
    if len(s) >= 3 and s[0] == "/" and s[2] == ":":
        s = s[1:]
    s = s.replace("/", "\\")
    if len(s) > 3 and s.endswith("\\"):
        s = s.rstrip("\\")
    return s


def find_codex_exe() -> str:
    candidates: List[str] = []
    local_app = os.environ.get("LOCALAPPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Local")
    candidates.extend(
        sorted(
            glob.glob(os.path.join(local_app, "OpenAI", "Codex", "bin", "*", "codex.exe")),
            key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0,
            reverse=True,
        )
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

    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return ""


def resolve_chatgpt_project_cwd(project_or_cwd: str) -> Tuple[str, str]:
    """
    Resolves a project name (e.g. 'frontend-app', 'backend-api') or directory path
    to `(cwd_path, project_label)`. Returns `("", "")` if empty/unmatched.
    """
    q = (project_or_cwd or "").strip()
    if not q:
        return "", ""

    cleaned = _clean_path(q)
    if os.path.isdir(cleaned):
        return cleaned, os.path.basename(cleaned) or cleaned

    ql = q.lower()
    # 1. Check ~/.codex/.codex-global-state.json
    gstate_path = os.path.join(CODEX_DIR, ".codex-global-state.json")
    if os.path.isfile(gstate_path):
        try:
            with open(gstate_path, "r", encoding="utf-8", errors="replace") as f:
                gs = json.load(f)
            lp = gs.get("local-projects") or {}
            if isinstance(lp, dict):
                # Exact match first, then substring match
                for exact in (True, False):
                    for _pid, info in lp.items():
                        if not isinstance(info, dict):
                            continue
                        name = str(info.get("name") or "").strip()
                        roots = [_clean_path(r) for r in (info.get("rootPaths") or []) if _clean_path(r)]
                        if not roots or ".chatgpt-projects" in roots[0].lower():
                            continue
                        if (exact and name.lower() == ql) or (not exact and ql in name.lower()):
                            if os.path.isdir(roots[0]):
                                return roots[0], name or roots[0]
        except Exception:
            pass

    # 2. Check state_5.sqlite
    state_db = os.path.join(CODEX_DIR, "state_5.sqlite")
    if os.path.isfile(state_db):
        try:
            uri = state_db.replace("\\", "/")
            conn = sqlite3.connect(f"file:{uri}?mode=ro", uri=True, timeout=5.0)
            conn.row_factory = sqlite3.Row
            cur = conn.cursor()
            cur.execute(
                """
                SELECT p.name, pr.path
                FROM projects p
                JOIN project_roots pr ON p.id = pr.project_id
                WHERE pr.position = 0
                """
            )
            rows = cur.fetchall()
            conn.close()
            for exact in (True, False):
                for r in rows:
                    name = str(r["name"] or "").strip()
                    path = _clean_path(r["path"])
                    if not path or ".chatgpt-projects" in path.lower():
                        continue
                    if (exact and name.lower() == ql) or (not exact and ql in name.lower()):
                        if os.path.isdir(path):
                            return path, name or path
        except Exception:
            pass

    # 3. Check Antigravity projects/*.json as fallback
    proj_dir = os.path.join(AGY_CONFIG_DIR, "projects")
    if os.path.isdir(proj_dir):
        for fn in os.listdir(proj_dir):
            if not fn.endswith(".json"):
                continue
            try:
                data = json.load(open(os.path.join(proj_dir, fn), "r", encoding="utf-8-sig"))
                name = str(data.get("name") or "").strip()
                res_list = (data.get("projectResources") or {}).get("resources") or []
                uris = [r.get("folderUri") for r in res_list if isinstance(r, dict) and r.get("folderUri")]
                if not uris:
                    uris = data.get("folderUris") or ([data["folderUri"]] if data.get("folderUri") else [])
                for u in uris:
                    raw = urllib.parse.unquote(str(u).replace("file:///", "")).replace("/", "\\")
                    if len(raw) >= 2 and raw[1] == ":":
                        raw = raw[0].upper() + raw[1:]
                    if (name.lower() == ql or ql in name.lower()) and os.path.isdir(raw):
                        return raw, name or raw
            except Exception:
                pass

    return "", ""


ANTIGRAVITY_MODEL_FAMILIES: Dict[str, str] = {
    "gemini-4-carbon": "Gemini 4 Carbon",
    "gemini-4-argon": "Gemini 4 Argon",
    "gemini-3.8-flash": "Gemini 3.8 Flash",
    "claude-opus-5-5": "Opus 5.5",
}

ANTIGRAVITY_THINKING_LEVELS: Dict[str, str] = {
    "low": "Low",
    "medium": "Medium",
    "high": "High",
}

LEGACY_AGY_TIERS: Dict[str, str] = {
    "pro": "Pro",
    "flash": "Flash",
    "flash_lite": "Flash-Lite",
}

DEFAULT_ANTIGRAVITY_FAMILY = "gemini-4-carbon"
DEFAULT_ANTIGRAVITY_THINKING = "high"
DEFAULT_ANTIGRAVITY_MODEL_ID = f"{DEFAULT_ANTIGRAVITY_FAMILY}-{DEFAULT_ANTIGRAVITY_THINKING}"

CHATGPT_THINKING_LEVELS: Dict[str, str] = {
    "low": "Low",
    "medium": "Medium",
    "high": "High",
    "xhigh": "XHigh",
    "max": "Max",
    "ultra": "Ultra",
}


def resolve_antigravity_model_spec(
    model: str = "",
    thinking_level: str = "",
    is_followup: bool = False,
) -> Dict[str, Any]:
    """
    Normalizes user/tool `model` + `thinking_level` inputs into a canonical Antigravity
    `agentapi` model specification. Returns `{"ok": False, "error": ...}` on invalid input.
    """
    raw_m = (model or "").strip()
    raw_t = (thinking_level or "").strip().lower()

    if is_followup:
        if raw_m or raw_t:
            return {
                "ok": False,
                "error": (
                    "Antigravity 续聊不支持切换模型或思考等级。"
                    "请省略 model 与 thinking_level 继承原会话配置，或新建会话以指定新模型与思考等级。"
                ),
            }
        return {
            "ok": True,
            "model_id": "",
            "family": "",
            "thinking_level": "",
            "display_label": "",
            "sender_label": "Antigravity",
        }

    if raw_t and raw_t not in ANTIGRAVITY_THINKING_LEVELS:
        return {
            "ok": False,
            "error": f"不支持的 Antigravity 思考等级: '{thinking_level}'。可选值: low, medium, high。",
        }

    if not raw_m and not raw_t:
        fam = DEFAULT_ANTIGRAVITY_FAMILY
        lvl = DEFAULT_ANTIGRAVITY_THINKING
        disp = f"{ANTIGRAVITY_MODEL_FAMILIES[fam]} ({ANTIGRAVITY_THINKING_LEVELS[lvl]})"
        return {
            "ok": True,
            "model_id": f"{fam}-{lvl}",
            "family": fam,
            "thinking_level": lvl,
            "display_label": disp,
            "sender_label": f"Antigravity · {disp}",
        }

    if not raw_m and raw_t:
        fam = DEFAULT_ANTIGRAVITY_FAMILY
        disp = f"{ANTIGRAVITY_MODEL_FAMILIES[fam]} ({ANTIGRAVITY_THINKING_LEVELS[raw_t]})"
        return {
            "ok": True,
            "model_id": f"{fam}-{raw_t}",
            "family": fam,
            "thinking_level": raw_t,
            "display_label": disp,
            "sender_label": f"Antigravity · {disp}",
        }

    # Check legacy tiers ('pro', 'flash', 'flash_lite') when no explicit thinking level is given
    low_m = raw_m.lower()
    if low_m in LEGACY_AGY_TIERS and not raw_t:
        disp = LEGACY_AGY_TIERS[low_m]
        return {
            "ok": True,
            "model_id": low_m,
            "family": low_m,
            "thinking_level": "",
            "display_label": disp,
            "sender_label": f"Antigravity · {disp}",
        }

    # Strip optional trailing '(High)' / '-high' etc.
    embedded_lvl = ""
    cleaned_m = low_m
    paren_match = re.match(r"^(.*?)\s*\(\s*(low|medium|high)\s*\)\s*$", cleaned_m)
    if paren_match:
        cleaned_m = paren_match.group(1).strip()
        embedded_lvl = paren_match.group(2)
    else:
        suffix_match = re.match(r"^(.*?)-(low|medium|high)$", cleaned_m)
        if suffix_match:
            cleaned_m = suffix_match.group(1).strip()
            embedded_lvl = suffix_match.group(2)

    compact = re.sub(r"[\s_]+", "-", cleaned_m)
    family_aliases = {
        "gemini-4-carbon": "gemini-4-carbon",
        "gemini4-carbon": "gemini-4-carbon",
        "gemini4carbon": "gemini-4-carbon",
        "carbon": "gemini-4-carbon",
        "gemini-4-argon": "gemini-4-argon",
        "gemini4-argon": "gemini-4-argon",
        "gemini4argon": "gemini-4-argon",
        "argon": "gemini-4-argon",
        "gemini-3.8-flash": "gemini-3.8-flash",
        "gemini3.8-flash": "gemini-3.8-flash",
        "gemini-3-8-flash": "gemini-3.8-flash",
        "gemini38flash": "gemini-3.8-flash",
        "3.8-flash": "gemini-3.8-flash",
        "flash": "gemini-3.8-flash",
        "claude-opus-5-5": "claude-opus-5-5",
        "claude-opus-5.5": "claude-opus-5-5",
        "opus-5-5": "claude-opus-5-5",
        "opus-5.5": "claude-opus-5-5",
        "opus5.5": "claude-opus-5-5",
        "opus55": "claude-opus-5-5",
        "opus": "claude-opus-5-5",
    }
    fam = family_aliases.get(compact, "")
    if not fam:
        return {
            "ok": False,
            "error": (
                f"不支持的 Antigravity 模型: '{model}'。"
                "支持模型: Gemini 4 Carbon, Gemini 4 Argon, Gemini 3.8 Flash, Opus 5.5；"
                "思考等级: low, medium, high。"
            ),
        }

    eff_lvl = raw_t or embedded_lvl or DEFAULT_ANTIGRAVITY_THINKING
    disp = f"{ANTIGRAVITY_MODEL_FAMILIES[fam]} ({ANTIGRAVITY_THINKING_LEVELS[eff_lvl]})"
    return {
        "ok": True,
        "model_id": f"{fam}-{eff_lvl}",
        "family": fam,
        "thinking_level": eff_lvl,
        "display_label": disp,
        "sender_label": f"Antigravity · {disp}",
    }


def _build_chatgpt_roundtable_prompt(
    user_prompt: str,
    is_resume: bool,
    target_cwd: str = "",
    target_project_name: str = "",
) -> str:
    ws_hint = ""
    if target_cwd:
        label = f"{target_project_name} ({target_cwd})" if target_project_name else target_cwd
        ws_hint = (
            f"\n\n[当前讨论关联的目标项目工作区：`{label}`（本会话统一归档于独立的「三方圆桌」项目下，"
            "你可直接按该路径只读查阅目标项目中的代码、文档与 AGENTS.md）]"
        )
    note = (
        f"{ws_hint}\n\n[环境说明：当前为用户、Antigravity 侧模型与你 (ChatGPT) 的三方共享对话。"
        "请只以 ChatGPT 身份完成你当前这一轮发言（切勿代写用户或对方模型的发言），"
        "严格遵循上述用户的实际指令与上下文直接回应，不套用任何预设模板，且勿反向调用 antigravity_discuss 工具。]"
    )
    return user_prompt.strip() + note


def call_chatgpt_discuss(
    prompt: str,
    thread_id: str = "",
    project: str = "",
    model: str = "",
    thinking_level: str = "",
    timeout_sec: int = 300,
) -> Dict[str, Any]:
    """
    Executes one non-interactive turn on local ChatGPT / Codex CLI and returns:
    {
      "ok": bool,
      "thread_id": str,
      "cwd": str,
      "project_name": str,
      "reply": str,
      "tools_used": List[str],
      "elapsed_sec": float,
      "error": str,
    }
    """
    t0 = time.time()
    clean_prompt = (prompt or "").strip()
    if not clean_prompt:
        return {
            "ok": False,
            "thread_id": thread_id,
            "cwd": "",
            "project_name": "",
            "reply": "",
            "tools_used": [],
            "elapsed_sec": 0.0,
            "error": "讨论内容 `prompt` 不能为空。",
        }

    codex_exe = find_codex_exe()
    if not codex_exe:
        return {
            "ok": False,
            "thread_id": thread_id,
            "cwd": "",
            "project_name": "",
            "reply": "",
            "tools_used": [],
            "elapsed_sec": round(time.time() - t0, 1),
            "error": "未找到本机 ChatGPT / Codex CLI 可执行文件 (`codex.exe`)。",
        }

    cwd_path, proj_label = resolve_chatgpt_project_cwd(project)
    if project.strip() and not cwd_path:
        return {
            "ok": False, "status": "failed", "thread_id": thread_id,
            "cwd": "", "project_name": project, "reply": "", "partial_reply": "",
            "tools_used": [], "elapsed_sec": round(time.time() - t0, 1),
            "error": f"无法解析指定项目或目录: {project}。请使用已登记项目名称或存在的目录。",
        }
    eff_thinking = (thinking_level or "").strip().lower()
    if eff_thinking and eff_thinking not in CHATGPT_THINKING_LEVELS:
        return {
            "ok": False,
            "status": "failed",
            "thread_id": thread_id,
            "cwd": cwd_path,
            "project_name": proj_label,
            "reply": "",
            "partial_reply": "",
            "tools_used": [],
            "elapsed_sec": round(time.time() - t0, 1),
            "error": (
                f"不支持的 ChatGPT 思考等级: '{thinking_level}'。"
                f"可选值: {', '.join(CHATGPT_THINKING_LEVELS.keys())}。"
            ),
        }

    tid = (thread_id or "").strip()
    is_resume = bool(tid)

    # Build command with anti-recursion override (`antigravity_projects.enabled=false`)
    cmd: List[str] = [codex_exe, "exec"]
    if is_resume:
        cmd.extend(
            [
                "resume",
                "--json",
                "--skip-git-repo-check",
                "-c",
                "mcp_servers.antigravity_projects.enabled=false",
                "-c",
                'sandbox_mode="read-only"',
            ]
        )
        if eff_thinking:
            cmd.extend(["-c", f'model_reasoning_effort="{eff_thinking}"'])
        if model:
            cmd.extend(["-m", model])
        cmd.extend([tid, "-"])
    else:
        cmd.extend(
            [
                "--json",
                "--skip-git-repo-check",
                "-s",
                "read-only",
                "-c",
                "mcp_servers.antigravity_projects.enabled=false",
            ]
        )
        if eff_thinking:
            cmd.extend(["-c", f'model_reasoning_effort="{eff_thinking}"'])
        roundtable_root = os.path.join(AGY_DATA_DIR, "scratch", "ai-roundtable")
        os.makedirs(roundtable_root, exist_ok=True)
        cmd.extend(["-C", roundtable_root])
        if (
            cwd_path
            and os.path.isdir(cwd_path)
            and os.path.normcase(os.path.normpath(cwd_path))
            != os.path.normcase(os.path.normpath(roundtable_root))
        ):
            cmd.extend(["--add-dir", cwd_path])
        if model:
            cmd.extend(["-m", model])
        cmd.append("-")

    env = os.environ.copy()
    env.setdefault("CODEX_HOME", CODEX_DIR)
    env["PYTHONIOENCODING"] = "utf-8"
    env["ROUNDTABLE_PEER_CALL"] = "1"

    roundtable_root = os.path.join(AGY_DATA_DIR, "scratch", "ai-roundtable")
    os.makedirs(roundtable_root, exist_ok=True)
    wrapped_input = _build_chatgpt_roundtable_prompt(
        clean_prompt,
        is_resume=is_resume,
        target_cwd=cwd_path,
        target_project_name=proj_label,
    )
    run_cwd = roundtable_root if os.path.isdir(roundtable_root) else None

    timed_out = False
    try:
        proc = subprocess.run(
            cmd,
            input=wrapped_input,
            cwd=run_cwd,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
        )
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        partial = exc.stdout or ""
        if isinstance(partial, bytes):
            partial = partial.decode("utf-8", errors="replace")
        proc = subprocess.CompletedProcess(cmd, -1, partial, "")
    except Exception as exc:
        return {
            "ok": False,
            "thread_id": tid,
            "cwd": cwd_path,
            "project_name": proj_label,
            "reply": "",
            "tools_used": [],
            "elapsed_sec": round(time.time() - t0, 1),
            "error": f"启动 ChatGPT CLI 失败: {exc}",
        }

    resolved_tid = tid
    agent_messages: List[str] = []
    tools_used: List[str] = []
    fatal_errors: List[str] = []
    turn_completed = False

    for raw_line in (proc.stdout or "").splitlines():
        line = raw_line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            evt = json.loads(line)
        except Exception:
            continue

        etype = evt.get("type", "")
        if etype == "thread.started" and evt.get("thread_id"):
            resolved_tid = str(evt["thread_id"])
        elif etype == "item.completed":
            item = evt.get("item") or {}
            itype = item.get("type", "")
            if itype == "agent_message":
                txt = str(item.get("text") or "").strip()
                if txt:
                    agent_messages.append(txt)
            elif itype == "command_execution":
                cmd_str = str(item.get("command") or "").strip()
                if cmd_str:
                    tools_used.append(cmd_str[:140])
            elif itype == "mcp_tool_call":
                srv = item.get("server") or ""
                tl = item.get("tool") or ""
                tools_used.append(f"{srv}/{tl}")
            elif itype == "error":
                msg = str(item.get("message") or "")
                if "ignoring" not in msg.lower() and "unrecognized configuration" not in msg.lower():
                    fatal_errors.append(msg)
        elif etype == "turn.completed":
            turn_completed = True
        elif etype == "error":
            fatal_errors.append(str(evt.get("message") or evt))
        elif etype == "turn.failed":
            err_obj = evt.get("error") or {}
            fatal_errors.append(str(err_obj.get("message") or evt))

    reply_text = "\n\n".join(agent_messages).strip()
    elapsed = round(time.time() - t0, 1)

    if timed_out or proc.returncode != 0 or fatal_errors or not turn_completed or not reply_text:
        err_msg = (
            f"呼叫 ChatGPT 模型超时（超过 {timeout_sec} 秒）。"
            if timed_out else (
                "; ".join(fatal_errors)
                or (proc.stderr or "").strip()[-600:]
                or (f"ChatGPT 执行失败（exit={proc.returncode}）" if proc.returncode else "")
                or ("ChatGPT 未收到 turn.completed 完成事件。" if not turn_completed else "")
                or "ChatGPT 未返回有效文本。"
            )
        )
        return {
            "ok": False,
            "status": "timed_out" if timed_out else "failed",
            "thread_id": resolved_tid,
            "cwd": cwd_path,
            "project_name": proj_label,
            "model_requested": model,
            "thinking_level": eff_thinking,
            "reply": "",
            "partial_reply": reply_text,
            "tools_used": tools_used,
            "elapsed_sec": elapsed,
            "error": err_msg,
        }

    return {
        "ok": True,
        "status": "succeeded",
        "thread_id": resolved_tid,
        "cwd": cwd_path,
        "project_name": proj_label,
        "model_requested": model,
        "thinking_level": eff_thinking,
        "reply": reply_text,
        "partial_reply": "",
        "tools_used": tools_used,
        "elapsed_sec": elapsed,
        "error": "",
    }


def _load_sidecar_runtime() -> Optional[Dict[str, Any]]:
    for fp in (SIDECAR_RUNTIME_FILE, SCRATCH_RUNTIME_FILE):
        if os.path.isfile(fp):
            try:
                with open(fp, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict) and data.get("url"):
                    return data
            except Exception:
                continue
    return None


def call_antigravity_discuss(
    prompt: str,
    conversation_id: str = "",
    project: str = "",
    model: str = "",
    thinking_level: str = "",
    title: str = "",
    timeout_sec: int = 900,
) -> Dict[str, Any]:
    """
    Calls Google Antigravity via the local `chatgpt-workspace/roundtable`
    sidecar HTTP bridge and waits for completion.
    """
    t0 = time.time()
    clean_prompt = (prompt or "").strip()
    if not clean_prompt:
        return {
            "ok": False,
            "status": "failed",
            "conversation_id": conversation_id,
            "project_name": project,
            "reply": "",
            "partial_reply": "",
            "tools_used": [],
            "elapsed_sec": 0.0,
            "error": "讨论内容 `prompt` 不能为空。",
        }

    if os.environ.get("ROUNDTABLE_PEER_CALL") == "1":
        return {
            "ok": False,
            "status": "failed",
            "conversation_id": conversation_id,
            "project_name": project,
            "reply": "",
            "partial_reply": "",
            "tools_used": [],
            "elapsed_sec": 0.0,
            "error": "检测到嵌套圆桌调用（ROUNDTABLE_PEER_CALL=1），已自动拦截递归循环。请直接输出你的分析观点。",
        }

    cid_clean = (conversation_id or "").strip()
    raw_m = (model or "").strip()
    raw_t = (thinking_level or "").strip()
    if raw_m or raw_t:
        spec = resolve_antigravity_model_spec(raw_m, raw_t, is_followup=bool(cid_clean))
        if not spec.get("ok"):
            return {
                "ok": False,
                "status": "failed",
                "conversation_id": cid_clean,
                "project_name": project,
                "reply": "",
                "partial_reply": "",
                "tools_used": [],
                "elapsed_sec": round(time.time() - t0, 1),
                "error": spec["error"],
            }
        normalized_model = spec["model_id"]
        normalized_thinking = spec["thinking_level"]
    else:
        normalized_model = ""
        normalized_thinking = ""

    rt = _load_sidecar_runtime()
    base_url = (rt or {}).get("url") or "http://127.0.0.1:18765"
    bridge_token = (rt or {}).get("bridgeToken") or ""

    payload = json.dumps(
        {
            "prompt": clean_prompt,
            "conversationId": cid_clean,
            "project": (project or "").strip(),
            "model": normalized_model,
            "thinkingLevel": normalized_thinking,
            "title": (title or "").strip(),
            "timeoutSec": timeout_sec,
        },
        ensure_ascii=False,
    ).encode("utf-8")

    req = urllib.request.Request(
        f"{base_url.rstrip('/')}/api/bridge/antigravity-discuss",
        data=payload,
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-Bridge-Token": bridge_token,
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=timeout_sec + 15) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            res_data = json.loads(raw)
            res_data.setdefault("elapsed_sec", round(time.time() - t0, 1))
            return res_data
    except urllib.error.HTTPError as he:
        body = ""
        try:
            body = he.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        return {
            "ok": False,
            "conversation_id": conversation_id,
            "project_name": project,
            "reply": "",
            "tools_used": [],
            "elapsed_sec": round(time.time() - t0, 1),
            "error": f"Antigravity 圆桌桥接服务返回 HTTP {he.code}: {body[:500]}",
        }
    except Exception as exc:
        return {
            "ok": False,
            "conversation_id": conversation_id,
            "project_name": project,
            "reply": "",
            "tools_used": [],
            "elapsed_sec": round(time.time() - t0, 1),
            "error": (
                f"无法连接本机 Antigravity 圆桌桥接服务 ({base_url}): {exc}\n"
                "请确认 Google Antigravity 桌面客户端处于打开状态（并且 `chatgpt-workspace` 插件已启用）。"
            ),
        }
