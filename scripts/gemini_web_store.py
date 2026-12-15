#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Read-only storage reader & MCP tool handlers for locally synced
Google Gemini official web conversations (`gemini.google.com` -> `gemini-web-history/*.json`).

Shared by both:
- `chatgpt_mcp_server.py` (so Google Antigravity can search/read Gemini Web history)
- `antigravity_mcp_server.py` (so ChatGPT / Codex Desktop can search/read Gemini Web history)
"""

import datetime
import json
import os
import re
from typing import Any, Dict, List, Optional, Tuple


def get_gemini_web_dir() -> str:
    override = os.environ.get("GEMINI_WEB_HISTORY_DIR", "").strip()
    if override:
        return override
    agy_data = os.environ.get(
        "ANTIGRAVITY_DATA_DIR", os.path.join(os.path.expanduser("~"), ".gemini", "antigravity")
    )
    return os.path.join(agy_data, "scratch", "ai-roundtable", "gemini-web-history")


def _fmt_iso(val: Any) -> str:
    if not val:
        return "未知时间"
    s = str(val).strip()
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        m = re.match(
            r"^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2}:\d{2})?$",
            s,
        )
        if m:
            base = m.group(1)
            frac = (m.group(2) or "0")[:6].ljust(6, "0")
            tz = m.group(3) or "+00:00"
            dt = datetime.datetime.fromisoformat(f"{base}.{frac}{tz}")
            local_dt = dt.astimezone(datetime.timezone(datetime.timedelta(hours=8)))
            return local_dt.strftime("%Y-%m-%d %H:%M")
    except Exception:
        pass
    return s[:19]


def load_all_gemini_web_conversations() -> List[Dict[str, Any]]:
    store_dir = get_gemini_web_dir()
    if not os.path.isdir(store_dir):
        return []
    items: List[Dict[str, Any]] = []
    for fn in os.listdir(store_dir):
        if not fn.endswith(".json") or fn.startswith("."):
            continue
        fp = os.path.join(store_dir, fn)
        if not os.path.isfile(fp):
            continue
        try:
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                obj = json.load(f)
            if isinstance(obj, dict) and obj.get("id"):
                items.append(obj)
        except Exception:
            continue
    items.sort(
        key=lambda x: str(x.get("updatedAt") or x.get("createdAt") or ""),
        reverse=True,
    )
    return items


def find_gemini_web_conversation(query_id: str) -> Optional[Dict[str, Any]]:
    q = (query_id or "").strip()
    if not q:
        return None
    items = load_all_gemini_web_conversations()
    q_low = q.lower()
    # 1. Exact id or chatId match
    for it in items:
        if str(it.get("id") or "").lower() == q_low or str(it.get("chatId") or "").lower() == q_low:
            return it
    # 2. Prefix or exact title match
    for it in items:
        cid = str(it.get("id") or "").lower()
        raw_cid = str(it.get("chatId") or "").lower()
        title = str(it.get("title") or "").strip().lower()
        if cid.startswith(q_low) or (raw_cid and raw_cid.startswith(q_low)) or title == q_low:
            return it
    # 3. Title substring match
    for it in items:
        if q_low in str(it.get("title") or "").lower():
            return it
    return None


def tool_gemini_web_list_conversations(args: Dict[str, Any]) -> str:
    limit = max(1, min(int(args.get("limit") or 25), 100))
    query = str(args.get("query") or "").strip().lower()
    all_items = load_all_gemini_web_conversations()

    if query:
        filtered = [
            it
            for it in all_items
            if query in str(it.get("title") or "").lower()
            or query in str(it.get("firstUserMessage") or "").lower()
        ]
    else:
        filtered = all_items

    total = len(filtered)
    shown = filtered[:limit]
    ext_dir = os.path.join(
        os.path.dirname(get_gemini_web_dir()), "gemini-web-extension"
    )

    lines = [
        f"# Gemini 官方网页端已同步对话列表（显示前 {len(shown)} / 共 {total} 条）",
        "",
    ]
    if not shown:
        lines.append("当前本地同步库暂无匹配的 Gemini 网页对话。")
        lines.append(
            f"- 提示：请在 Chrome / Edge 打开 `gemini.google.com`，点击右下角扩展按钮 **「⚡ 同步到本地」**（扩展目录：`{ext_dir}`），或在三方圆桌面板点击 **「📥 导入 Gemini」**。"
        )
        return "\n".join(lines)

    for idx, it in enumerate(shown, 1):
        cid = it.get("id", "")
        title = str(it.get("title") or "未命名 Gemini 对话").strip()
        msg_cnt = int(it.get("messageCount") or len(it.get("messages") or []))
        upd = _fmt_iso(it.get("updatedAt") or it.get("createdAt"))
        url = str(it.get("url") or "").strip()
        model_hint = str(it.get("modelHint") or "").strip()
        preview = str(it.get("firstUserMessage") or "").strip().replace("\n", " ")
        if not preview and it.get("messages"):
            preview = str(it["messages"][0].get("text") or "").strip().replace("\n", " ")
        if len(preview) > 140:
            preview = preview[:140] + "..."

        m_tag = f" `[{model_hint}]`" if model_hint else ""
        lines.append(f"### {idx}. {title}{m_tag}")
        lines.append(f"- **gemini_id**: `{cid}` | **消息条数**: {msg_cnt} 条 | **同步时间**: {upd}")
        if url:
            lines.append(f"- **源链接**: {url}")
        if preview:
            lines.append(f"- **首条提问摘要**: {preview}")
        lines.append("")

    return "\n".join(lines)


def tool_gemini_web_get_conversation(args: Dict[str, Any]) -> str:
    query_id = str(args.get("gemini_id") or args.get("id") or "").strip()
    if not query_id:
        return "错误：请提供 `gemini_id` 参数（可从 `gemini_web_list_conversations` 或 `gemini_web_search_history` 获取）。"

    max_messages = max(1, min(int(args.get("max_messages") or 40), 200))
    start_index_raw = args.get("start_index")
    start_index = int(start_index_raw) if start_index_raw is not None else None

    target = find_gemini_web_conversation(query_id)
    if target is None:
        return f"未找到 `gemini_id` 为 `{query_id}` 的已同步 Gemini 网页对话。请先调用 `gemini_web_list_conversations` 查看可用记录。"

    msgs = list(target.get("messages") or [])
    total_msgs = len(msgs)
    if start_index is None:
        slice_start = max(0, total_msgs - max_messages)
        slice_end = total_msgs
    else:
        slice_start = max(0, min(start_index, total_msgs))
        slice_end = min(total_msgs, slice_start + max_messages)

    window = msgs[slice_start:slice_end]
    cid = target.get("id", "")
    title = str(target.get("title") or "未命名 Gemini 对话").strip()
    url = str(target.get("url") or "-").strip()
    upd = _fmt_iso(target.get("updatedAt") or target.get("createdAt"))

    lines = [
        f"# Gemini 官方网页对话详情：{title}",
        f"- **gemini_id**: `{cid}`",
        f"- **源链接**: {url} | **最新同步时间**: {upd}",
        "",
        f"## 消息记录（展示第 {slice_start + 1}–{slice_end} 条 / 共 {total_msgs} 条）",
    ]
    if slice_start > 0:
        lines.append(
            f"> 注：前 {slice_start} 条较早消息已折叠，如需查看更早消息请调用 `gemini_web_get_conversation(gemini_id=\"{cid}\", start_index=0, max_messages={max_messages})`。"
        )
    lines.append("")

    for idx, m in enumerate(window, slice_start + 1):
        role_raw = str(m.get("role") or "").lower()
        role_label = "User" if role_raw == "user" else "Gemini (gemini.google.com)"
        text = str(m.get("text") or "").strip()
        if len(text) > 12000:
            text = text[:12000] + "\n\n...[单条消息过长已截断]..."
        lines.append(f"### [{idx}] {role_label}")
        lines.append(text)
        lines.append("")

    return "\n".join(lines)


def tool_gemini_web_search_history(args: Dict[str, Any]) -> str:
    query = str(args.get("query") or "").strip()
    if not query:
        return "错误：请提供 `query` 搜索关键词。"
    limit = max(1, min(int(args.get("limit") or 15), 50))
    terms = [w.lower() for w in query.split() if w.strip()]
    if not terms:
        return "错误：搜索关键词为空。"

    all_items = load_all_gemini_web_conversations()
    hits: List[Tuple[int, Dict[str, Any], List[str]]] = []

    for it in all_items:
        title = str(it.get("title") or "")
        title_low = title.lower()
        score = 0
        snippets: List[str] = []

        if all(t in title_low for t in terms):
            score += 10
        elif any(t in title_low for t in terms):
            score += 4

        matched_terms = {t for t in terms if t in title_low}
        for idx, m in enumerate(it.get("messages") or [], 1):
            txt = str(m.get("text") or "")
            txt_low = txt.lower()
            turn_hits = [t for t in terms if t in txt_low]
            if turn_hits:
                matched_terms.update(turn_hits)
                score += len(turn_hits) * 2
                if len(snippets) < 3:
                    pos = txt_low.find(turn_hits[0])
                    start = max(0, pos - 50)
                    end = min(len(txt), pos + 130)
                    snip = txt[start:end].replace("\n", " ").strip()
                    role_tag = "User" if str(m.get("role") or "").lower() == "user" else "Gemini"
                    snippets.append(f"[{idx} {role_tag}] ...{snip}...")

        if len(matched_terms) == len(terms) and score > 0:
            hits.append((score, it, snippets))

    hits.sort(
        key=lambda x: (x[0], str(x[1].get("updatedAt") or "")),
        reverse=True,
    )
    shown = hits[:limit]

    lines = [
        f"# Gemini 官方网页历史搜索结果：`{query}`（匹配 {len(hits)} 条，展示前 {len(shown)} 条）",
        "",
    ]
    if not shown:
        lines.append("未在已同步的 Gemini 网页历史中找到匹配内容。")
        return "\n".join(lines)

    for rank, (_score, it, snippets) in enumerate(shown, 1):
        cid = it.get("id", "")
        title = str(it.get("title") or "未命名 Gemini 对话").strip()
        upd = _fmt_iso(it.get("updatedAt") or it.get("createdAt"))
        lines.append(f"### {rank}. {title}")
        lines.append(f"- **gemini_id**: `{cid}` | **同步时间**: {upd}")
        for s in snippets:
            lines.append(f"  - {s}")
        lines.append("")

    return "\n".join(lines)


GEMINI_WEB_TOOLS_SCHEMA: List[Dict[str, Any]] = [
    {
        "name": "gemini_web_list_conversations",
        "description": "列出从官方 Gemini 网页端（gemini.google.com）同步到本地库的对话列表（包含 gemini_id、标题、消息数与同步时间）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "可选：按标题或首条提问关键词过滤",
                },
                "limit": {
                    "type": "integer",
                    "description": "返回的最大条数（默认 25，最大 100）",
                },
            },
        },
    },
    {
        "name": "gemini_web_get_conversation",
        "description": "根据 gemini_id（或标题）读取从官方 Gemini 网页端（gemini.google.com）同步过来的完整多轮对话上下文，以便在当前客户端无缝接着讨论。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "gemini_id": {
                    "type": "string",
                    "description": "目标对话的 gemini_id 或标题（可从 gemini_web_list_conversations 或 gemini_web_search_history 获取）",
                },
                "max_messages": {
                    "type": "integer",
                    "description": "单次返回的最大消息条数（默认最新 40 条，最大 200）",
                },
                "start_index": {
                    "type": "integer",
                    "description": "可选：0-based 分页起始索引",
                },
            },
            "required": ["gemini_id"],
        },
    },
    {
        "name": "gemini_web_search_history",
        "description": "在已同步到本地库的官方 Gemini 网页端（gemini.google.com）历史对话中全文搜索关键词，返回匹配的 gemini_id 与上下文片段。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "搜索关键词（多个词可用空格分隔）",
                },
                "limit": {
                    "type": "integer",
                    "description": "返回的最大匹配对话数（默认 15，最大 50）",
                },
            },
            "required": ["query"],
        },
    },
]

GEMINI_WEB_TOOL_DISPATCH = {
    "gemini_web_list_conversations": tool_gemini_web_list_conversations,
    "gemini_web_get_conversation": tool_gemini_web_get_conversation,
    "gemini_web_search_history": tool_gemini_web_search_history,
}
