#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Read-only Model Context Protocol (MCP) stdio server for bridging Google Antigravity
local projects, conversations (`conversation_summaries.db` + `brain/*/transcript_full.jsonl`),
and artifacts into the Windows ChatGPT / Codex desktop client (`~/.codex`).

Strictly read-only: never modifies or deletes any Antigravity state or database files.
"""

import datetime
import json
import os
import re
import sqlite3
import sys
import traceback
import urllib.parse
from typing import Any, Dict, List, Optional, Set, Tuple

AGY_DATA_DIR = os.environ.get(
    "ANTIGRAVITY_DATA_DIR", os.path.join(os.path.expanduser("~"), ".gemini", "antigravity")
)
AGY_CONFIG_DIR = os.environ.get(
    "ANTIGRAVITY_CONFIG_DIR", os.path.join(os.path.expanduser("~"), ".gemini", "config")
)
SUPPORTED_PROTOCOLS = {"2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"}

USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
STRIP_BLOCKS_RE = re.compile(
    r"<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>.*?</\1>",
    re.DOTALL,
)


def _decode_file_uri(uri: str) -> str:
    if not uri:
        return ""
    s = uri.strip()
    if s.lower().startswith("file:///"):
        s = urllib.parse.unquote(s[8:])
    elif s.lower().startswith("file://"):
        s = urllib.parse.unquote(s[7:])
    else:
        s = urllib.parse.unquote(s)
    if len(s) >= 2 and s[1] == ":":
        s = s[0].upper() + s[1:]
    s = s.replace("/", "\\")
    if len(s) > 3 and s.endswith("\\"):
        s = s.rstrip("\\")
    return s


def _norm_key(p: Optional[str]) -> str:
    if not p:
        return ""
    cleaned = _decode_file_uri(p) if p.lower().startswith("file:") else p.replace("/", "\\")
    if len(cleaned) > 3 and cleaned.endswith("\\"):
        cleaned = cleaned.rstrip("\\")
    return os.path.normcase(os.path.normpath(cleaned))


def _fmt_iso_ts(val: Any) -> str:
    if not val:
        return "未知时间"
    s = str(val).strip()
    try:
        # Handle trailing Z orfractional seconds with >6 digits
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        m = re.match(r"^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2}:\d{2})?$", s)
        if m:
            base, frac, tz = m.group(1), (m.group(2) or "0")[:6].ljust(6, "0"), m.group(3) or "+00:00"
            dt = datetime.datetime.fromisoformat(f"{base}.{frac}{tz}")
            local_dt = dt.astimezone(datetime.timezone(datetime.timedelta(hours=8)))
            return local_dt.strftime("%Y-%m-%d %H:%M")
    except Exception:
        pass
    return s[:19]


def _connect_ro(db_path: str) -> Optional[sqlite3.Connection]:
    if not os.path.exists(db_path):
        return None
    uri = db_path.replace("\\", "/")
    try:
        conn = sqlite3.connect(f"file:{uri}?mode=ro", uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
        return conn
    except sqlite3.Error:
        try:
            conn = sqlite3.connect(f"file:{uri}?immutable=1", uri=True, timeout=5.0)
            conn.row_factory = sqlite3.Row
            return conn
        except sqlite3.Error:
            return None


def _clean_user_text(raw: str) -> str:
    if not raw:
        return ""
    m = USER_REQ_RE.search(raw)
    if m:
        return m.group(1).strip()
    cleaned = STRIP_BLOCKS_RE.sub("", raw)
    # Remove any leftover notice footer
    idx = cleaned.find("The following is a <SYSTEM_MESSAGE>")
    if idx >= 0:
        cleaned = cleaned[:idx]
    return cleaned.strip()


def _list_conversation_artifacts(cid: str) -> List[Dict[str, Any]]:
    cdir = os.path.join(AGY_DATA_DIR, "brain", cid)
    if not os.path.isdir(cdir):
        return []
    skip_dirs = {".system_generated", ".user_uploaded", "scratch"}
    artifacts: List[Dict[str, Any]] = []
    for entry in sorted(os.listdir(cdir)):
        if entry in skip_dirs or entry.startswith("."):
            continue
        fp = os.path.join(cdir, entry)
        if os.path.isfile(fp):
            artifacts.append(
                {
                    "name": entry,
                    "path": fp,
                    "size": os.path.getsize(fp),
                    "mtime": os.path.getmtime(fp),
                }
            )
    return artifacts


def _parse_transcript(
    cid: str, include_tool_calls: bool = False
) -> List[Dict[str, Any]]:
    """
    Reads transcript_full.jsonl (or transcript.jsonl fallback) and returns clean turns:
    [{"role": "User" | "Antigravity" | "Tool", "text": str, "created_at": str, "step_index": int}]
    """
    logs_dir = os.path.join(AGY_DATA_DIR, "brain", cid, ".system_generated", "logs")
    tpath = os.path.join(logs_dir, "transcript_full.jsonl")
    if not os.path.exists(tpath):
        tpath = os.path.join(logs_dir, "transcript.jsonl")
    if not os.path.exists(tpath):
        return []

    steps_by_idx: Dict[Tuple[int, str, str], Dict[str, Any]] = {}
    ordered_keys: List[Tuple[int, str, str]] = []
    try:
        with open(tpath, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                sidx = int(obj.get("step_index", len(ordered_keys)))
                src = str(obj.get("source") or "")
                stype = str(obj.get("type") or "")
                key = (sidx, src, stype)
                if key not in steps_by_idx:
                    ordered_keys.append(key)
                steps_by_idx[key] = obj
    except Exception:
        return []

    messages: List[Dict[str, Any]] = []
    pending_question_step: Optional[int] = None

    for key in ordered_keys:
        obj = steps_by_idx[key]
        src = obj.get("source", "")
        stype = obj.get("type", "")
        ts = _fmt_iso_ts(obj.get("created_at", ""))
        sidx = int(obj.get("step_index", 0))

        if src == "USER_EXPLICIT" and stype == "USER_INPUT":
            utxt = _clean_user_text(str(obj.get("content") or ""))
            if utxt:
                messages.append(
                    {"role": "User", "text": utxt, "created_at": ts, "step_index": sidx}
                )
            continue

        if src == "SYSTEM" and stype == "SYSTEM_MESSAGE":
            raw_sys = str(obj.get("content") or "")
            if "【三方圆桌讨论消息" in raw_sys or "[环境说明：以上为三方共享对话的最新消息记录" in raw_sys:
                m_rt = re.search(r"content=(.*?)\s*</SYSTEM_MESSAGE>", raw_sys, re.DOTALL)
                if m_rt:
                    messages.append(
                        {
                            "role": "User / ChatGPT (圆桌追问)",
                            "text": m_rt.group(1).strip(),
                            "created_at": ts,
                            "step_index": sidx,
                        }
                    )
            continue

        if src == "MODEL" and stype == "PLANNER_RESPONSE":
            content = str(obj.get("content") or "").strip()
            tcalls = obj.get("tool_calls") or []

            # Capture ask_question prompts so user answers have context
            for tc in tcalls:
                if isinstance(tc, dict) and tc.get("name") == "ask_question":
                    pending_question_step = sidx
                    args = tc.get("args") or {}
                    q_raw = args.get("questions", "")
                    messages.append(
                        {
                            "role": "Antigravity (提问确认)",
                            "text": str(q_raw)[:1500],
                            "created_at": ts,
                            "step_index": sidx,
                        }
                    )

            if include_tool_calls and tcalls:
                summaries = []
                for tc in tcalls:
                    if not isinstance(tc, dict):
                        continue
                    tname = tc.get("name", "")
                    if tname == "ask_question":
                        continue
                    targs = tc.get("args") or {}
                    detail = (
                        targs.get("toolSummary")
                        or targs.get("Path")
                        or targs.get("CommandLine")
                        or ""
                    )
                    summaries.append(f"`{tname}` ({str(detail)[:120]})")
                if summaries:
                    messages.append(
                        {
                            "role": "ToolCalls",
                            "text": "; ".join(summaries),
                            "created_at": ts,
                            "step_index": sidx,
                        }
                    )

            if content:
                messages.append(
                    {
                        "role": "Antigravity",
                        "text": content,
                        "created_at": ts,
                        "step_index": sidx,
                    }
                )
            continue

        if (
            pending_question_step is not None
            and stype == "GENERIC"
            and sidx == pending_question_step + 1
        ):
            ans = str(obj.get("content") or "").strip()
            # Strip Created At / Completed At lines
            ans_lines = [
                ln
                for ln in ans.splitlines()
                if not ln.startswith("Created At:") and not ln.startswith("Completed At:")
            ]
            clean_ans = "\n".join(ans_lines).strip()
            if clean_ans:
                messages.append(
                    {
                        "role": "User (选项确认)",
                        "text": clean_ans,
                        "created_at": ts,
                        "step_index": sidx,
                    }
                )
            pending_question_step = None

    return messages


def _load_projects_and_conversations() -> Tuple[Dict[str, Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Returns:
      - projects_by_id: {project_id: {"id", "name", "roots", "norm_roots"}}
      - conversations: list of conversation summary dicts sorted by last_modified_time DESC
    """
    projects_by_id: Dict[str, Dict[str, Any]] = {}
    proj_dir = os.path.join(AGY_CONFIG_DIR, "projects")
    if os.path.isdir(proj_dir):
        for fn in os.listdir(proj_dir):
            if not fn.endswith(".json"):
                continue
            fp = os.path.join(proj_dir, fn)
            try:
                data = json.load(open(fp, "r", encoding="utf-8", errors="replace"))
            except Exception:
                continue
            pid = str(data.get("id") or fn[:-5])
            pname = str(data.get("name") or pid)
            res_list = (data.get("projectResources") or {}).get("resources") or []
            roots = []
            for res in res_list:
                if isinstance(res, dict) and res.get("folderUri"):
                    decoded = _decode_file_uri(res["folderUri"])
                    if decoded:
                        roots.append(decoded)
            # Skip internal empty sidecar projects like swarm/swarm_board
            if not roots and "/" in pname:
                continue
            projects_by_id[pid] = {
                "id": pid,
                "name": pname,
                "roots": roots,
                "norm_roots": [_norm_key(r) for r in roots],
            }

    conv_map: Dict[str, Dict[str, Any]] = {}
    first_user_map: Dict[str, str] = {}

    db_path = os.path.join(AGY_DATA_DIR, "conversation_summaries.db")
    conn = _connect_ro(db_path)
    if conn is not None:
        try:
            cur = conn.cursor()
            try:
                cur.execute(
                    """
                    SELECT c0 AS cid, c13 AS user_body
                    FROM conversations_fts_content
                    WHERE c1 = 0 AND c13 != ''
                    """
                )
                for r in cur.fetchall():
                    first_line = str(r["user_body"]).strip().splitlines()[0].strip()
                    if first_line:
                        first_user_map[r["cid"]] = first_line
            except sqlite3.Error:
                pass

            cur.execute(
                """
                SELECT conversation_id, title, preview, step_count, last_modified_time,
                       workspace_uris, status, project_id, parent_conversation_id,
                       nesting_depth, killed
                FROM conversation_summaries
                ORDER BY last_modified_time DESC
                """
            )
            for r in cur.fetchall():
                cid = r["conversation_id"]
                ws_roots: List[str] = []
                raw_ws = (r["workspace_uris"] or "").strip()
                if raw_ws:
                    try:
                        uris = json.loads(raw_ws)
                        if isinstance(uris, list):
                            ws_roots = [_decode_file_uri(u) for u in uris if _decode_file_uri(u)]
                    except Exception:
                        pass

                pid = r["project_id"] or ""
                if pid == "outside-of-project":
                    pid = ""

                # If project_id not matched, try matching by workspace_uris
                if (not pid or pid not in projects_by_id) and ws_roots:
                    wnorm = _norm_key(ws_roots[0])
                    for cand_id, pinfo in projects_by_id.items():
                        if wnorm in pinfo["norm_roots"]:
                            pid = cand_id
                            break

                first_msg = first_user_map.get(cid, "")
                if not first_msg:
                    msgs = _parse_transcript(cid, include_tool_calls=False)
                    for m in msgs:
                        if m["role"] == "User":
                            first_msg = m["text"].splitlines()[0].strip()
                            break

                conv_map[cid] = {
                    "id": cid,
                    "title": (r["title"] or r["preview"] or "").strip() or f"Conversation {cid[:8]}",
                    "first_user_message": first_msg,
                    "step_count": int(r["step_count"] or 0),
                    "updated_raw": str(r["last_modified_time"] or ""),
                    "updated_str": _fmt_iso_ts(r["last_modified_time"]),
                    "workspace_roots": ws_roots,
                    "status": str(r["status"] or ""),
                    "project_id": pid,
                    "is_subagent": bool(r["parent_conversation_id"]) or int(r["nesting_depth"] or 0) > 0,
                    "artifacts": _list_conversation_artifacts(cid),
                }
        finally:
            conn.close()

    # Also scan brain/* in case a brand-new conversation hasn't written to conversation_summaries.db yet
    brain_dir = os.path.join(AGY_DATA_DIR, "brain")
    if os.path.isdir(brain_dir):
        for cid in os.listdir(brain_dir):
            if cid in conv_map or cid.startswith("."):
                continue
            tfile = os.path.join(brain_dir, cid, ".system_generated", "logs", "transcript.jsonl")
            if os.path.isfile(tfile):
                msgs = _parse_transcript(cid, include_tool_calls=False)
                first_msg = next((m["text"].splitlines()[0] for m in msgs if m["role"] == "User"), "")
                mtime_iso = datetime.datetime.fromtimestamp(
                    os.path.getmtime(tfile), tz=datetime.timezone.utc
                ).isoformat()
                conv_map[cid] = {
                    "id": cid,
                    "title": first_msg[:60] or f"Conversation {cid[:8]}",
                    "first_user_message": first_msg,
                    "step_count": len(msgs),
                    "updated_raw": mtime_iso,
                    "updated_str": _fmt_iso_ts(mtime_iso),
                    "workspace_roots": [],
                    "status": "ACTIVE",
                    "project_id": "",
                    "is_subagent": False,
                    "artifacts": _list_conversation_artifacts(cid),
                }

    conversations = sorted(
        conv_map.values(), key=lambda c: c["updated_raw"], reverse=True
    )
    return projects_by_id, conversations


