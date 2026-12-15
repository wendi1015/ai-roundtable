#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Read-only Model Context Protocol (MCP) stdio server for bridging local
Windows ChatGPT / Codex desktop client projects, conversations, and memories
(`~/.codex`) into Google Antigravity.

Strictly read-only: never writes to or modifies any file inside `~/.codex`.
"""

import datetime
import json
import os
import sqlite3
import sys
import traceback
from typing import Any, Dict, List, Optional, Set, Tuple

CODEX_DIR = os.environ.get("CODEX_HOME", os.path.join(os.path.expanduser("~"), ".codex"))
SUPPORTED_PROTOCOLS = {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}


def _clean_path(p: Optional[str]) -> str:
    if not p:
        return ""
    s = str(p).strip()
    if s.startswith("\\\\?\\"):
        s = s[4:]
    if len(s) >= 3 and s[0] == "/" and s[2] == ":":
        s = s[1:]
    if s.lower().startswith("/mnt/") and len(s) > 6 and s[6] == "/":
        drive = s[5].upper()
        s = f"{drive}:{s[6:]}"
    s = s.replace("/", "\\")
    if len(s) > 3 and s.endswith("\\"):
        s = s.rstrip("\\")
    return s


def _norm_key(p: Optional[str]) -> str:
    cleaned = _clean_path(p)
    if not cleaned:
        return ""
    return os.path.normcase(os.path.normpath(cleaned))


def _fmt_ts(ts_val: Any) -> str:
    if ts_val is None or ts_val == "":
        return "未知时间"
    try:
        v = float(ts_val)
        if v > 1e12:
            v = v / 1000.0
        dt = datetime.datetime.fromtimestamp(v, tz=datetime.timezone(datetime.timedelta(hours=8)))
        return dt.strftime("%Y-%m-%d %H:%M")
    except Exception:
        return str(ts_val)


def _connect_ro(db_path: str) -> Optional[sqlite3.Connection]:
    if not os.path.exists(db_path):
        return None
    uri_path = db_path.replace("\\", "/")
    try:
        conn = sqlite3.connect(f"file:{uri_path}?mode=ro", uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
        return conn
    except sqlite3.Error:
        try:
            conn = sqlite3.connect(f"file:{uri_path}?immutable=1", uri=True, timeout=5.0)
            conn.row_factory = sqlite3.Row
            return conn
        except sqlite3.Error:
            return None


def _is_cloud_mirror(proj_id: str, roots: List[str]) -> bool:
    if proj_id.startswith("g-p-"):
        return True
    for r in roots:
        if ".chatgpt-projects" in r.lower():
            return True
    return False


def _load_workspace_index() -> Tuple[List[Dict[str, Any]], Dict[str, str], List[sqlite3.Row]]:
    """
    Returns:
      - projects: deduplicated list of local project dicts
      - thread_proj_map: thread_id -> canonical project key
      - all_threads: rows from state_5.sqlite `threads`
    """
    gstate_path = os.path.join(CODEX_DIR, ".codex-global-state.json")
    gstate: Dict[str, Any] = {}
    if os.path.exists(gstate_path):
        try:
            with open(gstate_path, "r", encoding="utf-8", errors="replace") as f:
                gstate = json.load(f)
        except Exception:
            gstate = {}

    merged: Dict[Tuple[str, str], Dict[str, Any]] = {}
    id_to_canon: Dict[str, str] = {}

    def register_proj(pid: str, name: str, roots: List[str], updated_ms: int = 0) -> None:
        clean_roots = [_clean_path(r) for r in roots if _clean_path(r)]
        if _is_cloud_mirror(pid, clean_roots):
            return
        primary_norm = _norm_key(clean_roots[0]) if clean_roots else ""
        dedup_key = (name.strip().lower(), primary_norm)
        if dedup_key not in merged:
            canon_id = pid
            merged[dedup_key] = {
                "id": canon_id,
                "name": name.strip() or pid,
                "roots": clean_roots,
                "norm_roots": [_norm_key(r) for r in clean_roots],
                "alias_ids": {pid},
                "updated_ms": updated_ms or 0,
            }
        else:
            entry = merged[dedup_key]
            entry["alias_ids"].add(pid)
            for r in clean_roots:
                nr = _norm_key(r)
                if nr not in entry["norm_roots"]:
                    entry["roots"].append(r)
                    entry["norm_roots"].append(nr)
            if (updated_ms or 0) > entry["updated_ms"]:
                entry["updated_ms"] = updated_ms
        id_to_canon[pid] = merged[dedup_key]["id"]

    # 1. Load from .codex-global-state.json local-projects
    lp = gstate.get("local-projects", {})
    if isinstance(lp, dict):
        for pid, pinfo in lp.items():
            if isinstance(pinfo, dict):
                register_proj(
                    str(pinfo.get("id") or pid),
                    str(pinfo.get("name") or pid),
                    list(pinfo.get("rootPaths") or []),
                    int(pinfo.get("updatedAt") or 0),
                )

    # 2. Load from state_5.sqlite projects + project_roots + threads
    state_db = os.path.join(CODEX_DIR, "state_5.sqlite")
    conn = _connect_ro(state_db)
    all_threads: List[sqlite3.Row] = []
    if conn is not None:
        try:
            cur = conn.cursor()
            roots_by_pid: Dict[str, List[str]] = {}
            try:
                cur.execute("SELECT project_id, path FROM project_roots ORDER BY position ASC")
                for r in cur.fetchall():
                    roots_by_pid.setdefault(r["project_id"], []).append(r["path"])
                cur.execute("SELECT id, name, updated_at_ms FROM projects")
                for r in cur.fetchall():
                    register_proj(
                        r["id"],
                        r["name"],
                        roots_by_pid.get(r["id"], []),
                        int(r["updated_at_ms"] or 0),
                    )
            except sqlite3.Error:
                pass

            cur.execute(
                """
                SELECT id, rollout_path, created_at, updated_at, source, cwd, title,
                       archived, first_user_message, model, thread_source, preview,
                       name, is_pinned, project_id
                FROM threads
                ORDER BY updated_at DESC
                """
            )
            all_threads = cur.fetchall()
        finally:
            conn.close()

    # Map legacy <-> app-server project IDs if present
    legacy_map = gstate.get("app-server-project-id-by-legacy-project-id-by-host", {})
    if isinstance(legacy_map, dict):
        for _host, mapping in legacy_map.items():
            if isinstance(mapping, dict):
                for leg_id, app_id in mapping.items():
                    if leg_id in id_to_canon and app_id not in id_to_canon:
                        id_to_canon[app_id] = id_to_canon[leg_id]
                    elif app_id in id_to_canon and leg_id not in id_to_canon:
                        id_to_canon[leg_id] = id_to_canon[app_id]

    projects = list(merged.values())

    # Prepare primary roots sorted longest-first for accurate nested path matching
    primary_matchers: List[Tuple[str, str]] = []
    secondary_matchers: List[Tuple[str, str]] = []
    for p in projects:
        nr_list = p["norm_roots"]
        if nr_list:
            primary_matchers.append((nr_list[0], p["id"]))
            for extra in nr_list[1:]:
                secondary_matchers.append((extra, p["id"]))
    primary_matchers.sort(key=lambda x: len(x[0]), reverse=True)
    secondary_matchers.sort(key=lambda x: len(x[0]), reverse=True)

    tpa = gstate.get("thread-project-assignments", {})
    if not isinstance(tpa, dict):
        tpa = {}

    thread_proj_map: Dict[str, str] = {}
    for t in all_threads:
        tid = t["id"]
        assigned_canon: Optional[str] = None

        # (a) Explicit assignment in .codex-global-state.json
        assign_obj = tpa.get(tid)
        if isinstance(assign_obj, dict):
            raw_pid = str(assign_obj.get("projectId") or "")
            if raw_pid in id_to_canon:
                assigned_canon = id_to_canon[raw_pid]
        elif isinstance(assign_obj, str) and assign_obj in id_to_canon:
            assigned_canon = id_to_canon[assign_obj]

        # (b) Explicit project_id column in state_5.sqlite
        if not assigned_canon and t["project_id"] and t["project_id"] in id_to_canon:
            assigned_canon = id_to_canon[t["project_id"]]

        # (c) Match by thread cwd against primary root, then secondary root
        if not assigned_canon:
            tcwd = _norm_key(t["cwd"])
            if tcwd:
                for root_norm, cid in primary_matchers:
                    if tcwd == root_norm or tcwd.startswith(root_norm + "\\"):
                        assigned_canon = cid
                        break
            if not assigned_canon and tcwd:
                for root_norm, cid in secondary_matchers:
                    if tcwd == root_norm or tcwd.startswith(root_norm + "\\"):
                        assigned_canon = cid
                        break

        if assigned_canon:
            thread_proj_map[tid] = assigned_canon

    return projects, thread_proj_map, all_threads


def _load_memories_by_thread() -> Dict[str, Dict[str, Any]]:
    mem_map: Dict[str, Dict[str, Any]] = {}
    for db_name in ("memories_1.sqlite", "memories_v2_1.sqlite"):
        conn = _connect_ro(os.path.join(CODEX_DIR, db_name))
        if conn is None:
            continue
        try:
            cur = conn.cursor()
            cur.execute(
                """
                SELECT thread_id, rollout_slug, rollout_summary, raw_memory, generated_at
                FROM stage1_outputs
                """
            )
            for r in cur.fetchall():
                tid = r["thread_id"]
                gen = r["generated_at"] or 0
                prev = mem_map.get(tid)
                if prev is None or gen >= prev.get("generated_at", 0):
                    mem_map[tid] = {
                        "thread_id": tid,
                        "slug": r["rollout_slug"] or "",
                        "summary": (r["rollout_summary"] or "").strip(),
                        "raw_memory": (r["raw_memory"] or "").strip(),
                        "generated_at": gen,
                        "source_db": db_name,
                    }
        except sqlite3.Error:
            pass
        finally:
            conn.close()
    return mem_map


def _thread_display_title(t: sqlite3.Row) -> str:
    name = (t["name"] or "").strip()
    if name:
        return name
    for field in ("title", "first_user_message", "preview"):
        val = (t[field] or "").strip()
        if val:
            first_line = val.splitlines()[0].strip()
            return first_line[:80] + ("..." if len(first_line) > 80 else "")
    return f"未命名对话 ({t['id'][:8]})"


def _is_subagent_thread(t: sqlite3.Row) -> bool:
    tsrc = (t["thread_source"] or "").strip().lower()
    if tsrc == "subagent":
        return True
    src = (t["source"] or "").strip()
    return src.startswith('{"subagent"')


def _extract_item_content(item_type: str, item_json_str: str) -> Optional[Tuple[str, str]]:
    """Returns (role_label, rendered_text) or None if empty/irrelevant."""
    try:
        obj = json.loads(item_json_str)
    except Exception:
        return None

    if item_type == "userMessage":
        parts: List[str] = []
        content = obj.get("content")
        if isinstance(content, list):
            for c in content:
                if isinstance(c, dict):
                    ctype = c.get("type", "")
                    if ctype in ("text", "input_text") and c.get("text"):
                        parts.append(str(c["text"]))
                    elif "image" in ctype.lower():
                        parts.append(f"[图片附件: {c.get('path') or c.get('url') or ctype}]")
        elif isinstance(obj.get("text"), str):
            parts.append(obj["text"])
        txt = "\n".join(parts).strip()
        return ("User", txt) if txt else None

    if item_type == "agentMessage":
        txt = str(obj.get("text") or "").strip()
        if not txt and isinstance(obj.get("content"), list):
            txt = "\n".join(
                str(c.get("text", "")) for c in obj["content"] if isinstance(c, dict) and c.get("text")
            ).strip()
        return ("ChatGPT/Codex", txt) if txt else None

    if item_type == "plan":
        txt = str(obj.get("text") or "").strip()
        return ("Plan (方案书)", txt) if txt else None

    if item_type == "commandExecution":
        cmd = obj.get("command") or obj.get("cmd") or ""
        if isinstance(cmd, list):
            cmd = " ".join(str(x) for x in cmd)
        status = obj.get("status") or obj.get("exitCode") or ""
        return ("Command", f"`{cmd}` (status={status})") if cmd else None

    if item_type == "fileChange":
        changes = obj.get("changes") or obj.get("files") or []
        summary = json.dumps(changes, ensure_ascii=False)[:400]
        return ("FileChange", summary)

    return None


def _read_rollout_fallback(rollout_path: Optional[str]) -> List[Tuple[str, str]]:
    clean_p = _clean_path(rollout_path)
    if not clean_p or not os.path.exists(clean_p):
        return []
    messages: List[Tuple[str, str]] = []
    try:
        with open(clean_p, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    evt = json.loads(line)
                except Exception:
                    continue
                if evt.get("type") == "response_item":
                    payload = evt.get("payload") or {}
                    if payload.get("type") == "message":
                        role = payload.get("role", "")
                        if role in ("user", "assistant"):
                            texts = []
                            for c in payload.get("content") or []:
                                if isinstance(c, dict) and c.get("text"):
                                    texts.append(str(c["text"]))
                            joined = "\n".join(texts).strip()
                            if joined:
                                label = "User" if role == "user" else "ChatGPT/Codex"
                                messages.append((label, joined))
    except Exception:
        pass
    return messages


# ---------------------------------------------------------------------------
# Tool Implementations
# ---------------------------------------------------------------------------

def tool_list_projects(_args: Dict[str, Any]) -> str:
    projects, thread_proj_map, all_threads = _load_workspace_index()
    proj_by_id = {p["id"]: p for p in projects}

    stats: Dict[str, Dict[str, Any]] = {
        p["id"]: {"main": 0, "sub": 0, "latest_ts": 0, "latest_title": ""} for p in projects
    }
    unassigned_main = 0

    for t in all_threads:
        is_sub = _is_subagent_thread(t)
        pid = thread_proj_map.get(t["id"])
        upd = int(t["updated_at"] or 0)
        if pid and pid in stats:
            if is_sub:
                stats[pid]["sub"] += 1
            else:
                stats[pid]["main"] += 1
                if upd >= stats[pid]["latest_ts"]:
                    stats[pid]["latest_ts"] = upd
                    stats[pid]["latest_title"] = _thread_display_title(t)
        else:
            if not is_sub:
                unassigned_main += 1

    ordered = sorted(
        projects,
        key=lambda p: (stats[p["id"]]["latest_ts"], p["updated_ms"]),
        reverse=True,
    )

    lines = [
        f"# 本机 ChatGPT / Codex 本地项目列表（共 {len(ordered)} 个项目）",
        "",
        "| 项目名称 | 本地工作区目录 | 主对话数 | 最近活跃时间 | 最新对话标题 |",
        "| --- | --- | ---: | --- | --- |",
    ]
    for p in ordered:
        st = stats[p["id"]]
        roots_str = ", ".join(f"`{r}`" for r in p["roots"]) if p["roots"] else "-"
        latest_str = _fmt_ts(st["latest_ts"]) if st["latest_ts"] else "-"
        title_str = st["latest_title"].replace("|", "\\|") if st["latest_title"] else "-"
        lines.append(
            f"| **{p['name']}** | {roots_str} | {st['main']} | {latest_str} | {title_str} |"
        )

    lines.append("")
    lines.append(f"- 未归属特定项目的独立本地对话数：{unassigned_main} 条")
    lines.append("- 提示：调用 `chatgpt_list_conversations` 传入项目名称（如 `frontend-app`、`backend-api`、`docs-site`）可查看该项目下的全部对话列表。")
    return "\n".join(lines)


def _match_projects_filter(
    query_proj: str, projects: List[Dict[str, Any]]
) -> Set[str]:
    q = query_proj.strip().lower()
    q_norm = _norm_key(query_proj)
    matched: Set[str] = set()
    # Exact match first
    for p in projects:
        if p["name"].lower() == q or p["id"].lower() == q or q in {a.lower() for a in p["alias_ids"]}:
            matched.add(p["id"])
        elif q_norm and q_norm in p["norm_roots"]:
            matched.add(p["id"])
    if matched:
        return matched
    # Substring match fallback
    for p in projects:
        if q in p["name"].lower() or any(q in r.lower() for r in p["roots"]):
            matched.add(p["id"])
    return matched


def tool_list_conversations(args: Dict[str, Any]) -> str:
    project_filter = (args.get("project") or "").strip()
    limit = max(1, min(int(args.get("limit") or 25), 100))
    include_archived = bool(args.get("include_archived", True))
    include_subagents = bool(args.get("include_subagents", False))

    projects, thread_proj_map, all_threads = _load_workspace_index()
    proj_by_id = {p["id"]: p for p in projects}
    mem_map = _load_memories_by_thread()

    matched_pids: Optional[Set[str]] = None
    if project_filter:
        matched_pids = _match_projects_filter(project_filter, projects)

    filtered: List[sqlite3.Row] = []
    for t in all_threads:
        if not include_archived and t["archived"]:
            continue
        if not include_subagents and _is_subagent_thread(t):
            continue
        if project_filter:
            pid = thread_proj_map.get(t["id"])
            if matched_pids:
                if pid not in matched_pids:
                    continue
            else:
                tcwd = _clean_path(t["cwd"]).lower()
                if project_filter.lower() not in tcwd:
                    continue
        filtered.append(t)

    total = len(filtered)
    shown = filtered[:limit]

    header_scope = f"项目筛选 `{project_filter}`" if project_filter else "全部本地项目"
    lines = [
        f"# 对话列表（{header_scope}，显示前 {len(shown)} / 共 {total} 条）",
        "",
    ]
    if not shown:
        lines.append("未找到匹配的对话。请先用 `chatgpt_list_projects` 查看可用项目名称。")
        return "\n".join(lines)

    for idx, t in enumerate(shown, 1):
        tid = t["id"]
        pid = thread_proj_map.get(tid)
        pname = proj_by_id[pid]["name"] if pid and pid in proj_by_id else "独立会话"
        cwd_clean = _clean_path(t["cwd"])
        upd_str = _fmt_ts(t["updated_at"])
        title = _thread_display_title(t)
        mem_tag = " `[含提炼记忆]`" if tid in mem_map else ""
        arch_tag = " `[已归档]`" if t["archived"] else ""
        first_msg = (t["first_user_message"] or t["preview"] or "").strip().replace("\n", " ")
        if len(first_msg) > 140:
            first_msg = first_msg[:140] + "..."

        lines.append(f"### {idx}. {title}{mem_tag}{arch_tag}")
        lines.append(f"- **thread_id**: `{tid}`")
        lines.append(f"- **所属项目**: {pname} (`{cwd_clean}`) | **更新时间**: {upd_str}")
        if first_msg:
            lines.append(f"- **首条消息摘要**: {first_msg}")
        lines.append("")

    return "\n".join(lines)


def tool_get_conversation(args: Dict[str, Any]) -> str:
    query_id = str(args.get("thread_id") or "").strip()
    if not query_id:
        return "错误：请提供 `thread_id` 参数。"

    max_messages = max(1, min(int(args.get("max_messages") or 30), 200))
    start_index_raw = args.get("start_index")
    start_index = int(start_index_raw) if start_index_raw is not None else None
    include_plans = bool(args.get("include_plans", True))
    include_commands = bool(args.get("include_commands", False))

    projects, thread_proj_map, all_threads = _load_workspace_index()
    proj_by_id = {p["id"]: p for p in projects}
    mem_map = _load_memories_by_thread()

    target_row: Optional[sqlite3.Row] = None
    for t in all_threads:
        if t["id"] == query_id:
            target_row = t
            break
    if target_row is None:
        for t in all_threads:
            if t["id"].startswith(query_id) or _thread_display_title(t) == query_id:
                target_row = t
                break

    if target_row is None:
        return f"未找到 `thread_id` 为 `{query_id}` 的本地对话。"

    tid = target_row["id"]
    pid = thread_proj_map.get(tid)
    pname = proj_by_id[pid]["name"] if pid and pid in proj_by_id else "独立会话"

    allowed_types = ["userMessage", "agentMessage"]
    if include_plans:
        allowed_types.append("plan")
    if include_commands:
        allowed_types.extend(["commandExecution", "fileChange"])

    parsed_items: List[Tuple[str, str]] = []
    hist_db = os.path.join(CODEX_DIR, "thread_history_1.sqlite")
    conn = _connect_ro(hist_db)
    if conn is not None:
        try:
            cur = conn.cursor()
            placeholders = ",".join("?" for _ in allowed_types)
            cur.execute(
                f"""
                SELECT item_type, item_json
                FROM thread_items
                WHERE thread_id = ? AND item_type IN ({placeholders})
                ORDER BY rollout_ordinal ASC
                """,
                [tid] + allowed_types,
            )
            for r in cur.fetchall():
                extracted = _extract_item_content(r["item_type"], r["item_json"])
                if extracted:
                    parsed_items.append(extracted)
        finally:
            conn.close()

    if not parsed_items:
        parsed_items = _read_rollout_fallback(target_row["rollout_path"])

    total_msgs = len(parsed_items)
    if start_index is None:
        slice_start = max(0, total_msgs - max_messages)
        slice_end = total_msgs
    else:
        slice_start = max(0, min(start_index, total_msgs))
        slice_end = min(total_msgs, slice_start + max_messages)

    window = parsed_items[slice_start:slice_end]

    lines = [
        f"# 对话详情：{_thread_display_title(target_row)}",
        f"- **thread_id**: `{tid}`",
        f"- **所属项目**: {pname} | **工作目录**: `{_clean_path(target_row['cwd'])}`",
        f"- **创建时间**: {_fmt_ts(target_row['created_at'])} | **更新时间**: {_fmt_ts(target_row['updated_at'])} | **模型**: `{target_row['model'] or 'default'}`",
        "",
    ]

    mem_info = mem_map.get(tid)
    if mem_info and mem_info.get("summary"):
        lines.append("## 客户端提炼记忆摘要 (Rollout Summary)")
        lines.append(mem_info["summary"])
        lines.append("")

    lines.append(f"## 消息记录（展示第 {slice_start + 1}–{slice_end} 条 / 共 {total_msgs} 条）")
    if slice_start > 0:
        lines.append(
            f"> 注：前 {slice_start} 条较早消息已折叠，如需查看更早消息请调用 `chatgpt_get_conversation(thread_id=\"{tid}\", start_index=0, max_messages={max_messages})`。"
        )
    lines.append("")

    for idx, (role, text) in enumerate(window, slice_start + 1):
        if len(text) > 12000:
            text = text[:12000] + "\n\n...[单条消息过长已截断]..."
        lines.append(f"### [{idx}] {role}")
        lines.append(text)
        lines.append("")

    return "\n".join(lines)


def tool_search_history(args: Dict[str, Any]) -> str:
    query = str(args.get("query") or "").strip()
    if not query:
        return "错误：请提供 `query` 搜索关键词。"
    project_filter = (args.get("project") or "").strip()
    limit = max(1, min(int(args.get("limit") or 15), 50))

    terms = [w.lower() for w in query.split() if w.strip()]
    if not terms:
        return "错误：搜索关键词为空。"

    projects, thread_proj_map, all_threads = _load_workspace_index()
    proj_by_id = {p["id"]: p for p in projects}
    mem_map = _load_memories_by_thread()

    matched_pids: Optional[Set[str]] = None
    if project_filter:
        matched_pids = _match_projects_filter(project_filter, projects)

    eligible_threads: Dict[str, sqlite3.Row] = {}
    for t in all_threads:
        if _is_subagent_thread(t):
            continue
        if project_filter:
            pid = thread_proj_map.get(t["id"])
            if matched_pids:
                if pid not in matched_pids:
                    continue
            else:
                if project_filter.lower() not in _clean_path(t["cwd"]).lower():
                    continue
        eligible_threads[t["id"]] = t

    hits: Dict[str, Dict[str, Any]] = {}

    def record_hit(tid: str, boost: int, snippet: str) -> None:
        if tid not in eligible_threads:
            return
        entry = hits.setdefault(tid, {"score": 0, "snippets": []})
        entry["score"] += boost
        if snippet and len(entry["snippets"]) < 3:
            clean_s = snippet.replace("\n", " ").strip()
            if clean_s not in entry["snippets"]:
                entry["snippets"].append(clean_s)

    # 1. Search thread titles & first messages & memories
    for tid, t in eligible_threads.items():
        title = _thread_display_title(t)
        meta_blob = f"{title}\n{t['first_user_message'] or ''}\n{t['title'] or ''}".lower()
        matched_cnt = sum(1 for term in terms if term in meta_blob)
        if matched_cnt > 0:
            record_hit(tid, matched_cnt * 5, f"[标题/首问] {title}")

        mem = mem_map.get(tid)
        if mem:
            mem_blob = f"{mem.get('summary', '')}\n{mem.get('raw_memory', '')}"
            mem_lower = mem_blob.lower()
            m_cnt = sum(1 for term in terms if term in mem_lower)
            if m_cnt > 0:
                pos = mem_lower.find(terms[0])
                start = max(0, pos - 40) if pos >= 0 else 0
                snip = mem_blob[start : start + 180]
                record_hit(tid, m_cnt * 4, f"[记忆摘要] ...{snip}...")

    # 2. Search message items in thread_history_1.sqlite via LIKE on primary term
    hist_db = os.path.join(CODEX_DIR, "thread_history_1.sqlite")
    conn = _connect_ro(hist_db)
    if conn is not None:
        try:
            cur = conn.cursor()
            sql = """
                SELECT thread_id, item_type, item_json
                FROM thread_items
                WHERE item_type IN ('userMessage', 'agentMessage', 'plan')
                  AND item_json LIKE ?
                ORDER BY created_at_ms DESC
                LIMIT 600
            """
            cur.execute(sql, (f"%{terms[0]}%",))
            for r in cur.fetchall():
                tid = r["thread_id"]
                if tid not in eligible_threads:
                    continue
                extracted = _extract_item_content(r["item_type"], r["item_json"])
                if not extracted:
                    continue
                role, txt = extracted
                txt_lower = txt.lower()
                m_cnt = sum(1 for term in terms if term in txt_lower)
                if m_cnt > 0:
                    pos = txt_lower.find(terms[0])
                    start = max(0, pos - 50) if pos >= 0 else 0
                    snip = txt[start : start + 180]
                    record_hit(tid, m_cnt * 2, f"[{role}] ...{snip}...")
        finally:
            conn.close()

    ranked = sorted(
        hits.items(),
        key=lambda kv: (kv[1]["score"], int(eligible_threads[kv[0]]["updated_at"] or 0)),
        reverse=True,
    )[:limit]

    lines = [
        f"# 搜索结果：`{query}`（匹配 {len(hits)} 条对话，显示前 {len(ranked)} 条）",
        "",
    ]
    if not ranked:
        lines.append("未找到包含该关键词的本地对话或记忆。")
        return "\n".join(lines)

    for idx, (tid, info) in enumerate(ranked, 1):
        t = eligible_threads[tid]
        pid = thread_proj_map.get(tid)
        pname = proj_by_id[pid]["name"] if pid and pid in proj_by_id else "独立会话"
        lines.append(f"### {idx}. {_thread_display_title(t)}")
        lines.append(
            f"- **thread_id**: `{tid}` | **项目**: {pname} (`{_clean_path(t['cwd'])}`) | **时间**: {_fmt_ts(t['updated_at'])}"
        )
        for s in info["snippets"]:
            lines.append(f"  - {s}")
        lines.append("")

    return "\n".join(lines)


def tool_get_memories(args: Dict[str, Any]) -> str:
    query = str(args.get("query") or "").strip()
    limit = max(1, min(int(args.get("limit") or 15), 50))
    mem_map = _load_memories_by_thread()
    projects, thread_proj_map, all_threads = _load_workspace_index()
    thread_lookup = {t["id"]: t for t in all_threads}
    proj_by_id = {p["id"]: p for p in projects}

    lines: List[str] = []

    if not query:
        lines.append("# ChatGPT / Codex 全局记忆摘要与近期项目沉淀")
        lines.append("")
        for rel in (r"memories_v2\memory_summary.md", r"memories\memory_summary.md"):
            fp = os.path.join(CODEX_DIR, rel)
            if os.path.exists(fp):
                txt = open(fp, "r", encoding="utf-8", errors="replace").read().strip()
                if txt:
                    lines.append(f"## 全局记忆 (`{rel}`)")
                    lines.append(txt[:8000])
                    lines.append("")
                    break

        recent_mems = sorted(
            mem_map.values(), key=lambda m: m.get("generated_at", 0), reverse=True
        )[:limit]
        lines.append(f"## 最近 {len(recent_mems)} 条对话提炼记忆")
        lines.append("")
        for m in recent_mems:
            tid = m["thread_id"]
            t = thread_lookup.get(tid)
            title = _thread_display_title(t) if t else m["slug"]
            pid = thread_proj_map.get(tid)
            pname = proj_by_id[pid]["name"] if pid and pid in proj_by_id else "独立会话"
            lines.append(f"### {title} (`{tid}` | 项目: {pname})")
            lines.append(m["summary"][:1200])
            lines.append("")
        return "\n".join(lines)

    # Filtered search across MEMORY.md task groups + rollout summaries
    terms = [w.lower() for w in query.split() if w.strip()]
    lines.append(f"# 记忆检索：`{query}`")
    lines.append("")

    mem_md_path = os.path.join(CODEX_DIR, "memories", "MEMORY.md")
    matched_groups: List[str] = []
    if os.path.exists(mem_md_path):
        raw_md = open(mem_md_path, "r", encoding="utf-8", errors="replace").read()
        blocks = raw_md.split("\n# Task Group:")
        for i, b in enumerate(blocks):
            block_txt = b if i == 0 else "# Task Group:" + b
            b_lower = block_txt.lower()
            if all(term in b_lower for term in terms):
                matched_groups.append(block_txt.strip()[:2500])
                if len(matched_groups) >= 5:
                    break

    if matched_groups:
        lines.append(f"## 匹配的任务组记忆 (`MEMORY.md`，前 {len(matched_groups)} 组)")
        lines.append("")
        for g in matched_groups:
            lines.append(g)
            lines.append("\n---\n")

    matched_rollouts = []
    for m in sorted(mem_map.values(), key=lambda x: x.get("generated_at", 0), reverse=True):
        blob = f"{m['slug']}\n{m['summary']}\n{m['raw_memory']}".lower()
        if all(term in blob for term in terms):
            matched_rollouts.append(m)
            if len(matched_rollouts) >= limit:
                break

    lines.append(f"## 匹配的对话提炼记忆（共 {len(matched_rollouts)} 条）")
    lines.append("")
    for m in matched_rollouts:
        tid = m["thread_id"]
        t = thread_lookup.get(tid)
        title = _thread_display_title(t) if t else m["slug"]
        lines.append(f"### {title} (`{tid}`)")
        lines.append(m["summary"][:2000])
        lines.append("")

    if not matched_groups and not matched_rollouts:
        lines.append("未找到匹配的记忆条目。")

    return "\n".join(lines)




# --- BEGIN ROUNDTABLE DISCUSS ---
def tool_chatgpt_discuss(args: Dict[str, Any]) -> Dict[str, Any]:
    script_dir = os.path.dirname(os.path.abspath(__file__))
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    from roundtable_bridge import call_chatgpt_discuss

    prompt = str(args.get("prompt") or "").strip()
    thread_id = str(args.get("thread_id") or "").strip()
    project = str(args.get("project") or "").strip()
    model = str(args.get("model") or "").strip()
    thinking_level = str(args.get("thinking_level") or "").strip()

    res = call_chatgpt_discuss(
        prompt=prompt,
        thread_id=thread_id,
        project=project,
        model=model,
        thinking_level=thinking_level,
        timeout_sec=300,
    )

    res.setdefault("status", "succeeded" if res.get("ok") else "failed")
    if not res.get("ok"):
        text = (
            f"# ⚠️ 呼叫 ChatGPT 模型未成功\n\n"
            f"- **错误信息**: {res.get('error')}\n"
            f"- **状态**: `{res['status']}`\n"
            f"- **thread_id**: `{res.get('thread_id') or '未建立'}`\n"
        )
        if res.get("partial_reply"):
            text += "\n## 未完成的输出（不能作为本轮完整答复）\n\n" + res["partial_reply"]
        return {"content": [{"type": "text", "text": text}], "isError": True, "structuredContent": res}

    cfg_parts = []
    if res.get("model_requested") or model:
        cfg_parts.append(res.get("model_requested") or model)
    if res.get("thinking_level") or thinking_level:
        cfg_parts.append(f"思考={res.get('thinking_level') or thinking_level}")
    cfg_summary = " / ".join(cfg_parts) if cfg_parts else "跟随 ~/.codex/config.toml 默认配置"

    lines = [
        "# 🧠 ChatGPT 圆桌讨论实时回复",
        "",
        f"- **thread_id**（多轮继续追问请原样传入此 ID）: `{res['thread_id']}`",
        f"- **关联工作区**: `{res.get('cwd') or '默认环境'}` | **模型配置**: `{cfg_summary}` | **耗时**: {res.get('elapsed_sec')}s",
    ]
    if res.get("tools_used"):
        lines.append(f"- **本轮只读查阅动作**: {', '.join('`' + t + '`' for t in res['tools_used'][:6])}")
    lines.extend(
        [
            "",
            "> **展示约定**：向用户回复时，请先使用 `### 🧠 ChatGPT 的回复` 原样呈现下方 **ChatGPT 的回复全文**（勿删减内容），随后再按用户的实际任务要求继续你的发言（不要套用固定的赞同/反对八股模板）。",
            "",
            "## ChatGPT 原始回复全文",
            "",
            res["reply"],
        ]
    )
    return {"content": [{"type": "text", "text": "\n".join(lines)}], "isError": False, "structuredContent": res}
# --- END ROUNDTABLE DISCUSS ---

TOOLS_SCHEMA = [
    {
        "name": "chatgpt_list_projects",
        "description": "列出本机 Windows 版 ChatGPT / Codex 客户端中的所有本地工作区项目、本地文件夹路径、对话数量与最近活跃状态。",
        "inputSchema": {
            "type": "object",
            "properties": {},
        },
    },
    {
        "name": "chatgpt_list_conversations",
        "description": "按项目名称（如'frontend-app'、'backend-api'、'docs-site'）或工作区路径列出 ChatGPT 客户端中的历史对话列表；不传 project 则列出跨所有项目的最新对话。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project": {
                    "type": "string",
                    "description": "项目名称、项目 ID 或本地目录路径（可选，留空则返回所有项目的最近对话）",
                },
                "limit": {
                    "type": "integer",
                    "description": "返回的最大对话条数（默认 25，最大 100）",
                },
                "include_archived": {
                    "type": "boolean",
                    "description": "是否包含已归档对话（默认 true）",
                },
                "include_subagents": {
                    "type": "boolean",
                    "description": "是否包含子代理内部线程（默认 false）",
                },
            },
        },
    },
    {
        "name": "chatgpt_get_conversation",
        "description": "根据 thread_id 读取本机 ChatGPT 客户端中某条对话的完整上下文内容（包含用户提问、助手回复、方案书 Plan 以及客户端提炼的记忆摘要），用于在 Antigravity 中无缝接续工作。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "thread_id": {
                    "type": "string",
                    "description": "目标对话的 thread_id（可从 chatgpt_list_conversations 或 chatgpt_search_history 获取）",
                },
                "max_messages": {
                    "type": "integer",
                    "description": "单次返回的最大消息条数（默认返回最新的 30 条，最大 200）",
                },
                "start_index": {
                    "type": "integer",
                    "description": "可选的分页起始索引（0-based），用于翻阅超长对话的早期记录",
                },
                "include_plans": {
                    "type": "boolean",
                    "description": "是否包含对话中的结构化方案书 Plan（默认 true）",
                },
                "include_commands": {
                    "type": "boolean",
                    "description": "是否包含命令执行和文件变更摘要（默认 false）",
                },
            },
            "required": ["thread_id"],
        },
    },
    {
        "name": "chatgpt_search_history",
        "description": "在本机 ChatGPT 客户端的所有本地项目对话、方案书和提炼记忆中全文搜索关键词，返回匹配的对话 thread_id 与上下文片段。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "搜索关键词（多个词可用空格分隔）",
                },
                "project": {
                    "type": "string",
                    "description": "可选：限定在某个项目名称或路径内搜索",
                },
                "limit": {
                    "type": "integer",
                    "description": "返回的最大匹配对话数（默认 15，最大 50）",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "chatgpt_get_memories",
        "description": "读取本机 ChatGPT / Codex 客户端沉淀的跨会话全局记忆（用户偏好、实验纪律、项目背景）及单次任务提炼摘要。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "可选：按关键词或目录（如 'frontend'、'auth'、'benchmark'）检索相关记忆；留空则返回全局记忆概览与最新记忆",
                },
                "limit": {
                    "type": "integer",
                    "description": "返回条数上限（默认 15）",
                },
            },
        },
    },
    {
        "name": "chatgpt_discuss",
        "description": "【三方圆桌实时讨论】向本机已登录的 ChatGPT 模型发送议题、你的观点或用户的插话，支持选择具体模型与思考等级（reasoning effort），实时获取 ChatGPT 的完整回复并支持传入 thread_id 多轮续聊。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {
                    "type": "string",
                    "description": "发送给 ChatGPT 的讨论问题、背景上下文、Antigravity 侧模型的观点或追问内容",
                },
                "thread_id": {
                    "type": "string",
                    "description": "可选：上一轮 chatgpt_discuss 返回的 thread_id；传入后将在同一会话上多轮续聊，留空则新建讨论会话",
                },
                "project": {
                    "type": "string",
                    "description": "可选：本地项目名称（如 'frontend-app'、'backend-api'）或工作区目录路径，ChatGPT 将在该目录下运行并可只读查阅项目文件与 AGENTS.md",
                },
                "model": {
                    "type": "string",
                    "description": "可选：指定具体模型名称（如 'gpt-6-astra'、'gpt-6.1-sol'、'gpt-5.6-sol' 等；留空则跟随 ~/.codex/config.toml 默认配置）",
                },
                "thinking_level": {
                    "type": "string",
                    "enum": ["low", "medium", "high", "xhigh", "max", "ultra"],
                    "description": "可选：ChatGPT 思考等级（model_reasoning_effort），支持 'low'、'medium'、'high'、'xhigh'、'max'、'ultra'；留空则跟随 ~/.codex/config.toml 默认配置",
                },
            },
            "required": ["prompt"],
        },
    },
]

TOOL_DISPATCH = {
    "chatgpt_list_projects": tool_list_projects,
    "chatgpt_list_conversations": tool_list_conversations,
    "chatgpt_get_conversation": tool_get_conversation,
    "chatgpt_search_history": tool_search_history,
    "chatgpt_get_memories": tool_get_memories,
    "chatgpt_discuss": tool_chatgpt_discuss,
}

try:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from gemini_web_store import GEMINI_WEB_TOOL_DISPATCH, GEMINI_WEB_TOOLS_SCHEMA

    TOOLS_SCHEMA.extend(GEMINI_WEB_TOOLS_SCHEMA)
    TOOL_DISPATCH.update(GEMINI_WEB_TOOL_DISPATCH)
except Exception:
    pass


def _handle_rpc(msg: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    method = msg.get("method", "")
    msg_id = msg.get("id")
    params = msg.get("params") or {}

    # Notifications have no id -> no response
    if "id" not in msg or msg_id is None:
        return None

    if method == "initialize":
        req_ver = str(params.get("protocolVersion") or "2025-03-26")
        negotiated = req_ver if req_ver in SUPPORTED_PROTOCOLS else "2025-03-26"
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": negotiated,
                "capabilities": {
                    "tools": {"listChanged": False},
                },
                "serverInfo": {
                    "name": "chatgpt-projects",
                    "version": "1.0.0",
                },
            },
        }

    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS_SCHEMA}}

    if method == "resources/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"resources": []}}

    if method == "prompts/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"prompts": []}}

    if method == "tools/call":
        tname = params.get("name", "")
        targs = params.get("arguments") or {}
        fn = TOOL_DISPATCH.get(tname)
        if fn is None:
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "content": [{"type": "text", "text": f"未知工具: {tname}"}],
                    "isError": True,
                },
            }
        try:
            out_text = fn(targs)
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": out_text if isinstance(out_text, dict) else {
                    "content": [{"type": "text", "text": out_text}],
                    "isError": False,
                },
            }
        except Exception as exc:
            err_detail = f"执行工具 {tname} 出错: {exc}\n{traceback.format_exc()}"
            return {
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "content": [{"type": "text", "text": err_detail}],
                    "isError": True,
                },
            }

    return {
        "jsonrpc": "2.0",
        "id": msg_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def main() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", newline="\n")

    while True:
        line = sys.stdin.readline()
        if not line:
            break
        stripped = line.strip()
        if not stripped:
            continue

        # Support Content-Length header framing if a client uses it, otherwise standard MCP JSONL
        use_content_length = False
        if stripped.lower().startswith("content-length:"):
            use_content_length = True
            length = int(stripped.split(":", 1)[1].strip())
            while True:
                hdr = sys.stdin.readline()
                if not hdr or hdr in ("\r\n", "\n"):
                    break
            body = sys.stdin.read(length)
            if not body:
                break
            raw_json = body
        else:
            raw_json = stripped

        try:
            req = json.loads(raw_json)
        except Exception as exc:
            err_resp = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
            payload = json.dumps(err_resp, ensure_ascii=False, separators=(",", ":"))
            sys.stdout.write(payload + "\n")
            sys.stdout.flush()
            continue

        resp = _handle_rpc(req)
        if resp is not None:
            payload = json.dumps(resp, ensure_ascii=False, separators=(",", ":"))
            if use_content_length:
                raw_bytes = payload.encode("utf-8")
                sys.stdout.write(f"Content-Length: {len(raw_bytes)}\r\n\r\n{payload}")
            else:
                sys.stdout.write(payload + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
