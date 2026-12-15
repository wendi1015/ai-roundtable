/**
 * AI 三方圆桌讨论室 (User + Google Antigravity + ChatGPT)
 *
 * Dual-surface backend:
 * 1. Runs as an official Antigravity Plugin Sidecar (`sidecar://chatgpt-workspace/roundtable/`)
 *    via `sidecar_sdk`, inheriting `agentapi` access to orchestrate Antigravity conversations
 *    (`Gemini 4 Carbon`, `Gemini 4 Argon`, `Gemini 3.8 Flash`, `Opus 5.5`, etc.) natively.
 * 2. Simultaneously hosts a loopback HTTP server (`http://127.0.0.1:18765`) for:
 *    - Option B: Full-screen standalone 3-way group chat Web UI in any browser;
 *    - Option A: Secure local bridge (`/api/bridge/antigravity-discuss`) so the
 *      ChatGPT Desktop client (`antigravity_mcp_server.py`) can converse with Antigravity in real time.
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const CODEX_DIR = process.env.CODEX_HOME || join(HOME, '.codex');
const AGY_DATA_DIR = process.env.ANTIGRAVITY_DATA_DIR || join(HOME, '.gemini', 'antigravity');
const AGY_CONFIG_DIR = process.env.ANTIGRAVITY_CONFIG_DIR || join(HOME, '.gemini', 'config');

const PROJECT_APP_DIR = join(AGY_DATA_DIR, 'scratch', 'ai-roundtable');
const ROUNDTABLE_DEDICATED_PROJECT_NAME = '三方圆桌';
let cachedRoundtableAgyProjectId = '';
const ROOMS_DIR = join(PROJECT_APP_DIR, 'rooms');
const SPACES_FILE = join(PROJECT_APP_DIR, 'spaces.json');
const GEMINI_WEB_DIR = process.env.GEMINI_WEB_HISTORY_DIR || join(PROJECT_APP_DIR, 'gemini-web-history');
const GEMINI_WEB_EXT_DIR = join(PROJECT_APP_DIR, 'gemini-web-extension');
const GEMINI_SYNC_TOKEN_PATH = join(PROJECT_APP_DIR, '.gemini-sync-token');
const SIDECAR_RUNTIME_PATH = join(__dirname, '.runtime.json');
const SCRATCH_RUNTIME_PATH = join(PROJECT_APP_DIR, '.runtime.json');

mkdirSync(ROOMS_DIR, { recursive: true });
mkdirSync(GEMINI_WEB_DIR, { recursive: true });

function loadOrCreateGeminiSyncToken() {
  try {
    if (existsSync(GEMINI_SYNC_TOKEN_PATH)) {
      const existing = readFileSync(GEMINI_SYNC_TOKEN_PATH, 'utf-8').trim();
      if (existing.length >= 24) return existing;
    }
  } catch {}
  const fresh = randomBytes(24).toString('hex');
  try {
    mkdirSync(PROJECT_APP_DIR, { recursive: true });
    writeFileSync(GEMINI_SYNC_TOKEN_PATH, fresh, { encoding: 'utf-8', mode: 0o600 });
  } catch {}
  return fresh;
}

const GEMINI_SYNC_TOKEN = loadOrCreateGeminiSyncToken();

const IS_SIDECAR_ENV = Boolean(
  process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
);

const BRIDGE_TOKEN = randomBytes(24).toString('hex');
const PAGE_TOKEN = randomBytes(24).toString('hex');
let standalonePort = 0;

// Active abort controllers keyed by roomId so the user can interrupt multi-round runs anytime
const activeRoomControllers = new Map();
const activeAntigravityTurns = new Set();

// ---------------------------------------------------------------------------
// Path & Project Helpers
// ---------------------------------------------------------------------------

function cleanWinPath(p) {
  if (!p) return '';
  let s = String(p).trim();
  if (s.startsWith('\\\\?\\')) s = s.slice(4);
  if (s.toLowerCase().startsWith('file:///')) {
    s = decodeURIComponent(s.slice(8));
  } else if (s.toLowerCase().startsWith('file://')) {
    s = decodeURIComponent(s.slice(7));
  }
  if (s.length >= 3 && s[0] === '/' && s[2] === ':') s = s.slice(1);
  if (s.length >= 2 && s[1] === ':') s = s[0].toUpperCase() + s.slice(1);
  s = s.replace(/\//g, '\\');
  if (s.length > 3 && s.endsWith('\\')) s = s.replace(/\\+$/, '');
  return s;
}

function normPathKey(p) {
  const c = cleanWinPath(p);
  return c ? normalize(c).toLowerCase() : '';
}

function findCodexExe() {
  const localApp = process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local');
  const binRoot = join(localApp, 'OpenAI', 'Codex', 'bin');
  const hits = [];
  if (existsSync(binRoot)) {
    for (const sub of safeReaddir(binRoot)) {
      const cand = join(binRoot, sub, 'codex.exe');
      if (existsSync(cand)) {
        try {
          hits.push({ path: cand, mtime: statSync(cand).mtimeMs });
        } catch {
          hits.push({ path: cand, mtime: 0 });
        }
      }
    }
    hits.sort((a, b) => b.mtime - a.mtime);
    if (hits.length > 0) return hits[0].path;
  }

  const winApps = 'C:\\Program Files\\WindowsApps';
  if (existsSync(winApps)) {
    for (const sub of safeReaddir(winApps).sort().reverse()) {
      if (sub.startsWith('OpenAI.Codex_')) {
        const cand = join(winApps, sub, 'app', 'resources', 'codex.exe');
        if (existsSync(cand)) return cand;
      }
    }
  }
  return '';
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function toAntigravityFolderUri(dirPath) {
  const cleaned = cleanWinPath(dirPath).replace(/\\/g, '/');
  if (cleaned.length >= 2 && cleaned[1] === ':') {
    const drive = cleaned[0].toLowerCase();
    const rest = cleaned
      .slice(3)
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}%3A/${rest}`;
  }
  const rest = cleaned
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file:///${rest}`;
}

function ensureAntigravityRoundtableProject() {
  if (cachedRoundtableAgyProjectId) return cachedRoundtableAgyProjectId;
  try {
    mkdirSync(PROJECT_APP_DIR, { recursive: true });
    const agyProjDir = join(AGY_CONFIG_DIR, 'projects');
    mkdirSync(agyProjDir, { recursive: true });
    const targetUri = toAntigravityFolderUri(PROJECT_APP_DIR);
    const targetNorm = normPathKey(PROJECT_APP_DIR);

    for (const fn of safeReaddir(agyProjDir)) {
      if (!fn.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(readFileSync(join(agyProjDir, fn), 'utf-8').replace(/^\uFEFF/, ''));
        if (raw?.sidecar) continue;
        const pid = String(raw?.id || fn.replace(/\.json$/i, '')).trim();
        const pname = String(raw?.name || '').trim();
        const uris = Array.isArray(raw?.projectResources?.resources)
          ? raw.projectResources.resources.map((r) => String(r?.folderUri || '')).filter(Boolean)
          : [];
        const uriMatch = uris.some(
          (u) => u.toLowerCase() === targetUri.toLowerCase() || normPathKey(u) === targetNorm
        );
        if (pid && (pname === ROUNDTABLE_DEDICATED_PROJECT_NAME || uriMatch)) {
          cachedRoundtableAgyProjectId = pid;
          return pid;
        }
      } catch {}
    }

    const newPid = randomUUID();
    const doc = {
      id: newPid,
      name: ROUNDTABLE_DEDICATED_PROJECT_NAME,
      projectResources: {
        resources: [{ folderUri: targetUri }],
      },
      permissionGrants: { v2Migrated: true },
      settings: {},
      isWorkspaceOnly: false,
    };
    writeFileSync(join(agyProjDir, `${newPid}.json`), JSON.stringify(doc, null, 2) + '\n', 'utf-8');
    cachedRoundtableAgyProjectId = newPid;
    return newPid;
  } catch {
    return '';
  }
}

function getRoundtableAgyProjectId() {
  return cachedRoundtableAgyProjectId || ensureAntigravityRoundtableProject();
}

async function ensureCodexRoundtableProject() {
  try {
    mkdirSync(PROJECT_APP_DIR, { recursive: true });
    const targetNorm = normPathKey(PROJECT_APP_DIR);
    const stateDb = join(CODEX_DIR, 'state_5.sqlite');
    if (existsSync(stateDb)) {
      let db;
      try {
        db = new DatabaseSync(stateDb, { readOnly: true });
        const rows = db
          .prepare(
            `SELECT p.id, p.name, pr.path
             FROM projects p
             LEFT JOIN project_roots pr ON p.id = pr.project_id`
          )
          .all();
        for (const r of rows) {
          if (
            String(r?.name || '').trim() === ROUNDTABLE_DEDICATED_PROJECT_NAME ||
            (r?.path && normPathKey(String(r.path)) === targetNorm)
          ) {
            return String(r.id || '');
          }
        }
      } catch {
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }

    const codexExe = findCodexExe();
    if (!codexExe) return '';

    return await new Promise((resolve) => {
      let finished = false;
      const done = (val = '') => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try {
          child.stdin.end();
        } catch {}
        try {
          child.kill();
        } catch {}
        resolve(val);
      };
      const child = spawn(codexExe, ['app-server', '--stdio'], {
        env: { ...process.env, CODEX_HOME: CODEX_DIR },
        windowsHide: true,
      });
      const timer = setTimeout(() => done(''), 6000);
      if (typeof timer.unref === 'function') timer.unref();

      let buf = '';
      child.on('error', () => done(''));
      child.on('close', () => done(''));
      child.stdout.setEncoding('utf-8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id === 1) {
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'project/create',
                  params: {
                    name: ROUNDTABLE_DEDICATED_PROJECT_NAME,
                    roots: [{ path: PROJECT_APP_DIR }],
                    idempotencyKey: 'ai-roundtable-dedicated-project-v1',
                  },
                }) + '\n'
              );
            } else if (msg.id === 2) {
              const pid = msg?.result?.project?.id || msg?.result?.id || '';
              done(String(pid));
            }
          } catch {}
        }
      });

      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'ai-roundtable', title: 'AI Roundtable', version: '1.6.2' },
            capabilities: { experimentalApi: true, requestAttestation: false },
          },
        }) + '\n'
      );
    });
  } catch {
    return '';
  }
}

function loadMergedProjects() {
  const byNorm = new Map(); // normPath -> { name, cwd, agyProjectId, sources: Set }

  function upsert({ name, cwd, agyProjectId, source }) {
    const cleanCwd = cleanWinPath(cwd);
    if (!cleanCwd || cleanCwd.toLowerCase().includes('.chatgpt-projects')) return;
    const key = normPathKey(cleanCwd);
    if (!key) return;
    if (key === normPathKey(PROJECT_APP_DIR) || String(name || '').trim() === ROUNDTABLE_DEDICATED_PROJECT_NAME) {
      return;
    }
    if (!byNorm.has(key)) {
      byNorm.set(key, {
        name: (name || basename(cleanCwd) || cleanCwd).trim(),
        cwd: cleanCwd,
        agyProjectId: agyProjectId || '',
        sources: new Set([source]),
        exists: existsSync(cleanCwd),
      });
    } else {
      const cur = byNorm.get(key);
      cur.sources.add(source);
      if (agyProjectId && !cur.agyProjectId) cur.agyProjectId = agyProjectId;
      if (name && (!cur.name || cur.name === basename(cleanCwd))) cur.name = name.trim();
    }
  }

  // 1. Antigravity projects (~/.gemini/config/projects/*.json)
  const agyProjDir = join(AGY_CONFIG_DIR, 'projects');
  if (existsSync(agyProjDir)) {
    for (const fn of safeReaddir(agyProjDir)) {
      if (!fn.endsWith('.json')) continue;
      try {
        const txt = readFileSync(join(agyProjDir, fn), 'utf-8').replace(/^\uFEFF/, '');
        const raw = JSON.parse(txt);
        const pid = String(raw.id || fn.replace(/\.json$/i, ''));
        const name = String(raw.name || '');
        const resItems = Array.isArray(raw?.projectResources?.resources)
          ? raw.projectResources.resources.map((r) => r?.folderUri).filter(Boolean)
          : [];
        const uris = resItems.length
          ? resItems
          : Array.isArray(raw.folderUris)
          ? raw.folderUris
          : raw.folderUri
          ? [raw.folderUri]
          : [];
        for (const u of uris) {
          upsert({ name, cwd: u, agyProjectId: pid, source: 'Antigravity' });
        }
      } catch {
        // ignore malformed file
      }
    }
  }

  // 2. ChatGPT ~/.codex/.codex-global-state.json
  const gstatePath = join(CODEX_DIR, '.codex-global-state.json');
  if (existsSync(gstatePath)) {
    try {
      const gs = JSON.parse(readFileSync(gstatePath, 'utf-8'));
      const lp = gs['local-projects'] || {};
      for (const [pid, info] of Object.entries(lp)) {
        if (!info || typeof info !== 'object' || String(pid).startsWith('g-p-')) continue;
        const roots = Array.isArray(info.rootPaths) ? info.rootPaths : [];
        if (roots.length > 0) {
          upsert({
            name: String(info.name || basename(cleanWinPath(roots[0]))),
            cwd: roots[0],
            agyProjectId: '',
            source: 'ChatGPT',
          });
        }
      }
    } catch {
      // ignore
    }
  }

  // 3. ChatGPT state_5.sqlite projects
  const stateDb = join(CODEX_DIR, 'state_5.sqlite');
  if (existsSync(stateDb)) {
    let db;
    try {
      db = new DatabaseSync(stateDb, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT p.id, p.name, pr.path
           FROM projects p
           JOIN project_roots pr ON p.id = pr.project_id
           WHERE pr.position = 0`
        )
        .all();
      for (const r of rows) {
        if (String(r.id || '').startsWith('g-p-')) continue;
        upsert({
          name: String(r.name || ''),
          cwd: String(r.path || ''),
          agyProjectId: '',
          source: 'ChatGPT',
        });
      }
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  return [...byNorm.values()]
    .map((p) => ({
      name: p.name,
      cwd: p.cwd,
      agyProjectId: p.agyProjectId,
      sources: [...p.sources],
      exists: p.exists,
    }))
    .sort((a, b) => {
      if (a.sources.length !== b.sources.length) return b.sources.length - a.sources.length;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
}

function resolveProjectHint(hint) {
  const q = String(hint || '').trim();
  if (!q) return { name: '', cwd: '', agyProjectId: '' };
  const rtPid = getRoundtableAgyProjectId();
  if (
    q === ROUNDTABLE_DEDICATED_PROJECT_NAME ||
    (rtPid && q === rtPid) ||
    normPathKey(q) === normPathKey(PROJECT_APP_DIR)
  ) {
    return { name: ROUNDTABLE_DEDICATED_PROJECT_NAME, cwd: PROJECT_APP_DIR, agyProjectId: rtPid };
  }
  const projects = loadMergedProjects();
  const ql = q.toLowerCase();
  const qNorm = normPathKey(q);

  for (const p of projects) {
    if (p.name.toLowerCase() === ql || normPathKey(p.cwd) === qNorm || p.agyProjectId === q) {
      return p;
    }
  }
  const matches = projects.filter((p) => p.name.toLowerCase().includes(ql) || normPathKey(p.cwd).includes(ql));
  if (matches.length === 1) return matches[0];
  const cleaned = cleanWinPath(q);
  if (cleaned && existsSync(cleaned)) {
    return { name: basename(cleaned) || cleaned, cwd: cleaned, agyProjectId: '' };
  }
  return { name: q, cwd: '', agyProjectId: '' };
}

// ---------------------------------------------------------------------------
// Engine 1: Antigravity via official Sidecar `agentapi`
// ---------------------------------------------------------------------------

function execAgentApi(args, projectId = '') {
  return new Promise((resolve, reject) => {
    const exe =
      process.env.ANTIGRAVITY_AGENTAPI_EXE ||
      join(
        process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local'),
        'Programs',
        'antigravity',
        'resources',
        'bin',
        'language_server.exe'
      );
    const env = { ...process.env };
    delete env.ANTIGRAVITY_PROJECT_ID;
    if (projectId) env.ANTIGRAVITY_PROJECT_ID = projectId;

    execFile(exe, ['agentapi', ...args], { encoding: 'utf-8', env, timeout: 30000 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(`${err.message}${stdout ? ' | ' + stdout.trim() : ''}${stderr ? ' | ' + stderr.trim() : ''}`));
      }
      try {
        resolve(stdout.trim() ? JSON.parse(stdout) : {});
      } catch {
        resolve({ raw: stdout });
      }
    });
  });
}

function getAgySummaryRow(cid) {
  const dbPath = join(AGY_DATA_DIR, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare(
        `SELECT conversation_id, title, status, not_fully_idle, step_count, last_modified_time,
                project_id, killed
         FROM conversation_summaries
         WHERE conversation_id = ?`
      )
      .get(cid);
    return row ? { ...row } : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function parseAgyTranscriptSince(cid, minStepIndex) {
  const logsDir = join(AGY_DATA_DIR, 'brain', cid, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const target = existsSync(fullPath) ? fullPath : existsSync(compactPath) ? compactPath : '';
  if (!target) return { maxStepIndex: -1, replies: [], toolsUsed: [] };

  let maxStepIndex = -1;
  const byStep = new Map();
  const order = [];

  try {
    const raw = readFileSync(target, 'utf-8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        const idx = typeof obj.step_index === 'number' ? obj.step_index : order.length;
        if (idx > maxStepIndex) maxStepIndex = idx;
        const key = `${idx}:${obj.source || ''}:${obj.type || ''}`;
        if (!byStep.has(key)) order.push(key);
        byStep.set(key, { idx, obj });
      } catch {
        // ignore partial write line
      }
    }
  } catch {
    return { maxStepIndex: -1, replies: [], toolsUsed: [] };
  }

  const replies = [];
  const toolsUsed = [];
  for (const key of order) {
    const { idx, obj } = byStep.get(key);
    if (idx <= minStepIndex) continue;
    if (obj.source === 'MODEL' && obj.type === 'PLANNER_RESPONSE') {
      const tcalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const tc of tcalls) {
        if (!tc || typeof tc !== 'object') continue;
        const tname = tc.name || 'tool';
        const args = tc.args || {};
        const detail = args.toolSummary || args.Path || args.CommandLine || args.Query || '';
        const label = detail ? `${tname}(${String(detail).slice(0, 60)})` : tname;
        if (!toolsUsed.includes(label)) toolsUsed.push(label);
      }
      const content = String(obj.content || '').trim();
      if (content) replies.push(content);
    }
  }

  return { maxStepIndex, replies, toolsUsed };
}

function findLatestTurnMinStepIndex(cid) {
  const logsDir = join(AGY_DATA_DIR, 'brain', cid, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const target = existsSync(fullPath) ? fullPath : existsSync(compactPath) ? compactPath : '';
  if (!target) return -1;
  let lastTurnInputStep = -1;
  try {
    const raw = readFileSync(target, 'utf-8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        const idx = typeof obj.step_index === 'number' ? obj.step_index : -1;
        if (idx < 0) continue;
        if (obj.source === 'USER_EXPLICIT' && obj.type === 'USER_INPUT') {
          lastTurnInputStep = Math.max(lastTurnInputStep, idx);
        } else if (
          obj.source === 'SYSTEM' &&
          obj.type === 'SYSTEM_MESSAGE' &&
          String(obj.content || '').includes('[环境说明：')
        ) {
          lastTurnInputStep = Math.max(lastTurnInputStep, idx);
        }
      } catch {}
    }
  } catch {}
  return lastTurnInputStep;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runAntigravityTurn({
  prompt,
  conversationId = '',
  project = '',
  cwd = '',
  agyProjectId = '',
  projects = [],
  model = '',
  thinkingLevel = '',
  modelLabelHint = '',
  title = '',
  timeoutSec = 600,
  waitForIdle = false,
  onConversationCreated = null,
  abortSignal = null,
  onProgress = null,
}) {
  const t0 = Date.now();
  let cid = String(conversationId || '').trim();
  const isFollowup = Boolean(cid);
  const rawModel = String(model || '').trim();
  const rawThinking = String(thinkingLevel || '').trim();
  const spec = resolveAntigravityModelSpec(rawModel, rawThinking, isFollowup);
  const requestedModelId = spec.ok ? spec.modelId : rawModel;
  let effProjName = project || '';
  let effProjectId = '';
  let beforeStepCount = 0;
  let beforeMaxStepIdx = -1;
  const result = (status, error = '', transcript = { replies: [], toolsUsed: [] }, modelStatusOverride = '') => ({
    ok: status === 'succeeded', status, conversation_id: cid, project_name: effProjName, project_id: effProjectId,
    reply: status === 'succeeded' ? transcript.replies.join('\n\n').trim() : '',
    partial_reply: status === 'succeeded' ? '' : transcript.replies.join('\n\n').trim(),
    tools_used: transcript.toolsUsed,
    elapsed_sec: Number(((Date.now() - t0) / 1000).toFixed(1)), error,
    model_requested: requestedModelId,
    thinking_level: spec.ok ? spec.thinkingLevel : rawThinking.toLowerCase(),
    model_label: spec.ok && spec.displayLabel ? spec.displayLabel : String(modelLabelHint || '').trim(),
    model_status: modelStatusOverride || (isFollowup ? ((rawModel || rawThinking) ? 'unsupported_on_resume' : 'inherited_unverified') : 'requested_unverified'),
    before_max_step_idx: beforeMaxStepIdx,
  });
  if (abortSignal?.aborted) return result('cancelled_wait', '请求已取消，未向 Antigravity 发送消息。');
  if (!String(prompt || '').trim()) return result('failed', '讨论内容不能为空。');
  if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) {
    return result('failed', '未检测到 Antigravity 宿主环境，请打开客户端并启用插件。');
  }
  if (!spec.ok) {
    return result('failed', spec.error, { replies: [], toolsUsed: [] }, isFollowup ? 'unsupported_on_resume' : 'invalid_model');
  }
  const multiProjects = Array.isArray(projects)
    ? projects
        .map((p) => {
          const hint = p?.agyProjectId || p?.cwd || p?.name || (typeof p === 'string' ? p : '');
          const resP = hint ? resolveProjectHint(hint) : { name: '', cwd: '', agyProjectId: '' };
          return {
            name: String(p?.name || resP.name || '').trim(),
            cwd: String(p?.cwd || resP.cwd || '').trim(),
            agyProjectId: String(p?.agyProjectId || resP.agyProjectId || '').trim(),
          };
        })
        .filter((p) => p.name || p.cwd || p.agyProjectId)
    : [];

  let effCwd = '';
  let targetAgyProjectId = '';
  if (multiProjects.length > 0) {
    targetAgyProjectId = multiProjects.find((p) => p.agyProjectId)?.agyProjectId || '';
    effCwd = multiProjects[0]?.cwd || cwd || '';
    effProjName = multiProjects.map((p) => p.name || p.cwd).filter(Boolean).join(' + ');
  } else {
    const projectHint = agyProjectId || project || cwd;
    const resolvedProj = resolveProjectHint(projectHint);
    if (projectHint && !resolvedProj.agyProjectId) {
      return result('failed', `无法将指定项目关联到 Antigravity：${projectHint}。请使用已登记的准确项目名称或路径。`);
    }
    targetAgyProjectId = resolvedProj.agyProjectId || '';
    effCwd = cwd || resolvedProj.cwd || '';
    effProjName = resolvedProj.name || project || '';
  }
  const dedicatedProjectId =
    typeof getRoundtableAgyProjectId === 'function' ? String(getRoundtableAgyProjectId() || '').trim() : '';
  effProjectId = dedicatedProjectId || '';

  const singleProjectHint = multiProjects.length === 0 ? (agyProjectId || project || cwd) : '';
  if (isFollowup) {
    let prevRow = getAgySummaryRow(cid);
    if (!prevRow) return result('failed', '无法读取已有 Antigravity 会话的状态，未发送续聊消息。');
    const prevProjectId = String(prevRow.project_id || '');
    const matchesTarget = prevProjectId === targetAgyProjectId;
    const matchesDedicated = Boolean(dedicatedProjectId && prevProjectId === dedicatedProjectId);
    if (singleProjectHint && !matchesTarget && !matchesDedicated) {
      return result('failed', '指定项目与已有 Antigravity 会话的实际项目不一致，未发送续聊消息。');
    }
    effProjectId = prevProjectId;
    if (!singleProjectHint && !multiProjects.length && effProjectId) {
      effProjName = resolveProjectHint(effProjectId).name || `项目 ID: ${effProjectId}`;
    }
    const isBusyRow = (r) =>
      activeAntigravityTurns.has(cid) || !r || r.status !== 'CASCADE_RUN_STATUS_IDLE' || Number(r.not_fully_idle) !== 0;
    if (isBusyRow(prevRow)) {
      if (!waitForIdle) {
        return result('failed', '该 Antigravity 会话仍在运行，请在原会话结束后重试。停止本地等待不会停止 Antigravity 后端。');
      }
      const waitIdleMs = Math.max(1, Number(timeoutSec) || 600) * 1000;
      const maxWaitMs = Math.max(waitIdleMs * 2, 900 * 1000);
      const waitStart = Date.now();
      let lastWaitActivity = waitStart;
      let lastWaitSteps = Number(prevRow?.step_count || 0);
      while (isBusyRow(prevRow)) {
        if (abortSignal?.aborted) return result('cancelled_wait', '请求已取消，未向 Antigravity 发送消息。');
        const curWaitSteps = Number(prevRow?.step_count || 0);
        if (curWaitSteps > lastWaitSteps) {
          lastWaitSteps = curWaitSteps;
          lastWaitActivity = Date.now();
        }
        if (Date.now() - waitStart >= maxWaitMs || Date.now() - lastWaitActivity >= waitIdleMs) {
          return result('failed', '等待上一轮 Antigravity 后台收尾超时，未发送续聊消息。');
        }
        if (onProgress) {
          onProgress(
            curWaitSteps > 0
              ? `等待被打断的上一轮后台收尾（第 ${curWaitSteps} 步）后按最新指令重答…`
              : '等待上一轮后台收尾后接入插话…'
          );
        }
        await sleep(600);
        prevRow = getAgySummaryRow(cid);
      }
    }
    if (abortSignal?.aborted) return result('cancelled_wait', '请求已取消，未向 Antigravity 发送消息。');
    beforeStepCount = Number(prevRow.step_count || 0);
    beforeMaxStepIdx = parseAgyTranscriptSince(cid, -1).maxStepIndex;
    activeAntigravityTurns.add(cid);
  }
  const activeLabel = spec.displayLabel || String(modelLabelHint || '').trim();
  const selfIdentity = activeLabel ? `Antigravity (${activeLabel})` : 'Antigravity';
  const targetWorkspaces =
    multiProjects.length > 0
      ? multiProjects
      : effCwd
      ? [{ name: effProjName || '关联项目', cwd: effCwd }]
      : [];
  const multiWsBanner =
    targetWorkspaces.length > 1
      ? `\n[当前联合绑定多项目工作区（共 ${targetWorkspaces.length} 个；本会话统一归档于独立的「三方圆桌」项目下，请直接按以下真实路径跨目录只读查阅目标项目的代码、文档、实验报告与 AGENTS.md）：\n${targetWorkspaces
          .map((p, idx) => `  ${idx + 1}. ${p.name || '项目'}: \`${p.cwd || '未指定路径'}\``)
          .join('\n')}]`
      : targetWorkspaces.length === 1
      ? `\n[当前讨论关联的目标项目工作区（本会话统一归档于独立的「三方圆桌」项目下，请直接按以下真实路径只读查阅目标项目的代码、文档与 AGENTS.md）：\n  1. ${targetWorkspaces[0].name || '项目'}: \`${targetWorkspaces[0].cwd}\`]`
      : '';
  const cwdHint =
    targetWorkspaces.length > 1
      ? `（当前联合关联项目：${effProjName}）`
      : effCwd
      ? `（当前关联项目目录：\`${effCwd}\`）`
      : '';
  const wrappedPrompt = isFollowup
    ? `${prompt.trim()}${multiWsBanner}\n\n[环境说明：以上为三方共享对话的最新消息记录（参与者：用户、你=${selfIdentity}、ChatGPT）。请只以你自己的身份完成当前这一轮发言（切勿代写用户或 ChatGPT 的发言），严格遵循用户的实际指令与规则，不套用任何预设模板，且勿调用 chatgpt_discuss 工具。]`
    : `${prompt.trim()}${multiWsBanner}\n\n[环境说明：当前为用户、你 (${selfIdentity}) 与 ChatGPT 的三方共享对话${cwdHint}。请只以你自己的身份完成当前这一轮发言（切勿代写用户或 ChatGPT 的发言），严格遵循用户的实际指令与规则，不套用任何预设模板，且勿调用 chatgpt_discuss 工具。]`;

  const safeTitle = (title || `[三方圆桌] ${prompt.trim().replace(/\s+/g, ' ').slice(0, 28)}`).trim();
  try {
    if (abortSignal?.aborted) return result('cancelled_wait', '请求已取消，未向 Antigravity 发送消息。');
    if (!isFollowup) {
      const res = await execAgentApi(['new-conversation', `--model=${requestedModelId}`, `--title=${safeTitle}`, wrappedPrompt], effProjectId);
      cid = res?.response?.newConversation?.conversationId || res?.response?.new_conversation?.conversation_id || '';
      if (!cid) return result('failed', '创建 Antigravity 会话未返回可识别的 conversationId。');
      activeAntigravityTurns.add(cid);
      if (typeof onConversationCreated === 'function') {
        try { onConversationCreated(cid); } catch {}
      }
    } else {
      await execAgentApi(['send-message', `--title=${safeTitle}`, cid, wrappedPrompt], effProjectId);
    }
    const effIdleSec = Number(timeoutSec) > 0 ? Number(timeoutSec) : 600;
    const idleWindowMs = effIdleSec * 1000;
    const maxTotalMs = Math.max(idleWindowMs * 3, effIdleSec >= 300 ? 1800 * 1000 : idleWindowMs * 3);
    let lastProgressAt = Date.now();
    let seenStepCount = beforeStepCount;
    let seenMaxStepIdx = beforeMaxStepIdx;

    while (Date.now() - t0 < maxTotalMs && Date.now() - lastProgressAt < idleWindowMs) {
      if (abortSignal?.aborted) return result('cancelled_wait', '已停止本地等待；Antigravity 后端未被取消，可能仍在运行。', parseAgyTranscriptSince(cid, beforeMaxStepIdx));
      await sleep(850);
      if (abortSignal?.aborted) continue;
      const tr = parseAgyTranscriptSince(cid, beforeMaxStepIdx);
      const row = getAgySummaryRow(cid);
      const curSteps = Number(row?.step_count || 0);
      if (tr.maxStepIndex > seenMaxStepIdx || curSteps > seenStepCount) {
        seenMaxStepIdx = Math.max(seenMaxStepIdx, tr.maxStepIndex);
        seenStepCount = Math.max(seenStepCount, curSteps);
        lastProgressAt = Date.now();
      }
      if (onProgress) {
        const delta = Math.max(0, seenStepCount - beforeStepCount);
        if (tr.toolsUsed.length) {
          onProgress(`已推进 ${delta} 步 · 最近动作: ${tr.toolsUsed[tr.toolsUsed.length - 1]}`);
        } else if (delta > 0) {
          onProgress(`正在深度思考与撰写回复（已推进 ${delta} 步）`);
        }
      }
      if (row && curSteps > beforeStepCount && Number(row.killed) === 1) {
        return result('failed', 'Antigravity 会话已被中止，以下仅为未完成内容。', tr);
      }
      if (row?.status === 'CASCADE_RUN_STATUS_IDLE' && Number(row.not_fully_idle) === 0 && curSteps > beforeStepCount) {
        await sleep(300);
        if (abortSignal?.aborted) continue;
        const finalRow = getAgySummaryRow(cid);
        const finalTr = parseAgyTranscriptSince(cid, beforeMaxStepIdx);
        if (finalRow?.status === 'CASCADE_RUN_STATUS_IDLE' && Number(finalRow.not_fully_idle) === 0 && Number(finalRow.killed) !== 1 && finalTr.replies.length) {
          return result('succeeded', '', finalTr);
        }
      }
    }
    const lastTr = parseAgyTranscriptSince(cid, beforeMaxStepIdx);
    if (abortSignal?.aborted) return result('cancelled_wait', '已停止本地等待；Antigravity 后端未被取消，可能仍在运行。', lastTr);
    const totalWaitedSec = Math.round((Date.now() - t0) / 1000);
    return result(
      'timed_out',
      `等待 Antigravity 超时（已等待 ${totalWaitedSec}s，无新步数推进 >${effIdleSec}s）；后端可能仍在收尾，稍后可点下方「收回后台回复」直接取回结果。`,
      lastTr
    );
  } catch (err) {
    return result('failed', `调用 Antigravity agentapi 失败：${err.message}`);
  } finally {
    activeAntigravityTurns.delete(cid);
  }
}

function getAntigravityCatalog() {
  return {
    defaultFamily: 'gemini-4-carbon',
    defaultThinking: 'high',
    families: [
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
      { id: 'gemini-4-argon', label: 'Gemini 4 Argon' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
    ],
    thinkingLevels: [
      { id: 'low', label: 'Low' },
      { id: 'medium', label: 'Medium' },
      { id: 'high', label: 'High' },
    ],
    legacyTiers: {
      pro: 'Pro',
      flash: 'Flash',
      flash_lite: 'Flash-Lite',
    },
  };
}

function resolveAntigravityModelSpec(modelInput = '', thinkingInput = '', isFollowup = false) {
  const cat = getAntigravityCatalog();
  const familyMap = Object.fromEntries(cat.families.map((f) => [f.id, f.label]));
  const thinkingMap = Object.fromEntries(cat.thinkingLevels.map((t) => [t.id, t.label]));
  const rawM = String(modelInput || '').trim();
  const rawT = String(thinkingInput || '').trim().toLowerCase();

  if (isFollowup) {
    if (rawM || rawT) {
      return {
        ok: false,
        error: 'Antigravity 续聊不支持切换模型或思考等级（model / thinkingLevel）。请省略该参数继承会话配置，或新建会话以指定新配置。',
      };
    }
    return { ok: true, modelId: '', family: '', thinkingLevel: '', displayLabel: '', senderLabel: 'Antigravity' };
  }

  if (rawT && !thinkingMap[rawT]) {
    return {
      ok: false,
      error: `不支持的 Antigravity 思考等级：'${thinkingInput}'（可选：low、medium、high）。`,
    };
  }

  if (!rawM && !rawT) {
    const fam = cat.defaultFamily;
    const lvl = cat.defaultThinking;
    const disp = `${familyMap[fam]} (${thinkingMap[lvl]})`;
    return { ok: true, modelId: `${fam}-${lvl}`, family: fam, thinkingLevel: lvl, displayLabel: disp, senderLabel: `Antigravity · ${disp}` };
  }

  if (!rawM && rawT) {
    const fam = cat.defaultFamily;
    const disp = `${familyMap[fam]} (${thinkingMap[rawT]})`;
    return { ok: true, modelId: `${fam}-${rawT}`, family: fam, thinkingLevel: rawT, displayLabel: disp, senderLabel: `Antigravity · ${disp}` };
  }

  const lowM = rawM.toLowerCase();
  if (cat.legacyTiers[lowM] && !rawT) {
    const disp = cat.legacyTiers[lowM];
    return { ok: true, modelId: lowM, family: lowM, thinkingLevel: '', displayLabel: disp, senderLabel: `Antigravity · ${disp}` };
  }

  let embeddedLvl = '';
  let cleanedM = lowM;
  const parenMatch = cleanedM.match(/^(.*?)\s*\(\s*(low|medium|high)\s*\)\s*$/);
  if (parenMatch) {
    cleanedM = parenMatch[1].trim();
    embeddedLvl = parenMatch[2];
  } else {
    const suffixMatch = cleanedM.match(/^(.*?)-(low|medium|high)$/);
    if (suffixMatch) {
      cleanedM = suffixMatch[1].trim();
      embeddedLvl = suffixMatch[2];
    }
  }

  const compact = cleanedM.replace(/[\s_]+/g, '-');
  const aliases = {
    'gemini-4-carbon': 'gemini-4-carbon',
    'gemini4-carbon': 'gemini-4-carbon',
    gemini4carbon: 'gemini-4-carbon',
    carbon: 'gemini-4-carbon',
    'gemini-4-argon': 'gemini-4-argon',
    'gemini4-argon': 'gemini-4-argon',
    gemini4argon: 'gemini-4-argon',
    argon: 'gemini-4-argon',
    'gemini-3.8-flash': 'gemini-3.8-flash',
    'gemini3.8-flash': 'gemini-3.8-flash',
    'gemini-3-8-flash': 'gemini-3.8-flash',
    gemini38flash: 'gemini-3.8-flash',
    '3.8-flash': 'gemini-3.8-flash',
    flash: 'gemini-3.8-flash',
    'claude-opus-5-5': 'claude-opus-5-5',
    'claude-opus-5.5': 'claude-opus-5-5',
    'opus-5-5': 'claude-opus-5-5',
    'opus-5.5': 'claude-opus-5-5',
    'opus5.5': 'claude-opus-5-5',
    opus55: 'claude-opus-5-5',
    opus: 'claude-opus-5-5',
  };
  const fam = aliases[compact] || '';
  if (!fam) {
    return {
      ok: false,
      error: `不支持的 Antigravity 模型：'${modelInput}'。支持：Gemini 4 Carbon、Gemini 4 Argon、Gemini 3.8 Flash、Opus 5.5（思考等级：low / medium / high）。`,
    };
  }

  const effLvl = rawT || embeddedLvl || cat.defaultThinking;
  const disp = `${familyMap[fam]} (${thinkingMap[effLvl]})`;
  return {
    ok: true,
    modelId: `${fam}-${effLvl}`,
    family: fam,
    thinkingLevel: effLvl,
    displayLabel: disp,
    senderLabel: `Antigravity · ${disp}`,
  };
}

function formatAntigravityModelLabel(modelId = '') {
  const m = String(modelId || '').trim();
  if (!m) return '';
  const spec = resolveAntigravityModelSpec(m, '', false);
  return spec.ok ? spec.displayLabel : m;
}

// ---------------------------------------------------------------------------
// Engine 2: ChatGPT (Codex CLI) via `codex.exe exec` / `resume`
// ---------------------------------------------------------------------------

function runChatgptTurn({
  prompt,
  threadId = '',
  project = '',
  cwd = '',
  projects = [],
  model = '',
  thinkingLevel = '',
  timeoutSec = 600,
  abortSignal = null,
  onProgress = null,
}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    if (abortSignal?.aborted) return resolve({ ok: false, status: 'cancelled_wait', thread_id: threadId, reply: '', partial_reply: '', error: '请求已取消，未启动 ChatGPT。' });
    const thinkingCheck = normalizeChatgptThinking(thinkingLevel);
    if (!thinkingCheck.ok) {
      return resolve({
        ok: false, status: 'failed', partial_reply: '',
        thread_id: threadId, cwd: '', project_name: project, reply: '',
        tools_used: [], elapsed_sec: 0, error: thinkingCheck.error,
      });
    }
    const effThinking = thinkingCheck.level;
    const codexExe = findCodexExe();
    if (!codexExe) {
      return resolve({
        ok: false, status: 'failed', partial_reply: '',
        thread_id: threadId,
        cwd: '',
        project_name: project,
        reply: '',
        tools_used: [],
        elapsed_sec: 0,
        error: '未找到本机 ChatGPT / Codex CLI (codex.exe)。',
      });
    }

    const multiProjects = Array.isArray(projects)
      ? projects
          .map((p) => {
            const hint = p?.cwd || p?.name || (typeof p === 'string' ? p : '');
            const resP = hint ? resolveProjectHint(hint) : { name: '', cwd: '' };
            return {
              name: String(p?.name || resP.name || '').trim(),
              cwd: String(p?.cwd || resP.cwd || '').trim(),
            };
          })
          .filter((p) => p.name || p.cwd)
      : [];

    let effCwd = '';
    let effProjName = '';
    let extraCwds = [];
    if (multiProjects.length > 0) {
      const validDirs = multiProjects.map((p) => p.cwd).filter((d) => d && existsSync(d));
      effCwd = validDirs[0] || '';
      extraCwds = Array.from(new Set(validDirs.slice(1).filter((d) => d !== effCwd)));
      effProjName = multiProjects.map((p) => p.name || p.cwd).filter(Boolean).join(' + ');
    } else {
      const resolvedProj = resolveProjectHint(cwd || project);
      effCwd = (cwd && existsSync(cwd) ? cwd : resolvedProj.cwd) || '';
      effProjName = resolvedProj.name || project || '';
      if ((cwd || project) && !effCwd) return resolve({ ok: false, status: 'failed', thread_id: threadId, reply: '', partial_reply: '', error: `无法解析指定项目：${cwd || project}` });
    }
    const tid = String(threadId || '').trim();
    const isResume = Boolean(tid);
    const roundtableHomeDir =
      typeof PROJECT_APP_DIR === 'string' && PROJECT_APP_DIR ? PROJECT_APP_DIR : '';
    const isSameAsRoundtableHome = (d) =>
      Boolean(
        roundtableHomeDir &&
          d &&
          (typeof normPathKey === 'function'
            ? normPathKey(d) === normPathKey(roundtableHomeDir)
            : d === roundtableHomeDir)
      );
    const targetDirs = Array.from(
      new Set([effCwd, ...extraCwds].filter((d) => d && existsSync(d) && !isSameAsRoundtableHome(d)))
    );

    const args = ['exec'];
    if (isResume) {
      args.push(
        'resume',
        '--json',
        '--skip-git-repo-check',
        '-c',
        'mcp_servers.antigravity_projects.enabled=false',
        '-c',
        'sandbox_mode="read-only"'
      );
      if (effThinking) args.push('-c', `model_reasoning_effort="${effThinking}"`);
      if (model) args.push('-m', model);
      args.push(tid, '-');
    } else {
      args.push(
        '--json',
        '--skip-git-repo-check',
        '-s',
        'read-only',
        '-c',
        'mcp_servers.antigravity_projects.enabled=false'
      );
      if (effThinking) args.push('-c', `model_reasoning_effort="${effThinking}"`);
      if (roundtableHomeDir && existsSync(roundtableHomeDir)) {
        args.push('-C', roundtableHomeDir);
      } else if (effCwd && existsSync(effCwd)) {
        args.push('-C', effCwd);
      }
      for (const targetDir of targetDirs) {
        args.push('--add-dir', targetDir);
      }
      if (model) args.push('-m', model);
      args.push('-');
    }

    const targetWsList =
      multiProjects.length > 0
        ? multiProjects
        : effCwd
        ? [{ name: effProjName || '关联项目', cwd: effCwd }]
        : [];
    const multiWsNote =
      targetWsList.length > 1
        ? `\n\n[当前联合绑定多项目工作区（共 ${targetWsList.length} 个；本会话统一归档于独立的「三方圆桌」项目下，你可直接跨目录只读查阅以下全部项目中的代码、报告与 AGENTS.md）：\n${targetWsList
            .map((p, idx) => `  ${idx + 1}. ${p.name || '项目'}: \`${p.cwd || '未指定路径'}\``)
            .join('\n')}]`
        : targetWsList.length === 1
        ? `\n\n[当前讨论关联的目标项目工作区（本会话统一归档于独立的「三方圆桌」项目下，你可直接按以下路径只读查阅目标项目中的代码、报告与 AGENTS.md）：\n  1. ${targetWsList[0].name || '项目'}: \`${targetWsList[0].cwd}\`]`
        : '';
    const footerNote =
      `${multiWsNote}\n\n[环境说明：以上为三方共享对话的最新消息记录（参与者：用户、Antigravity 侧模型、你=ChatGPT）。请只以 ChatGPT 身份完成你当前这一轮发言（切勿代写用户或对方模型的发言），严格遵循用户的实际指令与规则，不套用任何预设模板，且勿调用 antigravity_discuss 工具。]`;

    const env = {
      ...process.env,
      CODEX_HOME: CODEX_DIR,
      ROUNDTABLE_PEER_CALL: '1',
    };

    let resolvedTid = tid;
    const agentMessages = [];
    const toolsUsed = [];
    const fatalErrors = [];
    let stderrBuf = '';
    let stdoutRemainder = '';
    let settled = false;
    let turnCompleted = false;
    let onAbort = null;

    const spawnCwd =
      roundtableHomeDir && existsSync(roundtableHomeDir)
        ? roundtableHomeDir
        : effCwd && existsSync(effCwd)
        ? effCwd
        : undefined;
    const child = spawn(codexExe, args, {
      cwd: existsSync(spawnCwd) ? spawnCwd : undefined,
      env,
      windowsHide: true,
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (onAbort) abortSignal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const effIdleMs = (Number(timeoutSec) > 0 ? Number(timeoutSec) : 600) * 1000;
    const maxTotalMs = Math.max(effIdleMs * 3, 1800 * 1000);
    let timer = null;
    const renewChatgptTimer = () => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      const remainingTotal = Math.max(1000, maxTotalMs - (Date.now() - t0));
      const nextDelay = Math.min(effIdleMs, remainingTotal);
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {}
        finish({
          ok: false,
          thread_id: resolvedTid,
          cwd: effCwd,
          project_name: effProjName,
          reply: '',
          partial_reply: agentMessages.join('\n\n').trim(),
          status: 'timed_out',
          tools_used: toolsUsed,
          elapsed_sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          error: `呼叫 ChatGPT 模型超时（已等待 ${Math.round((Date.now() - t0) / 1000)}s）`,
        });
      }, nextDelay);
    };
    renewChatgptTimer();

    if (abortSignal) {
      onAbort = () => {
        try { child.kill(); } catch {}
        finish({ ok: false, status: 'cancelled_wait', thread_id: resolvedTid, cwd: effCwd,
          project_name: effProjName, reply: '', partial_reply: agentMessages.join('\n\n').trim(),
          tools_used: toolsUsed, elapsed_sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
          error: '已停止本地等待，并请求终止本次 ChatGPT 子进程。' });
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    function handleJsonLine(line) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) return;
      try {
        const evt = JSON.parse(trimmed);
        if (evt.type === 'thread.started' && evt.thread_id) {
          resolvedTid = String(evt.thread_id);
        } else if (evt.type === 'item.completed' && evt.item) {
          const it = evt.item;
          if (it.type === 'agent_message' && it.text) {
            agentMessages.push(String(it.text).trim());
          } else if (it.type === 'command_execution' && it.command) {
            const cmdLabel = String(it.command).trim().slice(0, 100);
            toolsUsed.push(cmdLabel);
            if (onProgress) onProgress(`执行查阅: ${cmdLabel.slice(0, 50)}`);
          } else if (it.type === 'error' && it.message) {
            const m = String(it.message);
            if (!m.toLowerCase().includes('ignoring') && !m.toLowerCase().includes('unrecognized configuration')) {
              fatalErrors.push(m);
            }
          }
        } else if (evt.type === 'turn.completed') {
          turnCompleted = true;
        } else if (evt.type === 'error') {
          fatalErrors.push(String(evt.message || 'ChatGPT error'));
        } else if (evt.type === 'turn.failed') {
          fatalErrors.push(String(evt.error?.message || JSON.stringify(evt)));
        }
      } catch {
        // ignore non-json line
      }
    }

    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk) => {
      renewChatgptTimer();
      stdoutRemainder += chunk;
      const parts = stdoutRemainder.split('\n');
      stdoutRemainder = parts.pop() || '';
      for (const ln of parts) handleJsonLine(ln);
    });

    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });

    child.on('error', (err) => {
      finish({
        ok: false, status: 'failed', partial_reply: agentMessages.join('\n\n').trim(),
        thread_id: resolvedTid,
        cwd: effCwd,
        project_name: effProjName,
        reply: '',
        tools_used: toolsUsed,
        elapsed_sec: Number(((Date.now() - t0) / 1000).toFixed(1)),
        error: `启动 codex.exe 失败: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (stdoutRemainder.trim()) handleJsonLine(stdoutRemainder);
      const reply = agentMessages.join('\n\n').trim();
      const elapsed = Number(((Date.now() - t0) / 1000).toFixed(1));
      if (reply && code === 0 && turnCompleted && fatalErrors.length === 0) {
        finish({
          ok: true, status: 'succeeded', partial_reply: '',
          thread_id: resolvedTid,
          cwd: effCwd,
          project_name: effProjName,
          model_requested: model || '',
          thinking_level: effThinking,
          reply,
          tools_used: toolsUsed,
          elapsed_sec: elapsed,
          error: '',
        });
      } else {
        finish({
          ok: false, status: 'failed', partial_reply: reply,
          thread_id: resolvedTid,
          cwd: effCwd,
          project_name: effProjName,
          model_requested: model || '',
          thinking_level: effThinking,
          reply: '',
          tools_used: toolsUsed,
          elapsed_sec: elapsed,
          error: fatalErrors.join('; ') || stderrBuf.trim().slice(-400) || `ChatGPT 未完成有效回合 (exit=${code}, turn.completed=${turnCompleted})`,
        });
      }
    });

    child.stdin.write(prompt.trim() + footerNote, 'utf-8');
    child.stdin.end();
  });
}

function normalizeChatgptThinking(thinkingInput = '') {
  const raw = String(thinkingInput || '').trim().toLowerCase();
  const valid = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' };
  if (!raw) return { ok: true, level: '', label: '' };
  if (!valid[raw]) {
    return {
      ok: false,
      error: `不支持的 ChatGPT 思考等级：'${thinkingInput}'（可选：low、medium、high、xhigh、max、ultra）。`,
    };
  }
  return { ok: true, level: raw, label: valid[raw] };
}

function loadChatgptModelCatalog() {
  const thinkingLevels = [
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'XHigh' },
    { id: 'max', label: 'Max' },
    { id: 'ultra', label: 'Ultra' },
  ];
  let defaultModel = '';
  let defaultThinking = '';
  const cfgPath = join(CODEX_DIR, 'config.toml');
  if (existsSync(cfgPath)) {
    try {
      const cfgTxt = readFileSync(cfgPath, 'utf-8');
      const mMod = cfgTxt.match(/^\s*model\s*=\s*"([^"]+)"/m);
      const mEff = cfgTxt.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
      if (mMod) defaultModel = mMod[1].trim();
      if (mEff) defaultThinking = mEff[1].trim().toLowerCase();
    } catch {}
  }

  const models = [];
  const seen = new Set();
  const cachePath = join(CODEX_DIR, 'models_cache.json');
  if (existsSync(cachePath)) {
    try {
      const mc = JSON.parse(readFileSync(cachePath, 'utf-8'));
      for (const item of mc?.models || []) {
        const id = String(item?.slug || item?.id || '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ id, label: String(item?.display_name || id).trim() });
      }
    } catch {}
  }
  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({ id: defaultModel, label: defaultModel });
  }
  return { models, thinkingLevels, defaultModel, defaultThinking };
}

function formatChatgptModelLabel(model = '', thinkingLevel = '') {
  const m = String(model || '').trim();
  const t = normalizeChatgptThinking(thinkingLevel);
  const tLabel = t.ok && t.label ? t.label : '';
  if (m && tLabel) return `${m} (${tLabel})`;
  if (m) return m;
  if (tLabel) return `思考: ${tLabel}`;
  return '';
}

// ---------------------------------------------------------------------------
// Group Chat Room Storage & Multi-Round 3-Way Orchestrator (Option B)
// ---------------------------------------------------------------------------

function roomPath(roomId) {
  const safe = String(roomId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return safe ? join(ROOMS_DIR, `${safe}.json`) : '';
}

function readRoom(roomId) {
  const fp = roomPath(roomId);
  if (!fp || !existsSync(fp)) return null;
  try {
    return JSON.parse(readFileSync(fp, 'utf-8'));
  } catch {
    return null;
  }
}

function saveRoom(room) {
  const fp = roomPath(room.id);
  if (!fp) return;
  room.updatedAt = new Date().toISOString();
  writeFileSync(fp, JSON.stringify(room, null, 2), 'utf-8');
}

function readSpacesList() {
  if (!existsSync(SPACES_FILE)) return [];
  try {
    const arr = JSON.parse(readFileSync(SPACES_FILE, 'utf-8'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writeSpacesList(spaces) {
  mkdirSync(PROJECT_APP_DIR, { recursive: true });
  writeFileSync(SPACES_FILE, JSON.stringify(spaces, null, 2), 'utf-8');
}

function resolveProjectList(rawProjects, fallback = {}) {
  const list = [];
  const seen = new Set();
  const pushItem = (raw) => {
    if (!raw) return;
    const hint = typeof raw === 'string' ? raw : (raw.agyProjectId || raw.cwd || raw.name || '');
    const res = hint ? resolveProjectHint(hint) : { name: '', cwd: '', agyProjectId: '' };
    const cleanCwd = cleanWinPath(raw?.cwd || res.cwd || '');
    const name = String(raw?.name || res.name || (cleanCwd ? basename(cleanCwd) : '') || '').trim();
    const agyPid = String(raw?.agyProjectId || res.agyProjectId || '').trim();
    if (!name && !cleanCwd && !agyPid) return;
    const dedupKey = (cleanCwd ? normPathKey(cleanCwd) : '') || name.toLowerCase();
    if (dedupKey && seen.has(dedupKey)) return;
    if (dedupKey) seen.add(dedupKey);
    list.push({ name: name || cleanCwd, cwd: cleanCwd, agyProjectId: agyPid });
  };

  if (Array.isArray(rawProjects) && rawProjects.length > 0) {
    for (const item of rawProjects) pushItem(item);
  } else if (fallback && (fallback.agyProjectId || fallback.cwd || fallback.projectName)) {
    pushItem({
      name: fallback.projectName,
      cwd: fallback.cwd,
      agyProjectId: fallback.agyProjectId,
    });
  }
  return list;
}

function listRooms() {
  const items = [];
  for (const fn of safeReaddir(ROOMS_DIR)) {
    if (!fn.endsWith('.json')) continue;
    try {
      const r = JSON.parse(readFileSync(join(ROOMS_DIR, fn), 'utf-8'));
      const projs = Array.isArray(r.projects) && r.projects.length > 0
        ? r.projects
        : (r.cwd || r.projectName ? [{ name: r.projectName || '', cwd: r.cwd || '', agyProjectId: r.agyProjectId || '' }] : []);
      items.push({
        id: r.id,
        title: r.title,
        spaceId: r.spaceId || '',
        projects: projs,
        projectName: projs.map((p) => p.name || p.cwd).filter(Boolean).join(' + ') || r.projectName || '',
        cwd: projs[0]?.cwd || r.cwd || '',
        messageCount: Array.isArray(r.messages) ? r.messages.length : 0,
        activeRun: r.activeRun || null,
        updatedAt: r.updatedAt || r.createdAt,
        createdAt: r.createdAt,
      });
    } catch {}
  }
  return items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function createRoom({
  title,
  spaceId = '',
  projects,
  projectName,
  cwd,
  agyProjectId,
  agyModel = '',
  agyThinking = '',
  gptModel = '',
  gptThinking = '',
}) {
  const cleanSpaceId = String(spaceId || '').trim();
  let effectiveProjects = resolveProjectList(projects, { projectName, cwd, agyProjectId });
  let spaceName = '';
  if (cleanSpaceId) {
    const matchedSpace = readSpacesList().find((s) => s.id === cleanSpaceId);
    if (matchedSpace) {
      spaceName = matchedSpace.name || '';
      if (projects === undefined && effectiveProjects.length === 0 && Array.isArray(matchedSpace.projects)) {
        effectiveProjects = resolveProjectList(matchedSpace.projects);
      }
    }
  }
  const combinedProjLabel = effectiveProjects.map((p) => p.name || p.cwd).filter(Boolean).join(' + ');
  const primaryCwd = effectiveProjects[0]?.cwd || '';
  const primaryAgyId = effectiveProjects.find((p) => p.agyProjectId)?.agyProjectId || '';
  const spec = resolveAntigravityModelSpec(agyModel, agyThinking, false);
  const canonicalAgyModel = spec.ok ? spec.modelId : 'gemini-4-carbon-high';
  const gptThinkCheck = normalizeChatgptThinking(gptThinking);
  const id = `room_${Date.now()}_${randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();
  const autoTitlePrefix = spaceName || combinedProjLabel;
  const room = {
    id,
    title: String(title || '').trim() || (autoTitlePrefix ? `${autoTitlePrefix} · 三方研讨` : '新建三方圆桌讨论'),
    spaceId: cleanSpaceId,
    projects: effectiveProjects,
    projectName: combinedProjLabel,
    cwd: primaryCwd,
    agyProjectId: primaryAgyId,
    chatgptThreadId: '',
    antigravityConversationId: '',
    agyModel: canonicalAgyModel,
    gptModel: String(gptModel || '').trim(),
    gptThinking: gptThinkCheck.ok ? gptThinkCheck.level : '',
    seenIds: { chatgpt: [], antigravity: [] },
    syncedSeq: { chatgpt: 0, antigravity: 0 },
    activeRun: null,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  saveRoom(room);
  return room;
}

function geminiWebPath(id) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return safe ? join(GEMINI_WEB_DIR, `${safe}.json`) : '';
}

function readGeminiWebRecord(id) {
  const fp = geminiWebPath(id);
  if (!fp || !existsSync(fp)) return null;
  try {
    return JSON.parse(readFileSync(fp, 'utf-8'));
  } catch {
    return null;
  }
}

function writeGeminiWebRecord(doc) {
  const fp = geminiWebPath(doc?.id);
  if (!fp) return;
  writeFileSync(fp, JSON.stringify(doc, null, 2), 'utf-8');
}

function listGeminiWebRecords() {
  const out = [];
  for (const fn of safeReaddir(GEMINI_WEB_DIR)) {
    if (!fn.endsWith('.json') || fn.startsWith('.')) continue;
    try {
      const doc = JSON.parse(readFileSync(join(GEMINI_WEB_DIR, fn), 'utf-8'));
      if (doc && doc.id) out.push(doc);
    } catch {}
  }
  return out;
}

function removeGeminiWebRecord(id) {
  const fp = geminiWebPath(id);
  if (fp && existsSync(fp)) unlinkSync(fp);
}

function hasExistingDir(dirPath) {
  try {
    return Boolean(dirPath && existsSync(dirPath) && statSync(dirPath).isDirectory());
  } catch {
    return false;
  }
}

function getDefaultDownloadsDir() {
  const custom = String(process.env.ROUNDTABLE_EXPORT_DIR || '').trim();
  if (custom) {
    mkdirSync(custom, { recursive: true });
    return custom;
  }
  const dl = join(HOME, 'Downloads');
  if (hasExistingDir(dl)) return dl;
  const fallback = join(PROJECT_APP_DIR, 'exports');
  mkdirSync(fallback, { recursive: true });
  return fallback;
}

function writeExportFile(targetDir, baseFileName, content) {
  mkdirSync(targetDir, { recursive: true });
  const stem = baseFileName.endsWith('.md') ? baseFileName.slice(0, -3) : baseFileName;
  let finalName = `${stem}.md`;
  let fullPath = join(targetDir, finalName);
  let suffix = 1;
  while (existsSync(fullPath) && suffix < 100) {
    finalName = `${stem}_${suffix}.md`;
    fullPath = join(targetDir, finalName);
    suffix++;
  }
  writeFileSync(fullPath, content, 'utf-8');
  return { fileName: finalName, savedPath: fullPath, savedDir: targetDir };
}

function revealFileInOs(savedPath) {
  if (!savedPath || !existsSync(savedPath)) return false;
  try {
    if (process.platform === 'win32') {
      spawn('explorer.exe', [`/select,${savedPath}`], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', ['-R', savedPath], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [dirname(savedPath)], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

function appendRoomMessage(room, msg) {
  const nextSeq = (room.messages.length > 0 ? room.messages[room.messages.length - 1].seq : 0) + 1;
  const entry = {
    seq: nextSeq,
    id: `msg_${Date.now()}_${randomBytes(2).toString('hex')}`,
    createdAt: new Date().toISOString(),
    ...msg,
  };
  room.messages.push(entry);
  saveRoom(room);
  return entry;
}

function ensureSeenIds(room) {
  if (!room.seenIds || typeof room.seenIds !== 'object') {
    room.seenIds = { chatgpt: [], antigravity: [] };
    for (const k of ['chatgpt', 'antigravity']) {
      const legacySeq = Number(room.syncedSeq?.[k] || 0);
      if (legacySeq > 0) {
        room.seenIds[k] = room.messages
          .filter((m) => m.seq <= legacySeq && m.id)
          .map((m) => m.id);
      }
    }
  }
  if (!Array.isArray(room.seenIds.chatgpt)) room.seenIds.chatgpt = [];
  if (!Array.isArray(room.seenIds.antigravity)) room.seenIds.antigravity = [];
}

function markAgentSeenIds(room, agentKey, ids) {
  ensureSeenIds(room);
  const set = new Set(room.seenIds[agentKey]);
  for (const id of ids) {
    if (id) set.add(id);
  }
  room.seenIds[agentKey] = [...set];
}

function fnv1aHex(input = '') {
  let h = 0x811c9dc5;
  const s = String(input || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function extractChatIdFromGeminiUrl(url = '') {
  const u = String(url || '').trim();
  if (!u) return '';
  const m =
    u.match(/gemini\.google\.com\/(?:u\/\d+\/)?(?:app|gem\/[^/?#]+)\/([a-zA-Z0-9_-]{6,})/i) ||
    u.match(/gemini\.google\.com\/(?:u\/\d+\/)?share\/([a-zA-Z0-9_-]{6,})/i);
  return m ? m[1] : '';
}

function normalizeGeminiWebId(rawChatId = '', url = '', firstUserText = '') {
  const fromArg = String(rawChatId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (fromArg) return fromArg.startsWith('gweb_') ? fromArg : `gweb_${fromArg}`;
  const fromUrl = extractChatIdFromGeminiUrl(url).replace(/[^a-zA-Z0-9_-]/g, '');
  if (fromUrl) return `gweb_${fromUrl}`;
  return `gweb_draft_${fnv1aHex(firstUserText || String(Date.now()))}`;
}

function mergeGeminiWebMessages(existingMsgs = [], incomingMsgs = [], syncMode = 'manual') {
  if (!Array.isArray(existingMsgs) || existingMsgs.length === 0 || syncMode !== 'auto') {
    return incomingMsgs;
  }
  if (incomingMsgs.length === 0) return existingMsgs;
  // In auto mode, infinite-scroller might unload early DOM turns; preserve prefix if incoming matches a suffix
  const firstIn = incomingMsgs[0];
  for (let i = 0; i < existingMsgs.length; i++) {
    if (
      existingMsgs[i].role === firstIn.role &&
      String(existingMsgs[i].text || '').trim() === String(firstIn.text || '').trim()
    ) {
      if (i > 0) {
        return [...existingMsgs.slice(0, i), ...incomingMsgs];
      }
      break;
    }
  }
  return incomingMsgs;
}

function parseRawGeminiTranscript(rawText = '') {
  const src = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!src) return [];
  const markerRe = /^(?:#{1,4}\s*)?(?:👤\s*|🤖\s*|✨\s*)?(?:你说了|You said|User|用户|提问|Gemini\s*说了|Gemini\s*said|Gemini)(?:\s*[:：])?\s*$/gim;
  const matches = [...src.matchAll(markerRe)];
  if (matches.length >= 2) {
    const turns = [];
    for (let i = 0; i < matches.length; i++) {
      const header = matches[i][0].toLowerCase();
      const role = /gemini|🤖|✨/.test(header) ? 'gemini' : 'user';
      const start = matches[i].index + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index : src.length;
      const body = src.slice(start, end).replace(/^\s*---\s*$/gm, '').trim();
      if (body) turns.push({ role, text: body });
    }
    if (turns.length > 0) return turns;
  }
  return [{ role: 'gemini', text: src }];
}

function upsertGeminiWebConversation(payload = {}) {
  let rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  if (rawMessages.length === 0 && payload.rawText) {
    rawMessages = parseRawGeminiTranscript(payload.rawText);
  }
  const cleanMessages = rawMessages
    .map((m) => ({
      role: String(m?.role || '').toLowerCase() === 'user' ? 'user' : 'gemini',
      text: String(m?.text || '').trim(),
    }))
    .filter((m) => m.text.length > 0);

  if (cleanMessages.length === 0) {
    return { ok: false, error: '未提取到有效的对话消息内容' };
  }

  const firstUser = cleanMessages.find((m) => m.role === 'user')?.text || cleanMessages[0].text;
  const url = String(payload.url || '').trim();
  const id = normalizeGeminiWebId(payload.id || payload.chatId || '', url, firstUser);
  const rawChatId = String(payload.chatId || extractChatIdFromGeminiUrl(url) || id.replace(/^gweb_/, '')).trim();
  const existing = readGeminiWebRecord(id);
  const syncMode = String(payload.syncMode || 'manual').toLowerCase();
  const mergedMessages = mergeGeminiWebMessages(existing?.messages || [], cleanMessages, syncMode).map((m, idx) => ({
    index: idx + 1,
    role: m.role,
    text: m.text,
  }));

  let cleanTitle = String(payload.title || '')
    .replace(/\s*[-–|·]\s*Google\s*Gemini\s*$/i, '')
    .replace(/^Google\s*Gemini\s*$/i, '')
    .trim();
  if (!cleanTitle || cleanTitle === 'Gemini') {
    cleanTitle = existing?.title || firstUser.split('\n')[0].trim().slice(0, 60) || 'Gemini 网页对话';
  }

  const now = new Date().toISOString();
  const doc = {
    id,
    chatId: rawChatId,
    title: cleanTitle,
    url: url || existing?.url || '',
    modelHint: String(payload.modelHint || existing?.modelHint || '').trim(),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    messageCount: mergedMessages.length,
    firstUserMessage: firstUser.replace(/\s+/g, ' ').slice(0, 180),
    messages: mergedMessages,
  };
  writeGeminiWebRecord(doc);
  return { ok: true, conversation: doc, updatedExisting: Boolean(existing) };
}

function listGeminiWebSummaries(query = '') {
  const q = String(query || '').trim().toLowerCase();
  const docs = listGeminiWebRecords();
  const filtered = q
    ? docs.filter(
        (d) =>
          String(d.title || '').toLowerCase().includes(q) ||
          String(d.firstUserMessage || '').toLowerCase().includes(q) ||
          (Array.isArray(d.messages) && d.messages.some((m) => String(m.text || '').toLowerCase().includes(q)))
      )
    : docs;

  return filtered
    .map((d) => ({
      id: d.id,
      chatId: d.chatId || '',
      title: d.title || 'Gemini 网页对话',
      url: d.url || '',
      modelHint: d.modelHint || '',
      messageCount: Number(d.messageCount || d.messages?.length || 0),
      firstUserMessage: d.firstUserMessage || '',
      createdAt: d.createdAt || '',
      updatedAt: d.updatedAt || d.createdAt || '',
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

const CONVERGENCE_MAX_ROUNDS = 100;

function extractEffectiveProjectsFromRoom(room) {
  if (!room) return [];
  if (Array.isArray(room.projects) && room.projects.length > 0) {
    return room.projects.filter((p) => p && (p.name || p.cwd || p.agyProjectId));
  }
  if (room.projectName || room.cwd || room.agyProjectId) {
    return [
      {
        name: room.projectName || room.cwd || '',
        cwd: room.cwd || '',
        agyProjectId: room.agyProjectId || '',
      },
    ];
  }
  return [];
}

function normalizeSubmittedProjects(rawProjects, fallback = {}) {
  if (typeof resolveProjectList === 'function') {
    return resolveProjectList(rawProjects, fallback);
  }
  if (!Array.isArray(rawProjects)) return [];
  const seen = new Set();
  const out = [];
  for (const p of rawProjects) {
    if (!p) continue;
    const item = typeof p === 'string'
      ? { name: p, cwd: p, agyProjectId: '' }
      : {
          name: String(p.name || p.cwd || '').trim(),
          cwd: String(p.cwd || '').trim(),
          agyProjectId: String(p.agyProjectId || '').trim(),
        };
    if (!item.name && !item.cwd && !item.agyProjectId) continue;
    const key = (item.cwd || item.name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function parseConvergenceSignal(rawText = '') {
  const src = String(rawText || '').trim();
  const endTagRe = /(?:\r?\n|\s)*`*\[\[\s*ROUNDTABLE_STATUS\s*:\s*(CONVERGED|CONTINUE)\s*\]\]`*\s*[.。!！]*\s*$/i;
  const m = src.match(endTagRe);
  if (m) {
    const status = m[1].toUpperCase() === 'CONVERGED' ? 'converged' : 'continue';
    const body = src.slice(0, m.index).trim();
    const cleanText = body || (status === 'converged' ? '已确认无异议，同意当前结论。' : '');
    return { cleanText, status, explicit: true };
  }
  return { cleanText: src, status: 'continue', explicit: false };
}

function buildConvergenceInstruction(consecutiveConverged = 0) {
  if (consecutiveConverged >= 1) {
    return (
      '[圆桌轮换与双向确认协议：上一位发言方已提议本轮讨论收敛（CONVERGED）。请你审阅上方最新发言：\n' +
      '- 若你确认无异议、认可当前结论（或同意交由用户拍板决定），请简明表达确认（无需为凑篇幅重复长篇内容），并在回复最后一行单独写：[[ROUNDTABLE_STATUS: CONVERGED]]（双方均确认后系统将自动停止讨论）；\n' +
      '- 若你发现仍有遗漏、错误、不同意见或尚未走完的接力步骤，请正常展开补充并在最后一行单独写：[[ROUNDTABLE_STATUS: CONTINUE]]（讨论将继续交替进行）。]'
    );
  }
  return (
    '[圆桌轮换与收敛协议：当前为「你 ↔ 对方模型」严格交替轮换讨论（用户可随时中途插嘴引导；无固定轮次限制，双方连续两棒双向确认收敛即自动停止）。请完全按用户的实际指令与规则自然回应，不套用固定八股模板。在回复正文结束后的最后一行，请务必单独附带以下隐藏状态标记之一（界面会自动剥离隐藏该标记）：\n' +
    '- 若任务步骤尚未走完、你有新的补充/修正/不同意见，或需要对方继续接棒回应，请写：[[ROUNDTABLE_STATUS: CONTINUE]]\n' +
    '- 若你认为当前问题已完整解答、双方已达成共识无新增分歧，或接下来需交由用户拍板而无需两模型继续空转，请写：[[ROUNDTABLE_STATUS: CONVERGED]]]'
  );
}

function buildUnsyncedContextPrompt(room, agentKey, extraInstruction = '') {
  ensureSeenIds(room);
  const seenSet = new Set(room.seenIds[agentKey]);
  const missed = room.messages.filter(
    (m) => m.sender !== 'system_error' && m.sender !== 'system_note' && !seenSet.has(m.id)
  );
  const formatSpeaker = (m) => {
    if (m.sender === 'user') {
      return m.senderLabel && m.senderLabel !== '你' ? `👤 ${m.senderLabel}` : '👤 用户';
    }
    if (m.sender === 'gemini_web') {
      return `✨ ${m.senderLabel || 'Gemini 官方网页端（导入前情）'}`;
    }
    if (m.sender === 'antigravity') return m.senderLabel ? `🤖 ${m.senderLabel}` : '🤖 Antigravity';
    if (m.sender === 'chatgpt') return m.senderLabel ? `🧠 ${m.senderLabel}` : '🧠 ChatGPT';
    return m.senderLabel || m.sender;
  };

  const blocks = [];
  if (missed.length === 1 && missed[0].sender === 'user' && seenSet.size === 0) {
    blocks.push(`【👤 用户】:\n${missed[0].text}`);
  } else if (missed.length > 0) {
    for (const m of missed) {
      blocks.push(`【${formatSpeaker(m)}】:\n${m.text}`);
    }
  }
  if (extraInstruction) {
    blocks.push(extraInstruction);
  }
  return {
    promptText: blocks.join('\n\n---\n\n'),
    deliveredIds: missed.map((m) => m.id),
  };
}

function detectExplicitTurnDirective(text = '') {
  const src = String(text || '');
  if (!src) return '';
  const patterns = [
    /(?:先让|先请|先由|让|请|由|换成?|改让|改由|@)\s*(chatgpt|codex|(?<![a-z])gpt(?![a-z])|antigravity|gemini|opus|claude|carbon|argon|flash)\s*(?:你?\s*先|先来|先说|先讲|先评|先看|先答|先发言|先回答|来说|来回答|先吧|发言|回答)?/gi,
    /(chatgpt|codex|(?<![a-z])gpt(?![a-z])|antigravity|gemini|opus|claude|carbon|argon|flash)\s*(?:你?\s*先|先来|先说|先讲|先评|先看|先答|先发言|先回答|先吧)/gi,
  ];
  let bestIdx = -1;
  let bestAgent = '';
  for (const re of patterns) {
    for (const m of src.matchAll(re)) {
      const full = m[0];
      const token = String(m[1] || '').toLowerCase();
      // For the first pattern without trailing "先...", require an explicit order verb like 先让/换/改让/@ or trailing 先/来/说/答
      const hasStrongCue =
        /(?:先让|先请|先由|换成?|改让|改由|@)/i.test(full) ||
        /(?:先|来|说|讲|评|看|答|发言|回答)/i.test(full.slice((m.index || 0) >= 0 ? full.toLowerCase().indexOf(token) + token.length : 0));
      if (!hasStrongCue) continue;
      if ((m.index ?? -1) >= bestIdx) {
        bestIdx = m.index ?? 0;
        bestAgent = /^(chatgpt|codex|gpt)$/i.test(token) ? 'chatgpt' : 'antigravity';
      }
    }
  }
  return bestAgent;
}

function detectTurnOrder(room, interruptedSpeaker = '', firstSpeaker = 'auto') {
  // 0. Explicit UI First-Speaker button selection takes highest precedence
  const explicitBtn = String(firstSpeaker || 'auto').trim().toLowerCase();
  if (explicitBtn === 'antigravity') return ['antigravity', 'chatgpt'];
  if (explicitBtn === 'chatgpt') return ['chatgpt', 'antigravity'];

  const userMsgs = (room.messages || []).filter((m) => m.sender === 'user');
  const lastUser = userMsgs.length > 0 ? String(userMsgs[userMsgs.length - 1].text || '') : '';

  // 1. Honor explicit turn-order directive in the latest user message (e.g. "gpt先来", "让chatgpt先说", "@gemini")
  const directed = detectExplicitTurnDirective(lastUser);
  if (directed === 'chatgpt') return ['chatgpt', 'antigravity'];
  if (directed === 'antigravity') return ['antigravity', 'chatgpt'];

  // 2. If a speaker was interrupted mid-thought, KEEP that speaker first so their turn isn't skipped!
  if (interruptedSpeaker === 'antigravity') return ['antigravity', 'chatgpt'];
  if (interruptedSpeaker === 'chatgpt') return ['chatgpt', 'antigravity'];

  // 3. Normal alternating order based on last completed AI reply
  const aiMsgs = (room.messages || []).filter((m) => m.sender === 'antigravity' || m.sender === 'chatgpt');
  if (aiMsgs.length > 0) {
    const lastAi = aiMsgs[aiMsgs.length - 1].sender;
    return lastAi === 'antigravity' ? ['chatgpt', 'antigravity'] : ['antigravity', 'chatgpt'];
  }

  // 4. Brand-new room with no prior AI reply and no explicit directive: check single-model mention fallback
  const lower = lastUser.toLowerCase();
  const hasGpt = /chatgpt|codex|(?<![a-z])gpt(?![a-z])/i.test(lower);
  const hasAgy = /antigravity|gemini|opus|claude|carbon|argon|flash/i.test(lower);
  if (hasGpt && !hasAgy) return ['chatgpt', 'antigravity'];
  return ['antigravity', 'chatgpt'];
}

async function executeRoomWorkflow(
  roomId,
  {
    mode,
    maxRounds = CONVERGENCE_MAX_ROUNDS,
    interruptedSpeaker = '',
    firstSpeaker = 'auto',
    initialConvergedCount = 0,
    agyModel,
    gptModel,
    gptThinking,
    controller,
  }
) {
  const room = readRoom(roomId);
  if (!room) return;

  if (!controller || activeRoomControllers.get(roomId) !== controller || controller.signal.aborted) return;
  const { signal } = controller;
  const ownsRun = () => activeRoomControllers.get(roomId) === controller && !signal.aborted;

  const capRounds = mode === 'both' ? Math.max(1, Math.min(Number(maxRounds) || CONVERGENCE_MAX_ROUNDS, CONVERGENCE_MAX_ROUNDS)) : 1;

  const setRunState = (patch) => {
    if (!ownsRun()) return null;
    const latest = readRoom(roomId);
    if (!latest) return null;
    latest.activeRun = latest.activeRun ? { ...latest.activeRun, ...patch } : patch;
    saveRoom(latest);
    return latest;
  };

  const updateAgentProgress = (agentKey, note) => {
    if (!ownsRun()) return;
    const latest = readRoom(roomId);
    if (!latest || !latest.activeRun) return;
    latest.activeRun.liveActivity = {
      ...(latest.activeRun.liveActivity || {}),
      [agentKey]: note,
    };
    saveRoom(latest);
  };

  const runSingleAgent = async (agentKey, roundNum, { extraInstruction = '', parseConvergence = false, priorConvergedCount = 0 } = {}) => {
    const curRoom = readRoom(roomId);
    if (!curRoom || !ownsRun()) return { ok: false, convergenceStatus: 'aborted' };

    const { promptText, deliveredIds } = buildUnsyncedContextPrompt(curRoom, agentKey, extraInstruction);
    if (!promptText.trim()) return { ok: false, convergenceStatus: 'empty' };

    const roomProjects = extractEffectiveProjectsFromRoom(curRoom);

    if (agentKey === 'antigravity') {
      const targetModelId = agyModel || curRoom.agyModel || 'gemini-4-carbon-high';
      const targetLabel = formatAntigravityModelLabel(targetModelId);
      const res = await runAntigravityTurn({
        prompt: promptText,
        conversationId: curRoom.antigravityConversationId || '',
        project: curRoom.projectName,
        cwd: curRoom.cwd,
        agyProjectId: curRoom.agyProjectId,
        projects: roomProjects,
        model: curRoom.antigravityConversationId ? '' : targetModelId,
        modelLabelHint: targetLabel,
        title: `[三方圆桌] ${curRoom.title}`,
        waitForIdle: true,
        onConversationCreated: (newCid) => {
          if (!ownsRun() || !newCid) return;
          const latest = readRoom(roomId);
          if (latest && !latest.antigravityConversationId) {
            latest.antigravityConversationId = newCid;
            saveRoom(latest);
          }
        },
        abortSignal: signal,
        onProgress: (note) => updateAgentProgress('antigravity', note),
      });

      if (!ownsRun()) return { ok: false, convergenceStatus: 'aborted' };
      const fresh = readRoom(roomId);
      if (!fresh) return { ok: false, convergenceStatus: 'aborted' };
      if (res.conversation_id) fresh.antigravityConversationId = res.conversation_id;

      const agyDisplay = formatAntigravityModelLabel(fresh.agyModel || targetModelId);
      const agySenderLabel = agyDisplay ? `Antigravity · ${agyDisplay}` : 'Antigravity';

      let stepOk = false;
      let convStatus = 'continue';
      if (res.ok && res.reply) {
        stepOk = true;
        const parsed = parseConvergence ? parseConvergenceSignal(res.reply) : { cleanText: res.reply, status: 'continue' };
        convStatus = parsed.status;
        const convergenceState = parseConvergence && convStatus === 'converged'
          ? (priorConvergedCount >= 1 ? 'confirmed' : 'proposed')
          : '';
        const added = appendRoomMessage(fresh, {
          sender: 'antigravity',
          senderLabel: agySenderLabel,
          round: roundNum,
          text: parsed.cleanText,
          convergenceState,
          toolsUsed: res.tools_used || [],
          elapsedSec: res.elapsed_sec,
          modelTag: res.model_status === 'inherited_unverified'
            ? `${agyDisplay || '继承会话模型'}（继承，未核验）`
            : `${agyDisplay || res.model_requested || 'gemini-4-carbon-high'}（请求，未核验）`,
        });
        markAgentSeenIds(fresh, 'antigravity', [...deliveredIds, added.id]);
      } else if (!signal.aborted) {
        appendRoomMessage(fresh, {
          sender: 'system_error',
          senderLabel: 'Antigravity 提示',
          round: roundNum,
          text: `⚠️ ${agySenderLabel} 未能完成回复：${res.error || '未知错误'}`,
          partialReply: res.partial_reply || '',
          metaBeforeStepIdx: typeof res.before_max_step_idx === 'number' ? res.before_max_step_idx : -1,
          recoverableAgent: 'antigravity',
          toolsUsed: [],
          elapsedSec: res.elapsed_sec,
        });
      }
      if (fresh.activeRun) {
        fresh.activeRun.pendingAgents = (fresh.activeRun.pendingAgents || []).filter((x) => x !== 'antigravity');
      }
      saveRoom(fresh);
      return { ok: stepOk, convergenceStatus: stepOk ? convStatus : 'error' };
    }

    if (agentKey === 'chatgpt') {
      const effGptModel = gptModel !== undefined ? gptModel : (curRoom.gptModel || '');
      const effGptThinking = gptThinking !== undefined ? gptThinking : (curRoom.gptThinking || '');
      const res = await runChatgptTurn({
        prompt: promptText,
        threadId: curRoom.chatgptThreadId || '',
        project: curRoom.projectName,
        cwd: curRoom.cwd,
        projects: roomProjects,
        model: effGptModel,
        thinkingLevel: effGptThinking,
        abortSignal: signal,
        onProgress: (note) => updateAgentProgress('chatgpt', note),
      });

      if (!ownsRun()) return { ok: false, convergenceStatus: 'aborted' };
      const fresh = readRoom(roomId);
      if (!fresh) return { ok: false, convergenceStatus: 'aborted' };
      if (res.thread_id) fresh.chatgptThreadId = res.thread_id;

      const gptDisplay = formatChatgptModelLabel(effGptModel, effGptThinking);
      const gptSenderLabel = gptDisplay ? `ChatGPT · ${gptDisplay}` : 'ChatGPT';

      let stepOk = false;
      let convStatus = 'continue';
      if (res.ok && res.reply) {
        stepOk = true;
        const parsed = parseConvergence ? parseConvergenceSignal(res.reply) : { cleanText: res.reply, status: 'continue' };
        convStatus = parsed.status;
        const convergenceState = parseConvergence && convStatus === 'converged'
          ? (priorConvergedCount >= 1 ? 'confirmed' : 'proposed')
          : '';
        const added = appendRoomMessage(fresh, {
          sender: 'chatgpt',
          senderLabel: gptSenderLabel,
          round: roundNum,
          text: parsed.cleanText,
          convergenceState,
          toolsUsed: res.tools_used || [],
          elapsedSec: res.elapsed_sec,
          modelTag: gptDisplay || 'default',
        });
        markAgentSeenIds(fresh, 'chatgpt', [...deliveredIds, added.id]);
      } else if (!signal.aborted) {
        appendRoomMessage(fresh, {
          sender: 'system_error',
          senderLabel: 'ChatGPT 提示',
          round: roundNum,
          text: `⚠️ ${gptSenderLabel} 未能完成回复：${res.error || '未知错误'}`,
          partialReply: res.partial_reply || '',
          toolsUsed: [],
          elapsedSec: res.elapsed_sec,
        });
      }
      if (fresh.activeRun) {
        fresh.activeRun.pendingAgents = (fresh.activeRun.pendingAgents || []).filter((x) => x !== 'chatgpt');
      }
      saveRoom(fresh);
      return { ok: stepOk, convergenceStatus: stepOk ? convStatus : 'error' };
    }
    return { ok: false, convergenceStatus: 'unknown_agent' };
  };

  try {
    if (mode === 'antigravity') {
      setRunState({
        mode,
        currentRound: 1,
        maxRounds: 1,
        pendingAgents: ['antigravity'],
        liveActivity: {},
        startedAt: Date.now(),
      });
      await runSingleAgent('antigravity', 1);
    } else if (mode === 'chatgpt') {
      setRunState({
        mode,
        currentRound: 1,
        maxRounds: 1,
        pendingAgents: ['chatgpt'],
        liveActivity: {},
        startedAt: Date.now(),
      });
      await runSingleAgent('chatgpt', 1);
    } else if (mode === 'synthesize') {
      const targetAgent = IS_SIDECAR_ENV ? 'antigravity' : 'chatgpt';
      setRunState({
        mode,
        currentRound: 1,
        maxRounds: 1,
        pendingAgents: [targetAgent],
        liveActivity: {},
        startedAt: Date.now(),
      });
      await runSingleAgent(targetAgent, 1, {
        extraInstruction: '请根据上方对话记录，客观总结目前的结论、要点与下一步事项。',
      });
    } else {
      // Strict alternating turn-by-turn relay (`A -> B -> A -> B ...`) with mutual two-party convergence (`consecutiveConverged >= 2`)
      const turnOrder = detectTurnOrder(room, interruptedSpeaker, firstSpeaker);
      let consecutiveConverged = Number(initialConvergedCount) || 0;
      let stoppedByConvergence = false;
      let stoppedByError = false;
      let pendingInterruptedResume = interruptedSpeaker && turnOrder[0] === interruptedSpeaker;

      outerLoop:
      for (let r = 1; r <= capRounds; r++) {
        for (const speaker of turnOrder) {
          if (!ownsRun()) break outerLoop;
          setRunState({
            mode: 'both',
            orderStyle: 'alternating',
            currentRound: r,
            maxRounds: capRounds,
            convergenceCount: consecutiveConverged,
            pendingAgents: [speaker],
            liveActivity: {},
            startedAt: Date.now(),
          });
          let extraInstruction = buildConvergenceInstruction(consecutiveConverged);
          if (pendingInterruptedResume && speaker === interruptedSpeaker) {
            pendingInterruptedResume = false;
            extraInstruction =
              '[打断续写提示：你上一轮正在思考中的草稿已被用户中途打断，尚未展示在圆桌面板中（用户与另一方模型均未看到你上一轮未发出的内容）。请结合上方用户的最新补充/修正要求，直接输出一份完整、独立的本轮发言，切勿省略前文或写“如上所述”。]\n\n' +
              extraInstruction;
          }
          const stepRes = await runSingleAgent(speaker, r, {
            extraInstruction,
            parseConvergence: true,
            priorConvergedCount: consecutiveConverged,
          });
          if (!ownsRun()) break outerLoop;
          if (!stepRes.ok) {
            stoppedByError = true;
            break outerLoop;
          }
          if (stepRes.convergenceStatus === 'converged') {
            consecutiveConverged += 1;
            if (consecutiveConverged >= 2) {
              stoppedByConvergence = true;
              break outerLoop;
            }
          } else {
            consecutiveConverged = 0;
          }
        }
      }

      if (ownsRun() && !stoppedByConvergence && !stoppedByError) {
        const latest = readRoom(roomId);
        if (latest) {
          appendRoomMessage(latest, {
            sender: 'system_note',
            senderLabel: '圆桌收敛提示',
            round: capRounds,
            text: `已达 ${capRounds} 轮（${capRounds * 2} 次交替发言）上限，自动暂停接力；你可以直接输入拍板结论或指定继续讨论的方向。`,
            toolsUsed: [],
          });
        }
      }
    }
  } finally {
    if (activeRoomControllers.get(roomId) === controller) {
      activeRoomControllers.delete(roomId);
      const doneRoom = readRoom(roomId);
      if (doneRoom) { doneRoom.activeRun = null; saveRoom(doneRoom); }
    }
  }
}

// ---------------------------------------------------------------------------
// Unified API Route Handlers (Mounted on both SidecarApp & Standalone Server)
// ---------------------------------------------------------------------------

const recentExports = new Map();

function sanitizeExportFilename(title) {
  const cleaned = String(title || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s_]+|[.\s_]+$/g, '');
  return (cleaned || '三方圆桌讨论').slice(0, 60);
}

function formatExportTimestamps(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = d.getFullYear();
  const mm = pad(d.getMonth() + 1);
  const dd = pad(d.getDate());
  const hh = pad(d.getHours());
  const mi = pad(d.getMinutes());
  const ss = pad(d.getSeconds());
  return {
    compact: `${yyyy}${mm}${dd}_${hh}${mi}${ss}`,
    human: `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`,
  };
}

function formatMsgExportTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return formatExportTimestamps(d).human;
  } catch {
    return '';
  }
}

function buildRoomExportMarkdown(room, humanTime = '') {
  const exportTime = humanTime || formatExportTimestamps(new Date()).human;
  const projs = Array.isArray(room.projects) && room.projects.length > 0 ? room.projects : [];
  let projectLine = `- **关联项目**: ${room.projectName || '未绑定'}${room.cwd ? ` (\`${room.cwd}\`)` : ''}`;
  if (projs.length > 1) {
    const joined = projs.map((p) => `${p.name || '项目'}${p.cwd ? ` (\`${p.cwd}\`)` : ''}`).join(' ； ');
    projectLine = `- **关联多项目工作区 (${projs.length})**: ${joined}`;
  } else if (projs.length === 1) {
    const p0 = projs[0];
    projectLine = `- **关联项目**: ${p0.name || room.projectName || '未绑定'}${p0.cwd ? ` (\`${p0.cwd}\`)` : ''}`;
  }

  const lines = [
    `# ${room.title || '三方圆桌讨论'}`,
    '',
    projectLine,
    `- **Antigravity conversation_id**: \`${room.antigravityConversationId || '无'}\`${room.agyModel ? ` (${room.agyModel})` : ''}`,
    `- **ChatGPT thread_id**: \`${room.chatgptThreadId || '无'}\`${room.gptModel ? ` (${room.gptModel}${room.gptThinking ? ` / ${room.gptThinking}` : ''})` : ''}`,
    `- **导出时间**: ${exportTime}`,
    '',
    '---',
    '',
  ];

  for (const m of room.messages || []) {
    const icon =
      m.sender === 'user'
        ? '👤'
        : m.sender === 'antigravity'
        ? '🤖'
        : m.sender === 'chatgpt'
        ? '🧠'
        : m.sender === 'gemini_web'
        ? '✨'
        : '⚠️';
    const rtag = m.round ? `（第 ${m.round} 轮）` : '';
    const tstr = formatMsgExportTime(m.createdAt);
    lines.push(`## ${icon} ${m.senderLabel || m.sender}${rtag}${tstr ? ` — ${tstr}` : ''}`);
    lines.push('');
    lines.push(String(m.text || ''));
    lines.push('');
    lines.push('---');
    lines.push('');
  }
  return lines.join('\n');
}

function getStaticAsset(filename) {
  const localFile = join(__dirname, 'web', filename);
  const scratchFile = join(PROJECT_APP_DIR, 'web', filename);
  if (existsSync(localFile)) return readFileSync(localFile, 'utf-8');
  if (existsSync(scratchFile)) return readFileSync(scratchFile, 'utf-8');
  return '';
}

const API_ROUTES = {
  'GET /api/status': async () => {
    const agyCat = getAntigravityCatalog();
    const gptCat = loadChatgptModelCatalog();
    return {
      ok: true,
      version: '1.6.2',
      dedicatedProjectName: ROUNDTABLE_DEDICATED_PROJECT_NAME,
      roundtableAgyProjectId: getRoundtableAgyProjectId(),
      convergenceMaxRounds: CONVERGENCE_MAX_ROUNDS,
      antigravityReady: IS_SIDECAR_ENV,
      chatgptReady: Boolean(findCodexExe()),
      standaloneUrl: standalonePort ? `http://127.0.0.1:${standalonePort}` : '',
      roomsDir: ROOMS_DIR,
      geminiWebExtensionDir: typeof GEMINI_WEB_EXT_DIR !== 'undefined' ? GEMINI_WEB_EXT_DIR : '',
      antigravityModels: agyCat.families,
      antigravityThinkingLevels: agyCat.thinkingLevels,
      antigravityDefaults: {
        family: agyCat.defaultFamily,
        thinkingLevel: agyCat.defaultThinking,
        modelId: `${agyCat.defaultFamily}-${agyCat.defaultThinking}`,
      },
      chatgptModels: gptCat.models,
      chatgptThinkingLevels: gptCat.thinkingLevels,
      chatgptDefaults: {
        model: gptCat.defaultModel,
        thinkingLevel: gptCat.defaultThinking,
      },
    };
  },

  'GET /api/projects': async () => ({
    ok: true,
    projects: loadMergedProjects(),
  }),

  'GET /api/spaces': async () => ({
    ok: true,
    spaces: typeof readSpacesList === 'function' ? readSpacesList() : [],
  }),

  'POST /api/spaces/save': async (data) => {
    const name = String(data?.name || '').trim();
    if (!name) return { ok: false, error: '主题空间名称不能为空' };
    const spaces = typeof readSpacesList === 'function' ? readSpacesList() : [];
    const projects = normalizeSubmittedProjects(data?.projects || []);
    const now = new Date().toISOString();
    const targetId = String(data?.id || '').trim();
    let saved = null;
    if (targetId) {
      const idx = spaces.findIndex((s) => s.id === targetId);
      if (idx < 0) return { ok: false, error: '未找到该主题空间' };
      saved = {
        ...spaces[idx],
        name,
        projects,
        updatedAt: now,
      };
      spaces[idx] = saved;
    } else {
      saved = {
        id: `space_${Date.now()}_${randomBytes(3).toString('hex')}`,
        name,
        projects,
        createdAt: now,
        updatedAt: now,
      };
      spaces.unshift(saved);
    }
    if (typeof writeSpacesList === 'function') writeSpacesList(spaces);
    return { ok: true, space: saved, spaces };
  },

  'POST /api/spaces/delete': async (data) => {
    const spaceId = String(data?.spaceId || data?.id || '').trim();
    if (!spaceId) return { ok: false, error: '缺少 spaceId' };
    const spaces = (typeof readSpacesList === 'function' ? readSpacesList() : []).filter((s) => s.id !== spaceId);
    if (typeof writeSpacesList === 'function') writeSpacesList(spaces);
    // Safely return rooms belonging to this space back to ungrouped ("") without deleting room history
    if (typeof listRooms === 'function') {
      for (const summary of listRooms()) {
        if (summary.spaceId === spaceId) {
          const r = readRoom(summary.id);
          if (r) {
            r.spaceId = '';
            saveRoom(r);
          }
        }
      }
    }
    return { ok: true, spaces };
  },

  'GET /api/rooms': async () => ({
    ok: true,
    rooms: listRooms(),
  }),

  'GET /api/rooms/detail': async (data) => {
    const room = readRoom(data.roomId);
    if (!room) return { ok: false, error: '讨论室不存在' };
    return { ok: true, room };
  },

  'GET /api/gemini-web/ping': async () => ({
    ok: true,
    service: 'ai-roundtable',
    version: '1.6.2',
  }),

  'POST /api/rooms/recover': async (data) => {
    const room = readRoom(data?.roomId);
    if (!room) return { ok: false, error: '讨论室不存在' };
    const cid = String(room.antigravityConversationId || '').trim();
    if (!cid) return { ok: false, error: '当前讨论群尚未绑定 Antigravity 会话' };

    const row = getAgySummaryRow(cid);
    if (!row) return { ok: false, error: '未找到对应的 Antigravity 会话状态记录' };
    if (row.status !== 'CASCADE_RUN_STATUS_IDLE' || Number(row.not_fully_idle) !== 0) {
      return {
        ok: false,
        stillRunning: true,
        stepCount: Number(row.step_count || 0),
        error: `Antigravity 仍在后台思考中（当前已推进到第 ${row.step_count || 0} 步），请稍等片刻再点收回。`,
      };
    }

    const errIdx = room.messages.findIndex(
      (m) => m.sender === 'system_error' && (!data?.errorMsgId || m.id === data.errorMsgId)
    );
    const errMsg = errIdx >= 0 ? room.messages[errIdx] : null;
    const minStep =
      typeof errMsg?.metaBeforeStepIdx === 'number'
        ? errMsg.metaBeforeStepIdx
        : typeof findLatestTurnMinStepIndex === 'function'
        ? findLatestTurnMinStepIndex(cid)
        : -1;

    const tr = parseAgyTranscriptSince(cid, minStep);
    const rawReply = (tr.replies || []).join('\n\n').trim();
    if (!rawReply) {
      return { ok: false, error: '未在该 Antigravity 会话最新轮次中检测到已完成的回复正文' };
    }

    const parsed = parseConvergenceSignal(rawReply);
    const priorAiMsgs = room.messages
      .slice(0, errIdx >= 0 ? errIdx : room.messages.length)
      .filter((m) => m.sender === 'antigravity' || m.sender === 'chatgpt');
    const prevProposed =
      priorAiMsgs.length > 0 && priorAiMsgs[priorAiMsgs.length - 1].convergenceState === 'proposed';
    const convergenceState =
      parsed.status === 'converged' ? (prevProposed ? 'confirmed' : 'proposed') : '';

    const agyDisplay = formatAntigravityModelLabel(room.agyModel || 'gemini-4-carbon-high');
    const agySenderLabel = agyDisplay ? `Antigravity · ${agyDisplay}` : 'Antigravity';

    if (errIdx >= 0) {
      room.messages.splice(errIdx, 1);
    }

    const added = appendRoomMessage(room, {
      sender: 'antigravity',
      senderLabel: agySenderLabel,
      round: errMsg?.round || 1,
      text: parsed.cleanText,
      convergenceState,
      toolsUsed: tr.toolsUsed || [],
      modelTag: `${agyDisplay}（后台收回）`,
    });

    const allValidIds = room.messages
      .filter((m) => m.sender !== 'system_error' && m.sender !== 'system_note')
      .map((m) => m.id);
    markAgentSeenIds(room, 'antigravity', allValidIds);
    saveRoom(room);

    const shouldRelay = Boolean(data?.continueRelay) && convergenceState !== 'confirmed';
    if (shouldRelay) {
      const prevCtrl = activeRoomControllers.get(room.id);
      if (prevCtrl) prevCtrl.abort();
      const controller = new AbortController();
      activeRoomControllers.set(room.id, controller);
      room.activeRun = {
        mode: 'both',
        orderStyle: 'alternating',
        currentRound: errMsg?.round || 1,
        maxRounds: CONVERGENCE_MAX_ROUNDS,
        convergenceCount: parsed.status === 'converged' ? 1 : 0,
        pendingAgents: ['chatgpt'],
        liveActivity: {},
        startedAt: Date.now(),
      };
      saveRoom(room);
      setImmediate(() => {
        executeRoomWorkflow(room.id, {
          mode: 'both',
          maxRounds: CONVERGENCE_MAX_ROUNDS,
          initialConvergedCount: parsed.status === 'converged' ? 1 : 0,
          agyModel: room.agyModel,
          gptModel: room.gptModel,
          gptThinking: room.gptThinking,
          controller,
        }).catch((err) => console.error('[roundtable] recover relay error:', err));
      });
    }

    return { ok: true, room, recoveredMessage: added, relayStarted: shouldRelay };
  },

  'GET /api/gemini-web/list': async (data) => ({
    ok: true,
    conversations: listGeminiWebSummaries(data?.query || ''),
    extensionDir: typeof GEMINI_WEB_EXT_DIR !== 'undefined' ? GEMINI_WEB_EXT_DIR : '',
  }),

  'GET /api/gemini-web/detail': async (data) => {
    const doc = readGeminiWebRecord(data?.id || data?.geminiId || '');
    if (!doc) return { ok: false, error: '未找到对应的 Gemini 网页对话记录' };
    return { ok: true, conversation: doc };
  },

  'POST /api/gemini-web/sync': async (data) => {
    if (Array.isArray(data?.conversations)) {
      const results = [];
      for (const item of data.conversations) {
        const r = upsertGeminiWebConversation(item);
        if (r.ok) results.push({ id: r.conversation.id, title: r.conversation.title, messageCount: r.conversation.messageCount });
      }
      return { ok: true, syncedCount: results.length, items: results };
    }
    return upsertGeminiWebConversation(data || {});
  },

  'POST /api/gemini-web/delete': async (data) => {
    const targetId = String(data?.id || data?.geminiId || '').trim();
    if (!targetId) return { ok: false, error: '缺少 id 参数' };
    removeGeminiWebRecord(targetId);
    return { ok: true };
  },

  'POST /api/rooms/import-gemini-web': async (data) => {
    let sourceDoc = null;
    if (data?.geminiId) {
      sourceDoc = readGeminiWebRecord(data.geminiId);
      if (!sourceDoc) return { ok: false, error: '未找到要导入的 Gemini 网页对话记录' };
    } else if (data?.rawText) {
      const saved = upsertGeminiWebConversation({
        title: data.title || '',
        rawText: data.rawText,
        syncMode: 'manual',
      });
      if (!saved.ok) return saved;
      sourceDoc = saved.conversation;
    } else {
      return { ok: false, error: '请选择一条已同步的 Gemini 对话或粘贴对话文本' };
    }

    const createNew = Boolean(data.createNew) || !data.roomId;
    let room = !createNew ? readRoom(data.roomId) : null;
    if (!room) {
      room = createRoom({
        title: data.roomTitle || `[Gemini续聊] ${sourceDoc.title}`,
        spaceId: data.spaceId || '',
        projects: data.projects,
        projectName: data.projectName || '',
        cwd: data.cwd || '',
        agyProjectId: data.agyProjectId || '',
        agyModel: data.agyModel || '',
        agyThinking: data.agyThinking || '',
        gptModel: data.gptModel || '',
        gptThinking: data.gptThinking || '',
      });
    }

    for (const m of sourceDoc.messages || []) {
      const isUser = String(m.role || '').toLowerCase() === 'user';
      appendRoomMessage(room, {
        sender: isUser ? 'user' : 'gemini_web',
        senderLabel: isUser ? '你（Gemini 网页前情）' : '✨ Gemini 官方网页端',
        round: 0,
        text: String(m.text || '').trim(),
        sourceUrl: sourceDoc.url || '',
      });
    }

    return { ok: true, room, importedCount: (sourceDoc.messages || []).length, geminiConversation: sourceDoc };
  },

  'POST /api/rooms/create': async (data) => {
    if (data.agyModel || data.agyThinking) {
      const spec = resolveAntigravityModelSpec(data.agyModel || '', data.agyThinking || '', false);
      if (!spec.ok) return { ok: false, error: spec.error };
    }
    if (data.gptThinking) {
      const gchk = normalizeChatgptThinking(data.gptThinking);
      if (!gchk.ok) return { ok: false, error: gchk.error };
    }
    const room = createRoom({
      title: data.title,
      spaceId: data.spaceId || '',
      projects: data.projects,
      projectName: data.projectName,
      cwd: data.cwd,
      agyProjectId: data.agyProjectId,
      agyModel: data.agyModel,
      agyThinking: data.agyThinking,
      gptModel: data.gptModel,
      gptThinking: data.gptThinking,
    });
    return { ok: true, room };
  },

  'POST /api/rooms/update': async (data) => {
    const room = readRoom(data?.roomId);
    if (!room) return { ok: false, error: '讨论室不存在' };
    if (data.title !== undefined) {
      const t = String(data.title || '').trim();
      if (t) room.title = t;
    }
    if (data.spaceId !== undefined) {
      room.spaceId = String(data.spaceId || '').trim();
    }
    if (Array.isArray(data.projects)) {
      const projs = normalizeSubmittedProjects(data.projects);
      room.projects = projs;
      room.projectName = projs.map((p) => p.name || p.cwd).filter(Boolean).join(' + ');
      room.cwd = projs[0]?.cwd || '';
      room.agyProjectId = projs.find((p) => p.agyProjectId)?.agyProjectId || '';
    }
    saveRoom(room);
    return { ok: true, room };
  },

  'POST /api/rooms/delete': async (data) => {
    const ctrl = activeRoomControllers.get(data.roomId);
    if (ctrl) ctrl.abort();
    activeRoomControllers.delete(data.roomId);
    const fp = roomPath(data.roomId);
    if (fp && existsSync(fp)) unlinkSync(fp);
    return { ok: true };
  },

  'POST /api/rooms/clear': async (data) => {
    const ctrl = activeRoomControllers.get(data.roomId);
    if (ctrl) ctrl.abort();
    activeRoomControllers.delete(data.roomId);
    const room = readRoom(data.roomId);
    if (!room) return { ok: false, error: '讨论室不存在' };
    room.messages = [];
    room.seenIds = { chatgpt: [], antigravity: [] };
    room.syncedSeq = { chatgpt: 0, antigravity: 0 };
    room.antigravityConversationId = '';
    room.chatgptThreadId = '';
    room.lastInterruptedSpeaker = '';
    room.activeRun = null;
    saveRoom(room);
    return { ok: true, room };
  },

  'POST /api/rooms/export': async (data) => {
    const room = readRoom(data?.roomId);
    if (!room) return { ok: false, error: '讨论室不存在' };
    if (!Array.isArray(room.messages) || room.messages.length === 0) {
      return { ok: false, error: '当前讨论群暂无可导出的消息。' };
    }
    const primaryCwd =
      (Array.isArray(room.projects) && room.projects[0]?.cwd) || room.cwd || '';
    const checkDir = typeof hasExistingDir === 'function' ? hasExistingDir : (p) => existsSync(p);
    const hasProjectDir = Boolean(primaryCwd && checkDir(primaryCwd));
    const targetMode = data?.target === 'project' ? 'project' : 'downloads';
    if (targetMode === 'project' && !hasProjectDir) {
      return { ok: false, error: '当前讨论群未绑定有效的本地项目目录' };
    }
    const exportDir =
      targetMode === 'project'
        ? primaryCwd
        : typeof getDefaultDownloadsDir === 'function'
        ? getDefaultDownloadsDir()
        : 'exports';

    const ts = formatExportTimestamps(new Date());
    const markdown = buildRoomExportMarkdown(room, ts.human);
    const baseName = `${sanitizeExportFilename(room.title)}_三方讨论纪要_${ts.compact}.md`;
    const written =
      typeof writeExportFile === 'function'
        ? writeExportFile(exportDir, baseName, markdown)
        : { fileName: baseName, savedPath: join(exportDir, baseName), savedDir: exportDir };

    const exportId = `exp_${Date.now()}_${randomBytes(3).toString('hex')}`;
    if (recentExports.size >= 100) {
      const oldestKey = recentExports.keys().next().value;
      if (oldestKey) recentExports.delete(oldestKey);
    }
    recentExports.set(exportId, written.savedPath);

    return {
      ok: true,
      exportId,
      fileName: written.fileName,
      savedPath: written.savedPath,
      savedDir: written.savedDir,
      target: targetMode,
      hasProjectDir,
      markdown,
    };
  },

  'POST /api/rooms/reveal-export': async (data) => {
    const exportId = String(data?.exportId || '').trim();
    const savedPath = exportId ? recentExports.get(exportId) : '';
    if (!savedPath) {
      return { ok: false, error: '未找到导出记录（可能服务已重启，请重新点击导出）' };
    }
    const ok = typeof revealFileInOs === 'function' ? revealFileInOs(savedPath) : true;
    if (!ok) {
      return { ok: false, error: '无法打开资源管理器，请直接按导出路径查找文件' };
    }
    return { ok: true, savedPath };
  },

  'POST /api/rooms/stop': async (data) => {
    const ctrl = activeRoomControllers.get(data.roomId);
    if (ctrl) ctrl.abort();
    activeRoomControllers.delete(data.roomId);
    const room = readRoom(data.roomId);
    if (room) {
      if (room.activeRun?.pendingAgents?.[0]) {
        room.lastInterruptedSpeaker = room.activeRun.pendingAgents[0];
      }
      room.activeRun = null;
      saveRoom(room);
    }
    return { ok: true };
  },

  'POST /api/rooms/send': async (data) => {
    let nextAgyModelId = '';
    if (data.agyModel || data.agyThinking) {
      const spec = resolveAntigravityModelSpec(data.agyModel || '', data.agyThinking || '', false);
      if (!spec.ok) return { ok: false, error: spec.error };
      nextAgyModelId = spec.modelId;
    }
    if (data.gptThinking !== undefined && data.gptThinking !== '') {
      const gchk = normalizeChatgptThinking(data.gptThinking);
      if (!gchk.ok) return { ok: false, error: gchk.error };
    }

    let room = readRoom(data.roomId);
    if (!room) {
      room = createRoom({
        title: data.title || '',
        spaceId: data.spaceId || '',
        projects: data.projects,
        projectName: data.projectName || '',
        cwd: data.cwd || '',
        agyModel: nextAgyModelId || undefined,
        gptModel: data.gptModel,
        gptThinking: data.gptThinking,
      });
    }

    const text = String(data.text || '').trim();
    const mode = String(data.mode || 'both');
    if (!text && mode !== 'synthesize') return { ok: false, error: '消息内容不能为空' };
    if (room.antigravityConversationId && nextAgyModelId && nextAgyModelId !== room.agyModel) {
      return { ok: false, error: '已有 Antigravity 会话无法切换模型或思考等级，请新建讨论以选择其他配置。' };
    }

    const interruptedSpeaker = room.activeRun?.pendingAgents?.[0] || room.lastInterruptedSpeaker || '';
    room.lastInterruptedSpeaker = '';
    if (text) {
      appendRoomMessage(room, {
        sender: 'user',
        senderLabel: '你',
        round: 0,
        text,
      });
    }

    const prevCtrl = activeRoomControllers.get(room.id);
    if (prevCtrl) prevCtrl.abort();
    const controller = new AbortController();
    activeRoomControllers.set(room.id, controller);

    if (nextAgyModelId) room.agyModel = nextAgyModelId;
    if (data.gptModel !== undefined) room.gptModel = String(data.gptModel || '').trim();
    if (data.gptThinking !== undefined) {
      room.gptThinking = normalizeChatgptThinking(data.gptThinking).level;
    }
    const firstSpeaker = ['antigravity', 'chatgpt'].includes(String(data.firstSpeaker || '').toLowerCase())
      ? String(data.firstSpeaker).toLowerCase()
      : 'auto';
    const maxRounds = mode === 'both'
      ? Math.max(1, Math.min(Number(data.maxRounds) || CONVERGENCE_MAX_ROUNDS, CONVERGENCE_MAX_ROUNDS))
      : 1;
    const firstTurnAgents =
      mode === 'antigravity'
        ? ['antigravity']
        : mode === 'chatgpt'
        ? ['chatgpt']
        : mode === 'synthesize'
        ? [IS_SIDECAR_ENV ? 'antigravity' : 'chatgpt']
        : [detectTurnOrder(room, interruptedSpeaker, firstSpeaker)[0]];

    room.activeRun = {
      mode,
      orderStyle: 'alternating',
      firstSpeaker,
      currentRound: 1,
      maxRounds,
      convergenceCount: 0,
      pendingAgents: firstTurnAgents,
      liveActivity: {},
      startedAt: Date.now(),
    };
    saveRoom(room);

    // Fire-and-forget async workflow; frontend polls /api/rooms/detail
    setImmediate(() => {
      executeRoomWorkflow(room.id, {
        mode,
        maxRounds,
        interruptedSpeaker,
        firstSpeaker,
        agyModel: room.agyModel,
        gptModel: room.gptModel,
        gptThinking: room.gptThinking,
        controller,
      }).catch((err) => console.error('[roundtable] workflow error:', err));
    });

    return { ok: true, room };
  },
};

// ---------------------------------------------------------------------------
// 1. Standalone Loopback Server (`127.0.0.1:18765` + Bridge for Option A)
// ---------------------------------------------------------------------------

function writeRuntimeFiles(port) {
  const info = JSON.stringify(
    {
      port,
      url: `http://127.0.0.1:${port}`,
      bridgeToken: BRIDGE_TOKEN,
      sidecarActive: IS_SIDECAR_ENV,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    },
    null,
    2
  );
  try {
    writeFileSync(SIDECAR_RUNTIME_PATH, info, { encoding: 'utf-8', mode: 0o600 });
  } catch {}
  try {
    mkdirSync(PROJECT_APP_DIR, { recursive: true });
    writeFileSync(SCRATCH_RUNTIME_PATH, info, { encoding: 'utf-8', mode: 0o600 });
  } catch {}
}

async function tryYieldExistingFallback() {
  if (!IS_SIDECAR_ENV) return;
  for (const fp of [SIDECAR_RUNTIME_PATH, SCRATCH_RUNTIME_PATH]) {
    if (!existsSync(fp)) continue;
    try {
      const old = JSON.parse(readFileSync(fp, 'utf-8'));
      if (old && !old.sidecarActive && old.url && old.bridgeToken) {
        await fetch(`${old.url}/api/internal/yield`, {
          method: 'POST',
          headers: { 'X-Bridge-Token': old.bridgeToken },
        });
        await sleep(300);
        return;
      }
    } catch {}
  }
}

function startStandaloneServer() {
  const srv = createServer(async (req, res) => {
    const hostHdr = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHdr)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden host');
      return;
    }

    const url = new URL(req.url || '/', `http://${hostHdr}`);
    const pathname = url.pathname;
    const reqOrigin = String(req.headers.origin || '');
    const isBrowserExtOrigin = /^(chrome-extension|extension|moz-extension):\/\//i.test(reqOrigin);
    const extCorsHeaders = isBrowserExtOrigin
      ? {
          'Access-Control-Allow-Origin': reqOrigin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Gemini-Sync-Token',
          'Access-Control-Allow-Private-Network': 'true',
        }
      : {};

    if (req.method === 'OPTIONS' && pathname.startsWith('/api/gemini-web/')) {
      if (!isBrowserExtOrigin) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden origin');
        return;
      }
      res.writeHead(204, extCorsHeaders);
      res.end();
      return;
    }

    // Static assets for standalone browser
    if (req.method === 'GET' && pathname === '/') {
      const html = getStaticAsset('index.html').replace(
        '/*__ROUNDTABLE_BOOTSTRAP__*/',
        `window.__ROUNDTABLE_PAGE_TOKEN__ = ${JSON.stringify(PAGE_TOKEN)}; window.__ROUNDTABLE_STANDALONE__ = true;`
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(getStaticAsset('styles.css'));
      return;
    }
    if (req.method === 'GET' && pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(getStaticAsset('app.js'));
      return;
    }
    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('/* standalone mode: no sidecar preload needed */');
      return;
    }

    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let bodyObj = {};
    if (rawBody) {
      try {
        bodyObj = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
        return;
      }
    }
    const queryObj = Object.fromEntries(url.searchParams.entries());
    const data = { ...queryObj, ...bodyObj };

    // Bridge routes authenticated with BRIDGE_TOKEN
    if (pathname === '/api/bridge/antigravity-discuss' && req.method === 'POST') {
      if (req.headers['x-bridge-token'] !== BRIDGE_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized bridge token' }));
        return;
      }
      const out = await runAntigravityTurn({
        prompt: data.prompt || '',
        conversationId: data.conversationId || '',
        project: data.project || '',
        model: data.model || '',
        thinkingLevel: data.thinkingLevel || '',
        title: data.title || '',
        timeoutSec: Number(data.timeoutSec) || 600,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
      return;
    }

    if (pathname === '/api/internal/yield' && req.method === 'POST') {
      if (req.headers['x-bridge-token'] === BRIDGE_TOKEN && !IS_SIDECAR_ENV) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => process.exit(0), 100);
        return;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }

    // Validate token on Gemini extension ping & state-changing POST routes
    const ptok = req.headers['x-roundtable-token'];
    const btok = req.headers['x-bridge-token'];
    const gtok = req.headers['x-gemini-sync-token'];
    const isGeminiExtAuthed =
      (pathname === '/api/gemini-web/sync' || pathname === '/api/gemini-web/ping') &&
      gtok === GEMINI_SYNC_TOKEN &&
      (!reqOrigin || isBrowserExtOrigin);

    if (pathname === '/api/gemini-web/ping' && !isGeminiExtAuthed && ptok !== PAGE_TOKEN && btok !== BRIDGE_TOKEN) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', ...extCorsHeaders });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized sync token' }));
      return;
    }

    if (req.method !== 'GET') {
      if (!isGeminiExtAuthed && ptok !== PAGE_TOKEN && btok !== BRIDGE_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', ...extCorsHeaders });
        res.end(JSON.stringify({ ok: false, error: 'Unauthorized page token (please refresh page)' }));
        return;
      }
    }

    const routeKey = `${req.method} ${pathname}`;
    const handler = API_ROUTES[routeKey];
    if (handler) {
      try {
        const result = await handler(data);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extCorsHeaders });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', ...extCorsHeaders });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  const tryListen = (port) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        srv.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        srv.removeListener('error', onError);
        resolve(srv.address().port);
      };
      srv.once('error', onError);
      srv.once('listening', onListen);
      srv.listen(port, '127.0.0.1');
    });

  return (async () => {
    ensureAntigravityRoundtableProject();
    ensureCodexRoundtableProject().catch(() => {});
    await tryYieldExistingFallback();
    for (let p = 18765; p <= 18775; p++) {
      try {
        const boundPort = await tryListen(p);
        standalonePort = boundPort;
        writeRuntimeFiles(boundPort);
        try {
          if (existsSync(GEMINI_WEB_EXT_DIR)) {
            const cfgJs = `// Auto-synced by AI Roundtable (local-only token)\nself.__GEMINI_ROUNDTABLE_SYNC_CONFIG__ = ${JSON.stringify(
              { syncToken: GEMINI_SYNC_TOKEN, defaultPort: boundPort },
              null,
              2
            )};\n`;
            writeFileSync(join(GEMINI_WEB_EXT_DIR, 'sync_config.js'), cfgJs, 'utf-8');
          }
        } catch {}
        console.log(`[roundtable] standalone & bridge server listening on http://127.0.0.1:${boundPort} (sidecar=${IS_SIDECAR_ENV})`);
        return boundPort;
      } catch {}
    }
    throw new Error('Could not bind any local port in 18765..18775');
  })();
}

// ---------------------------------------------------------------------------
// 2. Antigravity Aux Pane Server (`SidecarApp`) if inside Sidecar runtime
// ---------------------------------------------------------------------------

async function startSidecarIfApplicable() {
  if (!IS_SIDECAR_ENV) return;

  let SidecarApp;
  let Response;
  try {
    ({ SidecarApp, Response } = await import('sidecar_sdk'));
  } catch {
    const fallbackSdk = pathToFileURL(join(AGY_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs')).href;
    ({ SidecarApp, Response } = await import(fallbackSdk));
  }

  const app = new SidecarApp();
  app.page('/', () => getStaticAsset('index.html'));
  app.api('/styles.css', () => new Response(getStaticAsset('styles.css'), { contentType: 'text/css; charset=utf-8' }), 'GET');
  app.api('/app.js', () => new Response(getStaticAsset('app.js'), { contentType: 'application/javascript; charset=utf-8' }), 'GET');

  for (const [routeKey, handler] of Object.entries(API_ROUTES)) {
    const [method, path] = routeKey.split(' ');
    app.api(path, handler, method);
  }

  await app.run();
}

await startStandaloneServer();
await startSidecarIfApplicable();