# ---------------------------------------------------------------------------
# Tool Implementations
# ---------------------------------------------------------------------------

def tool_list_projects(_args: Dict[str, Any]) -> str:
    projects_by_id, conversations = _load_projects_and_conversations()
    stats: Dict[str, Dict[str, Any]] = {
        pid: {"count": 0, "latest_str": "-", "latest_raw": "", "latest_title": "-"}
        for pid in projects_by_id
    }
    standalone_count = 0

    for c in conversations:
        if c["is_subagent"]:
            continue
        pid = c["project_id"]
        if pid and pid in stats:
            stats[pid]["count"] += 1
            if c["updated_raw"] >= stats[pid]["latest_raw"]:
                stats[pid]["latest_raw"] = c["updated_raw"]
                stats[pid]["latest_str"] = c["updated_str"]
                disp = c["title"]
                if c["first_user_message"] and c["first_user_message"] != disp:
                    disp = f"{disp}（{c['first_user_message'][:35]}）"
                stats[pid]["latest_title"] = disp
        else:
            standalone_count += 1

    ordered = sorted(
        projects_by_id.values(),
        key=lambda p: stats[p["id"]]["latest_raw"],
        reverse=True,
    )

    lines = [
        f"# Google Antigravity 本地项目列表（共 {len(ordered)} 个项目）",
        "",
        "| 项目名称 | 本地工作区目录 | 主对话数 | 最近活跃时间 | 最新对话 |",
        "| --- | --- | ---: | --- | --- |",
    ]
    for p in ordered:
        st = stats[p["id"]]
        roots_str = ", ".join(f"`{r}`" for r in p["roots"]) if p["roots"] else "-"
        t_clean = st["latest_title"].replace("|", "\\|")
        lines.append(
            f"| **{p['name']}** | {roots_str} | {st['count']} | {st['latest_str']} | {t_clean} |"
        )
    lines.append("")
    lines.append(f"- 未绑定特定项目的全局对话数：{standalone_count} 条")
    lines.append("- 提示：调用 `antigravity_list_conversations` 可查看项目或全局对话列表，调用 `antigravity_get_conversation` 可读取完整对话与生成的方案文档（Artifacts）。")
    return "\n".join(lines)


