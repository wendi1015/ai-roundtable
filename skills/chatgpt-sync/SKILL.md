---
name: chatgpt-sync
description: Access, search, continue local projects/conversations/memories from the Windows ChatGPT / Codex desktop client (`~/.codex`) and synced official Gemini Web conversations (`gemini.google.com`), AND conduct live three-way conversations (User + Antigravity + ChatGPT) via `chatgpt_discuss`. Activate whenever the user mentions ChatGPT/Codex projects, official Gemini web/app conversations, past conversations, or asks to interact, collaborate, or discuss with ChatGPT.
---

# ChatGPT / Codex & Official Gemini Web Sync + Three-Way Collaboration

This skill connects Antigravity to the user's local Windows ChatGPT / Codex desktop client (`~/.codex`) and synced official Gemini web conversations (`gemini.google.com`) via the **`chatgpt-projects`** MCP server for both **history/project continuation** and **live three-way interactions**.

## Available MCP Tools (`chatgpt-projects`)

1. **`chatgpt_list_projects`** — Lists all local projects configured in the ChatGPT desktop client, their mapped local workspace folders, conversation counts, and latest activity timestamps.
2. **`chatgpt_list_conversations`** — Lists conversations belonging to a specific project name/folder (or recent conversations across all projects if `project` is omitted).
3. **`chatgpt_get_conversation`** — Reads the full dialogue (`userMessage`, `agentMessage`, `plan`) and any distilled `rollout_summary` memory for a given `thread_id`.
4. **`chatgpt_search_history`** — Performs full-text keyword search across conversation titles, user prompts, assistant responses, plans, and distilled memories.
5. **`chatgpt_get_memories`** — Retrieves the user's distilled cross-session profile (`memory_summary.md`), task-group memories (`MEMORY.md`), and per-thread rollout summaries.
6. **`chatgpt_discuss`** *(Live Three-Way Interaction)* — Sends a message/context directly to the local ChatGPT model in real time (`codex.exe exec` / `resume`) with optional `model` and `thinking_level` (`low`/`medium`/`high`/`xhigh`/`max`/`ultra`), returning ChatGPT's verbatim reply along with `thread_id` for multi-turn continuation.
7. **`gemini_web_list_conversations`** — Lists conversations synced locally from the official Gemini web app (`gemini.google.com`).
8. **`gemini_web_search_history`** — Searches synced official Gemini web conversations by keyword.
9. **`gemini_web_get_conversation`** — Reads the full multi-turn transcript of a synced official Gemini web conversation (`gemini_id`) so you can seamlessly continue the discussion.

## Three-Way Interaction Guidelines (`chatgpt_discuss`)

Whenever the user asks you and ChatGPT to collaborate, relay, test, or discuss inside the Antigravity window:

1. **Strict Alternating Turn Order & Mutual Two-Party Convergence (No Fixed Round Count)**:
   - Do **not** impose a fixed round count (such as stopping arbitrarily at 1 or 2 rounds) or a rigid debate template. Follow whatever task rules the user specified, strictly **alternating turns (`Antigravity ↔ ChatGPT`)**.
   - If the user names who goes first, respect that order; otherwise produce your turn first and pass both the user's prompt and your turn into `chatgpt_discuss` so ChatGPT sees what you said and takes its turn. Always pass the returned `thread_id` on subsequent rounds so ChatGPT maintains continuous memory.
   - **Mutual Confirmation Stop Rule (No Fixed Round Limit)**: Do not end the multi-round exchange merely because one side feels finished, and do not cap at a fixed round number. Once one side considers the task solved or consensus reached, let the **other** side review and explicitly confirm `"无异议"` (no further substantive additions/disagreements) before concluding—or stop immediately if user input/decision is required or the user interjects.
2. **Show ChatGPT's Verbatim Reply in the Current Window**:
   - Because the user is viewing the Antigravity window, always display ChatGPT's returned reply verbatim under a clear heading (e.g., `### 🧠 ChatGPT 的回复`) alongside your own turn (`### 🤖 Antigravity 的回复`), without altering or omitting ChatGPT's words.

## Collaborative Workflow Guidelines

- **Zero Copy-Paste Continuation**: Locate threads via `chatgpt_list_conversations` or `chatgpt_search_history`, load context with `chatgpt_get_conversation`, inspect the local folder on disk, and proceed directly.
- **Read-Only Safety on `~/.codex`**: Never manually edit or delete internal database files inside `~/.codex`.

## Completion and Failure Handling

- Only a successful tool result is a completed peer turn. If `isError` is true or `structuredContent.ok` is false, report the failure and preserve the returned conversation/thread ID; do not continue the debate using `partial_reply` as a completed answer.
- An explicitly supplied project must resolve successfully. Correct a rejected project instead of silently retrying in another workspace.
- Timeout or stopped waiting does not prove that the remote Antigravity task was cancelled. Do not claim that the underlying agent has stopped unless the host confirms it.