def _match_conv_project(
    c: Dict[str, Any], project_filter: str, projects_by_id: Dict[str, Dict[str, Any]]
) -> bool:
    pf = project_filter.strip().lower()
    if pf in ("outside", "standalone", "独立", "全局"):
        return not c["project_id"]
    pid = c["project_id"]
    pinfo = projects_by_id.get(pid)
    if pinfo:
        if pf in pinfo["name"].lower() or pf == pid.lower():
            return True
        if any(pf in r.lower() for r in pinfo["roots"]):
            return True
    if any(pf in r.lower() for r in c["workspace_roots"]):
        return True
    return False


def tool_list_conversations(args: Dict[str, Any]) -> str:
    project_filter = str(args.get("project") or "").strip()
    limit = max(1, min(int(args.get("limit") or 25), 100))
    include_subagents = bool(args.get("include_subagents", False))

    projects_by_id, conversations = _load_projects_and_conversations()

    filtered = []
    for c in conversations:
        if not include_subagents and c["is_subagent"]:
            continue
        if project_filter and not _match_conv_project(c, project_filter, projects_by_id):
            continue
        filtered.append(c)

    shown = filtered[:limit]
    scope = f"项目筛选 `{project_filter}`" if project_filter else "全部 Antigravity 对话"
    lines = [
        f"# Antigravity 对话列表（{scope}，显示前 {len(shown)} / 共 {len(filtered)} 条）",
        "",
    ]
    if not shown:
        lines.append("未找到匹配的 Antigravity 对话。")
        return "\n".join(lines)

    for idx, c in enumerate(shown, 1):
        pinfo = projects_by_id.get(c["project_id"])
        pname = pinfo["name"] if pinfo else "全局独立对话"
        roots = c["workspace_roots"] or (pinfo["roots"] if pinfo else [])
        roots_str = ", ".join(roots) if roots else "无绑定目录"
        art_names = [a["name"] for a in c["artifacts"]]
        art_tag = f" `[产物文档: {', '.join(art_names)}]`" if art_names else ""

        lines.append(f"### {idx}. {c['title']}{art_tag}")
        lines.append(f"- **conversation_id**: `{c['id']}`")
        lines.append(f"- **所属项目**: {pname} (`{roots_str}`) | **最后更新**: {c['updated_str']}")
        if c["first_user_message"]:
            lines.append(f"- **首条用户提问**: {c['first_user_message'][:160]}")
        lines.append("")

    return "\n".join(lines)


def tool_get_conversation(args: Dict[str, Any]) -> str:
    query_id = str(args.get("conversation_id") or "").strip()
    if not query_id:
        return "错误：请提供 `conversation_id` 参数。"

    max_messages = max(1, min(int(args.get("max_messages") or 30), 200))
    start_index_raw = args.get("start_index")
    start_index = int(start_index_raw) if start_index_raw is not None else None
    include_tool_calls = bool(args.get("include_tool_calls", False))
    include_artifacts = bool(args.get("include_artifacts", True))

    projects_by_id, conversations = _load_projects_and_conversations()
    target: Optional[Dict[str, Any]] = None
    for c in conversations:
        if c["id"] == query_id:
            target = c
            break
    if target is None:
        for c in conversations:
            if c["id"].startswith(query_id) or c["title"].lower() == query_id.lower():
                target = c
                break
    if target is None:
        return f"未找到 `conversation_id` 为 `{query_id}` 的 Antigravity 对话。"

    cid = target["id"]
    pinfo = projects_by_id.get(target["project_id"])
    pname = pinfo["name"] if pinfo else "全局独立对话"
    roots = target["workspace_roots"] or (pinfo["roots"] if pinfo else [])
    roots_str = ", ".join(f"`{r}`" for r in roots) if roots else "无"

    messages = _parse_transcript(cid, include_tool_calls=include_tool_calls)
    total_msgs = len(messages)
    if start_index is None:
        s_start = max(0, total_msgs - max_messages)
        s_end = total_msgs
    else:
        s_start = max(0, min(start_index, total_msgs))
        s_end = min(total_msgs, s_start + max_messages)
    window = messages[s_start:s_end]

    lines = [
        f"# Antigravity 对话详情：{target['title']}",
        f"- **conversation_id**: `{cid}`",
        f"- **所属项目**: {pname} | **工作区目录**: {roots_str}",
        f"- **最后更新时间**: {target['updated_str']} | **状态**: `{target['status']}`",
        "",
    ]

    if include_artifacts and target["artifacts"]:
        lines.append("## 对话生成的产物文档 (Artifacts)")
        for a in target["artifacts"]:
            lines.append(f"- **`{a['name']}`** (`{a['path']}`, {a['size']} bytes) — 可用 `antigravity_get_artifact` 读取全文")
        lines.append("")

    lines.append(f"## 消息记录（展示第 {s_start + 1}–{s_end} 条 / 共 {total_msgs} 条）")
    if s_start > 0:
        lines.append(
            f"> 注：前 {s_start} 条较早消息已折叠，如需查看更早内容请传入 `start_index=0, max_messages={max_messages}`。"
        )
    lines.append("")

    for idx, m in enumerate(window, s_start + 1):
        txt = m["text"]
        if len(txt) > 12000:
            txt = txt[:12000] + "\n\n...[单条消息过长已截断]..."
        lines.append(f"### [{idx}] {m['role']} ({m['created_at']})")
        lines.append(txt)
        lines.append("")

    return "\n".join(lines)


def tool_search_history(args: Dict[str, Any]) -> str:
    query = str(args.get("query") or "").strip()
    if not query:
        return "错误：请提供 `query` 搜索关键词。"
    project_filter = str(args.get("project") or "").strip()
    limit = max(1, min(int(args.get("limit") or 15), 50))

    terms = [w.lower() for w in query.split() if w.strip()]
    projects_by_id, conversations = _load_projects_and_conversations()

    hits: List[Tuple[int, Dict[str, Any], List[str]]] = []
    for c in conversations:
        if c["is_subagent"]:
            continue
        if project_filter and not _match_conv_project(c, project_filter, projects_by_id):
            continue

        score = 0
        snippets: List[str] = []

        title_blob = f"{c['title']}\n{c['first_user_message']}".lower()
        t_cnt = sum(1 for term in terms if term in title_blob)
        if t_cnt > 0:
            score += t_cnt * 5
            snippets.append(f"[标题/首问] {c['title']} — {c['first_user_message'][:100]}")

        # Search transcript messages
        msgs = _parse_transcript(c["id"], include_tool_calls=False)
        for m in msgs:
            m_lower = m["text"].lower()
            m_cnt = sum(1 for term in terms if term in m_lower)
            if m_cnt > 0:
                score += m_cnt * 2
                if len(snippets) < 3:
                    pos = m_lower.find(terms[0])
                    st = max(0, pos - 40) if pos >= 0 else 0
                    snip = m["text"][st : st + 160].replace("\n", " ").strip()
                    snippets.append(f"[{m['role']}] ...{snip}...")

        # Search artifacts
        for a in c["artifacts"]:
            try:
                atxt = open(a["path"], "r", encoding="utf-8", errors="replace").read()
                a_lower = atxt.lower()
                a_cnt = sum(1 for term in terms if term in a_lower)
                if a_cnt > 0:
                    score += a_cnt * 3
                    if len(snippets) < 3:
                        pos = a_lower.find(terms[0])
                        st = max(0, pos - 40) if pos >= 0 else 0
                        snip = atxt[st : st + 160].replace("\n", " ").strip()
                        snippets.append(f"[产物 {a['name']}] ...{snip}...")
            except Exception:
                pass

        if score > 0:
            hits.append((score, c, snippets))

    hits.sort(key=lambda x: (x[0], x[1]["updated_raw"]), reverse=True)
    shown = hits[:limit]

    lines = [
        f"# Antigravity 搜索结果：`{query}`（匹配 {len(hits)} 条对话，显示前 {len(shown)} 条）",
        "",
    ]
    if not shown:
        lines.append("未找到匹配的 Antigravity 对话或产物文档。")
        return "\n".join(lines)

    for idx, (_sc, c, snips) in enumerate(shown, 1):
        pinfo = projects_by_id.get(c["project_id"])
        pname = pinfo["name"] if pinfo else "全局独立对话"
        lines.append(f"### {idx}. {c['title']}")
        lines.append(
            f"- **conversation_id**: `{c['id']}` | **项目**: {pname} | **时间**: {c['updated_str']}"
        )
        for s in snips:
            lines.append(f"  - {s}")
        lines.append("")

    return "\n".join(lines)


def tool_get_artifact(args: Dict[str, Any]) -> str:
    cid = str(args.get("conversation_id") or "").strip()
    art_name = str(args.get("artifact_name") or "").strip()
    if not cid:
        return "错误：请提供 `conversation_id` 参数。"

    artifacts = _list_conversation_artifacts(cid)
    if not artifacts:
        return f"对话 `{cid}` 下没有生成独立的 Artifact 文档。"

    selected = (
        [a for a in artifacts if a["name"].lower() == art_name.lower()]
        if art_name
        else artifacts
    )
    if not selected:
        avail = ", ".join(a["name"] for a in artifacts)
        return f"未找到名为 `{art_name}` 的文档。可用文档：{avail}"

    lines = [f"# Antigravity 产物文档 (`{cid}`)", ""]
    for a in selected:
        lines.append(f"## {a['name']} (`{a['path']}`)")
        txt = open(a["path"], "r", encoding="utf-8", errors="replace").read()
        if len(txt) > 25000:
            txt = txt[:25000] + "\n\n...[文档过长已截断]..."
        lines.append(txt)
        lines.append("")
    return "\n".join(lines)




# --- BEGIN ROUNDTABLE DISCUSS ---
def tool_antigravity_discuss(args: Dict[str, Any]) -> Dict[str, Any]:
    script_dir = os.path.dirname(os.path.abspath(__file__))
    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)
    from roundtable_bridge import call_antigravity_discuss, resolve_antigravity_model_spec

    prompt = str(args.get("prompt") or "").strip()
    conversation_id = str(args.get("conversation_id") or "").strip()
    project = str(args.get("project") or "").strip()
    model = str(args.get("model") or "").strip()
    thinking_level = str(args.get("thinking_level") or "").strip()
    title = str(args.get("title") or "").strip()

    res = call_antigravity_discuss(
        prompt=prompt,
        conversation_id=conversation_id,
        project=project,
        model=model,
        thinking_level=thinking_level,
        title=title,
        timeout_sec=300,
    )

    res.setdefault("status", "succeeded" if res.get("ok") else "failed")
    if not res.get("ok"):
        text = (
            f"# ⚠️ 呼叫 Google Antigravity 未成功\n\n"
            f"- **错误信息**: {res.get('error')}\n"
            f"- **状态**: `{res['status']}`\n"
            f"- **conversation_id**: `{res.get('conversation_id') or '未建立'}`\n"
        )
        if res.get("partial_reply"):
            text += "\n## 未完成的输出（不能作为本轮完整答复）\n\n" + res["partial_reply"]
        return {"content": [{"type": "text", "text": text}], "isError": True, "structuredContent": res}

    req_model_id = str(res.get("model_requested") or "").strip()
    if req_model_id:
        spec = resolve_antigravity_model_spec(req_model_id, "", is_followup=False)
        model_display = spec.get("display_label") if spec.get("ok") else req_model_id
    elif conversation_id:
        model_display = "继承会话模型"
    else:
        spec = resolve_antigravity_model_spec(model, thinking_level, is_followup=False)
        model_display = spec.get("display_label") if spec.get("ok") else "Gemini 4 Carbon (High)"

    speaker_heading = (
        f"Antigravity · {model_display}"
        if model_display and model_display != "继承会话模型"
        else "Antigravity"
    )

    lines = [
        f"# 🤖 {speaker_heading} 圆桌讨论实时回复",
        "",
        f"- **conversation_id**（多轮继续讨论请原样传入此 ID）: `{res['conversation_id']}`",
        f"- **关联项目**: `{res.get('project_name') or '全局工作区'}` | **模型配置**: `{model_display}`（请求配置） | **耗时**: {res.get('elapsed_sec')}s",
    ]
    if res.get("tools_used"):
        lines.append(f"- **Antigravity 本轮查阅工具**: {', '.join('`' + t + '`' for t in res['tools_used'][:6])}")
    lines.extend(
        [
            "",
            f"> **展示约定（重要）**：因为用户正在 ChatGPT 对话窗口阅读，请先使用 `### 🤖 {speaker_heading} 的回复` **完整原样贴出下方回复内容**（勿删减内容），随后再按用户的实际任务指令继续你（ChatGPT）的回应（不要套用固定的赞同/反对八股模板）。",
            "",
            f"## {speaker_heading} 原始回复全文",
            "",
            res["reply"],
        ]
    )
    return {"content": [{"type": "text", "text": "\n".join(lines)}], "isError": False, "structuredContent": res}
# --- END ROUNDTABLE DISCUSS ---

TOOLS_SCHEMA = [
    {
        "name": "antigravity_list_projects",
        "description": "列出本机 Google Antigravity 中的所有本地工作区项目、目录路径、对话数量与最近活跃状态。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "antigravity_list_conversations",
        "description": "按项目名称（如'frontend-app'、'backend-api'）或路径列出 Antigravity 中的对话历史；留空则列出全部最新对话。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "project": {
                    "type": "string",
                    "description": "可选：项目名称、工作区路径，或传 'outside' 仅看全局独立对话",
                },
                "limit": {
                    "type": "integer",
                    "description": "返回的最大条数（默认 25，最大 100）",
                },
                "include_subagents": {
                    "type": "boolean",
                    "description": "是否包含子代理内部会话（默认 false）",
                },
            },
        },
    },
    {
        "name": "antigravity_get_conversation",
        "description": "根据 conversation_id 读取 Antigravity 中某条对话的完整聊天上下文、工具调用记录及生成的产物文档（Artifacts）列表，以便在 ChatGPT/Codex 中无缝接力。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "conversation_id": {
                    "type": "string",
                    "description": "目标对话的 conversation_id",
                },
                "max_messages": {
                    "type": "integer",
                    "description": "单次返回的最大消息条数（默认最新 30 条，最大 200）",
                },
                "start_index": {
                    "type": "integer",
                    "description": "可选：0-based 分页起始索引",
                },
                "include_tool_calls": {
                    "type": "boolean",
                    "description": "是否同时展示执行过的命令与文件编辑摘要（默认 false）",
                },
                "include_artifacts": {
                    "type": "boolean",
                    "description": "是否列出该对话生成的方案/报告 Artifact 文档（默认 true）",
                },
            },
            "required": ["conversation_id"],
        },
    },
    {
        "name": "antigravity_search_history",
        "description": "在 Antigravity 的所有对话正文与生成的产物文档（Artifacts）中全文搜索关键词。",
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
                    "description": "返回上限（默认 15，最大 50）",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "antigravity_get_artifact",
        "description": "读取 Antigravity 某条对话中生成的独立 Markdown 方案书、分析报告或 Walkthrough 产物文档全文。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "conversation_id": {
                    "type": "string",
                    "description": "对话的 conversation_id",
                },
                "artifact_name": {
                    "type": "string",
                    "description": "可选：指定产物文件名（留空则返回该对话下的所有产物文档内容）",
                },
            },
            "required": ["conversation_id"],
        },
    },
    {
        "name": "antigravity_discuss",
        "description": "【三方圆桌实时讨论】向本机运行中的 Google Antigravity 发送讨论议题、ChatGPT 的观点或用户的追问，支持选择具体模型（Gemini 4 Carbon、Gemini 4 Argon、Gemini 3.8 Flash、Opus 5.5）与思考等级（low / medium / high），实时获取完整回复并支持传入 conversation_id 多轮续聊。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "prompt": {
                    "type": "string",
                    "description": "发送给 Antigravity 侧模型的讨论议题、代码方案、ChatGPT 的初步判断或追问内容",
                },
                "conversation_id": {
                    "type": "string",
                    "description": "可选：上一轮 antigravity_discuss 返回的 conversation_id；传入后将在同一条 Antigravity 会话中多轮续聊，留空则新建讨论会话",
                },
                "project": {
                    "type": "string",
                    "description": "可选：本地项目名称（如 'frontend-app'、'backend-api'）或工作区目录路径",
                },
                "model": {
                    "type": "string",
                    "description": "可选：新建会话使用的具体模型，支持 'gemini-4-carbon'（Gemini 4 Carbon，默认）、'gemini-4-argon'（Gemini 4 Argon）、'gemini-3.8-flash'（Gemini 3.8 Flash）、'claude-opus-5-5'（Opus 5.5），也支持直接传入含思考等级的完整 ID（如 'claude-opus-5-5-high'）。续聊时请留空以继承原会话模型。",
                },
                "thinking_level": {
                    "type": "string",
                    "enum": ["low", "medium", "high"],
                    "description": "可选：新建会话使用的思考等级，支持 'low'、'medium'、'high'（默认 'high'）。续聊时请留空以继承原会话配置。",
                },
                "title": {
                    "type": "string",
                    "description": "可选：新建会话在 Antigravity 侧边栏显示的标题",
                },
            },
            "required": ["prompt"],
        },
    },
]

TOOL_DISPATCH = {
    "antigravity_list_projects": tool_list_projects,
    "antigravity_list_conversations": tool_list_conversations,
    "antigravity_get_conversation": tool_get_conversation,
    "antigravity_search_history": tool_search_history,
    "antigravity_get_artifact": tool_get_artifact,
    "antigravity_discuss": tool_antigravity_discuss,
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
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "antigravity-projects", "version": "1.0.0"},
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
            sys.stdout.write(json.dumps(err_resp, ensure_ascii=False, separators=(",", ":")) + "\n")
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
