import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import vm from 'node:vm';

// Extract declarations only: importing main.mjs would start the real sidecar.
const source = readFileSync(process.env.ROUNDTABLE_TEST_SOURCE || new URL('../sidecars/roundtable/main.mjs', import.meta.url), 'utf8');
function declaration(start, end) {
  return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
}
function geminiHarness(overrides = {}) {
  let now = 0;
  const calls = [];
  const ctx = vm.createContext({
    process: { env: { ANTIGRAVITY_LS_ADDRESS: 'mock', ANTIGRAVITY_CSRF_TOKEN: 'mock' } },
    Date: { now: () => now },
    resolveProjectHint: () => ({ name: '', cwd: '', agyProjectId: '' }),
    execAgentApi: async (args) => { calls.push(args); return { response: { newConversation: { conversationId: 'test-cid' } } }; },
    getAgySummaryRow: () => ({ step_count: 2, status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1 }),
    parseAgyTranscriptSince: () => ({ maxStepIndex: 2, replies: ['Checking files...'], toolsUsed: [] }),
    sleep: async (ms) => { now += ms; },
    activeAntigravityTurns: new Set(),
    ...overrides,
  });
  vm.runInContext(declaration('async function runAntigravityTurn(', '// Engine 2:'), ctx);
  return { ctx, calls };
}

test('Gemini timeout retains partial text but cannot report success', async () => {
  const { ctx } = geminiHarness();
  const out = await ctx.runAntigravityTurn({ prompt: 'Review', timeoutSec: 1 });
  assert.equal(out.ok, false);
  assert.equal(out.reply, '');
  assert.equal(out.partial_reply, 'Checking files...');
  assert.equal(out.status, 'timed_out');
});

test('Gemini pre-cancelled request never starts a conversation', async () => {
  const controller = new AbortController(); controller.abort();
  const { ctx, calls } = geminiHarness();
  const out = await ctx.runAntigravityTurn({ prompt: 'Review', abortSignal: controller.signal });
  assert.equal(out.ok, false);
  assert.equal(calls.length, 0);
});

test('Gemini explicit unresolved project is rejected before submission', async () => {
  const { ctx, calls } = geminiHarness({ resolveProjectHint: () => ({ name: 'missing', cwd: '', agyProjectId: '' }) });
  const out = await ctx.runAntigravityTurn({ prompt: 'Review', project: 'missing', timeoutSec: 1 });
  assert.equal(out.ok, false);
  assert.equal(calls.length, 0);
});

test('An unspecified project does not inherit the sidecar project environment', async () => {
  let project;
  const ctx = vm.createContext({
    process: { env: { ANTIGRAVITY_AGENTAPI_EXE: 'mock', ANTIGRAVITY_PROJECT_ID: 'wrong-project' } },
    execFile: (_exe, _args, options, callback) => { project = options.env.ANTIGRAVITY_PROJECT_ID; callback(null, '{}', ''); },
  });
  vm.runInContext(declaration('function execAgentApi(', 'function getAgySummaryRow('), ctx);
  await ctx.execAgentApi(['new-conversation'], '');
  assert.equal(project, undefined);
});

function chatgptHarness(events, exitCode = 0) {
  let launches = 0;
  const spawnCalls = [];
  const ctx = vm.createContext({
    process: { env: {} }, CODEX_DIR: 'mock', PROJECT_APP_DIR: 'mock',
    findCodexExe: () => 'mock', resolveProjectHint: () => ({ name: '', cwd: '' }), existsSync: () => true,
    join: (...parts) => parts.join('/'),
    setTimeout, clearTimeout,
    spawn: (_exe, args) => {
      launches++;
      spawnCalls.push(args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
      child.kill = () => {};
      child.stdin = { write() {}, end() { queueMicrotask(() => {
        child.stdout.emit('data', events.map((e) => JSON.stringify(e)).join('\n') + '\n');
        child.emit('close', exitCode);
      }); } };
      return child;
    },
  });
  vm.runInContext(declaration('function runChatgptTurn(', '// Group Chat Room Storage'), ctx);
  return { ctx, launches: () => launches, spawnCalls };
}
const partial = { type: 'item.completed', item: { type: 'agent_message', text: 'I will inspect...' } };
test('ChatGPT failed turn with preliminary text is a failure', async () => {
  const { ctx } = chatgptHarness([partial, { type: 'turn.failed', error: { message: 'connection failed' } }], 1);
  const out = await ctx.runChatgptTurn({ prompt: 'Review' });
  assert.equal(out.ok, false); assert.equal(out.reply, ''); assert.equal(out.partial_reply, partial.item.text);
});
test('ChatGPT success requires turn.completed in addition to exit zero', async () => {
  const { ctx } = chatgptHarness([partial]);
  assert.equal((await ctx.runChatgptTurn({ prompt: 'Review' })).ok, false);
});
test('ChatGPT complete successful turn preserves reply', async () => {
  const { ctx } = chatgptHarness([partial, { type: 'turn.completed' }]);
  const out = await ctx.runChatgptTurn({ prompt: 'Review' });
  assert.equal(out.ok, true); assert.equal(out.reply, partial.item.text);
});
test('ChatGPT pre-cancelled request never spawns a child', async () => {
  const controller = new AbortController(); controller.abort();
  const { ctx, launches } = chatgptHarness([partial, { type: 'turn.completed' }]);
  await ctx.runChatgptTurn({ prompt: 'Review', abortSignal: controller.signal });
  assert.equal(launches(), 0);
});

test('Gemini refuses unsupported model selection on an existing conversation', async () => {
  const { ctx, calls } = geminiHarness();
  const out = await ctx.runAntigravityTurn({ prompt: 'Continue', conversationId: 'old-cid', model: 'flash' });
  assert.equal(out.ok, false); assert.equal(calls.length, 0); assert.match(out.error, /model/);
});
test('Gemini rejects a continuation bound to a different project', async () => {
  const { ctx, calls } = geminiHarness({
    resolveProjectHint: () => ({ name: 'B', agyProjectId: 'B' }),
    getAgySummaryRow: () => ({ project_id: 'A', step_count: 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0 }),
  });
  const out = await ctx.runAntigravityTurn({ prompt: 'Continue', conversationId: 'old-cid', project: 'B' });
  assert.equal(out.ok, false); assert.equal(calls.length, 0);
});
test('Gemini busy conversation is not sent an overlapping turn', async () => {
  const { ctx, calls } = geminiHarness();
  const out = await ctx.runAntigravityTurn({ prompt: 'Continue', conversationId: 'old-cid' });
  assert.equal(out.ok, false); assert.equal(calls.length, 0);
});
test('Gemini killed idle conversation cannot return successful partial text', async () => {
  const { ctx } = geminiHarness({ getAgySummaryRow: () => ({ step_count: 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 1 }) });
  const out = await ctx.runAntigravityTurn({ prompt: 'Review' });
  assert.equal(out.ok, false); assert.equal(out.status, 'failed'); assert.equal(out.partial_reply, 'Checking files...');
});
test('Gemini completed idle reply is successful but model identity remains unverified', async () => {
  const { ctx } = geminiHarness({ getAgySummaryRow: () => ({ step_count: 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 }) });
  const out = await ctx.runAntigravityTurn({ prompt: 'Review', model: 'flash' });
  assert.equal(out.ok, true); assert.equal(out.model_requested, 'flash'); assert.equal(out.model_status, 'requested_unverified');
});
test('Gemini continuation inherits its existing project and model without pretending to switch', async () => {
  let submitted = false; const submissions = [];
  const { ctx } = geminiHarness({
    getAgySummaryRow: () => ({ project_id: 'existing-project', step_count: submitted ? 3 : 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 }),
    execAgentApi: async (args, projectId) => { submissions.push({ args, projectId }); submitted = true; return {}; },
  });
  const out = await ctx.runAntigravityTurn({ prompt: 'Continue', conversationId: 'existing' });
  assert.equal(out.ok, true); assert.equal(out.model_status, 'inherited_unverified');
  assert.equal(out.project_id, 'existing-project'); assert.match(out.project_name, /existing-project/);
  assert.equal(submissions[0].projectId, 'existing-project'); assert.equal(submissions[0].args[0], 'send-message');
  assert.equal(submissions[0].args.some((arg) => arg.startsWith('--model')), false);
});
test('Concurrent calls to one idle Gemini conversation reserve it before awaiting submission', async () => {
  let submitted = false, release;
  const { ctx } = geminiHarness({
    getAgySummaryRow: () => ({ project_id: '', step_count: submitted ? 3 : 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 }),
    execAgentApi: () => new Promise((resolve) => { release = () => { submitted = true; resolve({}); }; }),
  });
  const first = ctx.runAntigravityTurn({ prompt: 'First', conversationId: 'existing' });
  const second = await ctx.runAntigravityTurn({ prompt: 'Second', conversationId: 'existing' });
  assert.equal(second.ok, false); release(); assert.equal((await first).ok, true);
});

function workflowHarness() {
  let room = { id: 'room', title: 'Test', messages: [{ id: 'user-1', seq: 1, sender: 'user', text: 'Question' }],
    seenIds: { antigravity: [], chatgpt: [] }, agyModel: 'gemini-4-carbon-high', activeRun: { pendingAgents: ['antigravity'] } };
  let spaces = [];
  const pending = [], queue = [], controllers = new Map(), geminiStore = new Map();
  const exportsWritten = [], revealedPaths = [];
  let nextId = 0;
  const ctx = vm.createContext({
    AbortController, Date, IS_SIDECAR_ENV: true, activeRoomControllers: controllers,
    CODEX_DIR: 'mock', existsSync: () => false, join: (...parts) => parts.join('/'),
    hasExistingDir: (p) => p === 'C:\\workspace\\frontend-app',
    getDefaultDownloadsDir: () => 'C:\\mock-downloads',
    writeExportFile: (dir, fileName, content) => {
      const savedPath = `${dir}\\${fileName}`;
      exportsWritten.push({ dir, fileName, content, savedPath });
      return { fileName, savedPath, savedDir: dir };
    },
    revealFileInOs: (p) => {
      revealedPaths.push(p);
      return true;
    },
    readSpacesList: () => structuredClone(spaces),
    writeSpacesList: (arr) => { spaces = structuredClone(arr); },
    listRooms: () => [structuredClone(room)],
    readRoom: () => structuredClone(room), saveRoom: (value) => { room = structuredClone(value); },
    createRoom: (opts = {}) => {
      room = {
        id: 'room-imported',
        title: opts.title || 'Imported Room',
        projectName: opts.projectName || '',
        cwd: opts.cwd || '',
        agyProjectId: opts.agyProjectId || '',
        agyModel: 'gemini-4-carbon-high',
        gptModel: opts.gptModel || '',
        gptThinking: opts.gptThinking || '',
        antigravityConversationId: '',
        chatgptThreadId: '',
        seenIds: { chatgpt: [], antigravity: [] },
        syncedSeq: { chatgpt: 0, antigravity: 0 },
        activeRun: null,
        messages: [],
      };
      return structuredClone(room);
    },
    readGeminiWebRecord: (id) => (geminiStore.has(id) ? structuredClone(geminiStore.get(id)) : null),
    writeGeminiWebRecord: (doc) => { geminiStore.set(doc.id, structuredClone(doc)); },
    listGeminiWebRecords: () => Array.from(geminiStore.values()).map((d) => structuredClone(d)),
    removeGeminiWebRecord: (id) => { geminiStore.delete(id); },
    randomBytes: () => ({ toString: () => String(++nextId) }),
    runAntigravityTurn: (args) => new Promise((resolve) => pending.push({ agent: 'antigravity', args, resolve })),
    runChatgptTurn: (args) => new Promise((resolve) => pending.push({ agent: 'chatgpt', args, resolve })),
    setImmediate: (fn) => queue.push(fn), console,
  });
  vm.runInContext(declaration('function getAntigravityCatalog(', '// Engine 2:'), ctx);
  vm.runInContext(declaration('function normalizeChatgptThinking(', '// Group Chat Room Storage'), ctx);
  vm.runInContext(declaration('function appendRoomMessage(', 'function getStaticAsset('), ctx);
  vm.runInContext(declaration('const API_ROUTES = {', '// 1. Standalone Loopback Server') + '\nglobalThis.api = API_ROUTES;', ctx);
  return { ctx, pending, queue, controllers, exportsWritten, revealedPaths, room: () => room, setRoom: (r) => { room = r; } };
}
test('An aborted old workflow cannot write replies, progress or clear the replacement run', async () => {
  const h = workflowHarness();
  const old = new AbortController(); h.controllers.set('room', old);
  const running = h.ctx.executeRoomWorkflow('room', { mode: 'antigravity', controller: old });
  assert.equal(h.pending.length, 1);
  old.abort(); const replacement = new AbortController(); h.controllers.set('room', replacement);
  h.setRoom({ ...h.room(), activeRun: { marker: 'replacement', liveActivity: {} } });
  h.pending[0].args.onProgress('stale progress');
  h.pending[0].resolve({ ok: true, conversation_id: 'stale-cid', reply: 'stale reply' });
  await running;
  assert.equal(h.controllers.get('room'), replacement);
  assert.equal(h.room().activeRun.marker, 'replacement');
  assert.deepEqual(h.room().activeRun.liveActivity, {});
  assert.equal(h.room().messages.length, 1);
  assert.equal(h.room().antigravityConversationId, undefined);
});
test('Two sends queued before workflow start launch only the latest workflow', async () => {
  const h = workflowHarness();
  await h.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: 'First', mode: 'antigravity' });
  await h.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: 'Second', mode: 'antigravity' });
  for (const fn of h.queue) fn();
  assert.equal(h.pending.length, 1);
  assert.match(h.pending[0].args.prompt, /Second/);
  h.pending[0].resolve({ ok: true, reply: 'Answer', conversation_id: 'new-cid' });
  await new Promise((r) => setImmediate(r));
});
test('Stopping a scheduled workflow prevents any model launch', async () => {
  const h = workflowHarness();
  await h.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: 'First', mode: 'antigravity' });
  await h.ctx.api['POST /api/rooms/stop']({ roomId: 'room' });
  for (const fn of h.queue) fn();
  assert.equal(h.pending.length, 0); assert.equal(h.room().activeRun, null);
});
test('Rejected model change does not append messages or cancel an existing run', async () => {
  const h = workflowHarness(); const old = new AbortController(); h.controllers.set('room', old);
  h.setRoom({ ...h.room(), antigravityConversationId: 'existing', agyModel: 'pro' });
  const out = await h.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: 'Change', agyModel: 'flash' });
  assert.equal(out.ok, false); assert.equal(h.room().messages.length, 1); assert.equal(old.signal.aborted, false);
});
test('Seen message IDs do not skip a peer reply arriving before the own reply', () => {
  const h = workflowHarness(); const r = h.room();
  const delivered = h.ctx.buildUnsyncedContextPrompt(r, 'chatgpt').deliveredIds;
  r.messages.push({ id: 'agy-2', seq: 2, sender: 'antigravity', senderLabel: 'Antigravity · Opus 5.5 (High)', text: 'Opus view' });
  r.messages.push({ id: 'gpt-3', seq: 3, sender: 'chatgpt', text: 'GPT view' });
  h.ctx.markAgentSeenIds(r, 'chatgpt', [...delivered, 'gpt-3']);
  const next = h.ctx.buildUnsyncedContextPrompt(r, 'chatgpt');
  assert.match(next.promptText, /Opus view/);
  assert.match(next.promptText, /Antigravity · Opus 5\.5 \(High\)/);
  assert.doesNotMatch(next.promptText, /Gemini/);
  assert.doesNotMatch(next.promptText, /GPT view/);
});

test('All four Antigravity concrete models and thinking levels map to exact agentapi IDs', async () => {
  const { ctx, calls } = geminiHarness({
    getAgySummaryRow: () => ({ step_count: 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 }),
  });
  const cases = [
    ['Gemini 4 Carbon', 'low', 'gemini-4-carbon-low', 'Antigravity · Gemini 4 Carbon (Low)'],
    ['Gemini 4 Argon', 'medium', 'gemini-4-argon-medium', 'Antigravity · Gemini 4 Argon (Medium)'],
    ['Gemini3.8 Flash', 'high', 'gemini-3.8-flash-high', 'Antigravity · Gemini 3.8 Flash (High)'],
    ['Opus 5.5', 'high', 'claude-opus-5-5-high', 'Antigravity · Opus 5.5 (High)'],
  ];
  for (const [model, thinkingLevel, expectedId, expectedSender] of cases) {
    const spec = ctx.resolveAntigravityModelSpec(model, thinkingLevel, false);
    assert.equal(spec.ok, true);
    assert.equal(spec.modelId, expectedId);
    assert.equal(spec.senderLabel, expectedSender);
    calls.length = 0;
    const out = await ctx.runAntigravityTurn({ prompt: 'Hello', model, thinkingLevel });
    assert.equal(out.ok, true);
    assert.equal(out.model_requested, expectedId);
    assert.ok(calls[0].includes(`--model=${expectedId}`), `expected --model=${expectedId}, got ${calls[0]}`);
  }
});

test('Opus 5.5 prompt and room message carry zero Gemini labels', async () => {
  const { ctx, calls } = geminiHarness({
    getAgySummaryRow: () => ({ step_count: 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 }),
  });
  await ctx.runAntigravityTurn({ prompt: 'Output 42', model: 'Opus 5.5', thinkingLevel: 'low' });
  const submittedPrompt = calls[0][calls[0].length - 1];
  assert.match(submittedPrompt, /Antigravity \(Opus 5\.5 \(Low\)\)/);
  assert.doesNotMatch(submittedPrompt, /Gemini/i);

  const h = workflowHarness();
  await h.ctx.api['POST /api/rooms/send']({
    roomId: 'room',
    text: 'Check Opus label',
    mode: 'antigravity',
    agyModel: 'claude-opus-5-5',
    agyThinking: 'high',
  });
  for (const fn of h.queue) fn();
  assert.equal(h.pending[0].args.model, 'claude-opus-5-5-high');
  h.pending[0].resolve({ ok: true, reply: '42', conversation_id: 'opus-cid', model_requested: 'claude-opus-5-5-high', model_status: 'requested_unverified' });
  await new Promise((r) => setImmediate(r));
  const agyMsg = h.room().messages.find((m) => m.sender === 'antigravity');
  assert.equal(agyMsg.senderLabel, 'Antigravity · Opus 5.5 (High)');
  assert.doesNotMatch(agyMsg.senderLabel, /Gemini/i);
  assert.match(agyMsg.modelTag, /Opus 5\.5 \(High\)/);
  assert.doesNotMatch(agyMsg.modelTag, /Gemini/i);
});

test('Unknown Antigravity model or invalid thinking level is rejected before agentapi', async () => {
  const { ctx, calls } = geminiHarness();
  const badModel = await ctx.runAntigravityTurn({ prompt: 'Hi', model: 'unknown-model-99' });
  assert.equal(badModel.ok, false);
  const badThink = await ctx.runAntigravityTurn({ prompt: 'Hi', model: 'Opus 5.5', thinkingLevel: 'extreme' });
  assert.equal(badThink.ok, false);
  assert.equal(calls.length, 0);
});

test('ChatGPT thinkingLevel passes model_reasoning_effort and rejects invalid effort', async () => {
  const { ctx, launches, spawnCalls } = chatgptHarness([partial, { type: 'turn.completed' }]);
  const bad = await ctx.runChatgptTurn({ prompt: 'Hi', thinkingLevel: 'invalid_effort' });
  assert.equal(bad.ok, false);
  assert.equal(launches(), 0);

  const good = await ctx.runChatgptTurn({ prompt: 'Hi', model: 'gpt-6.1-sol', thinkingLevel: 'low' });
  assert.equal(good.ok, true);
  assert.equal(launches(), 1);
  assert.ok(spawnCalls[0].includes('-m'));
  assert.ok(spawnCalls[0].includes('gpt-6.1-sol'));
  assert.ok(spawnCalls[0].includes('-c'));
  assert.ok(spawnCalls[0].includes('model_reasoning_effort="low"'));
});

test('Mutual convergence requires two consecutive CONVERGED turns and resets on CONTINUE', async () => {
  const h = workflowHarness();
  h.setRoom({
    id: 'room',
    title: 'Mutual Convergence',
    messages: [{ id: 'u1', seq: 1, sender: 'user', text: 'Design cache policy' }],
    seenIds: { antigravity: [], chatgpt: [] },
    agyModel: 'gemini-4-carbon-high',
    activeRun: null,
  });
  const ctrl = new AbortController();
  h.controllers.set('room', ctrl);
  const done = h.ctx.executeRoomWorkflow('room', { mode: 'both', controller: ctrl });
  const flush = () => new Promise((r) => setImmediate(r));

  await flush();
  assert.equal(h.pending.length, 1);
  assert.equal(h.pending[0].agent, 'antigravity');
  // Turn 1 (Antigravity) proposes CONVERGED -> must NOT stop yet!
  h.pending[0].resolve({
    ok: true,
    conversation_id: 'cid-1',
    reply: 'Plan A: write-through cache\n\n[[ROUNDTABLE_STATUS: CONVERGED]]',
  });

  await flush();
  assert.equal(h.pending.length, 2);
  assert.equal(h.pending[1].agent, 'chatgpt');
  assert.match(h.pending[1].args.prompt, /上一位发言方已提议本轮讨论收敛/);
  // Turn 2 (ChatGPT) disagrees with CONTINUE -> resets convergence counter to 0!
  h.pending[1].resolve({
    ok: true,
    thread_id: 'tid-1',
    reply: 'Counterpoint: add TTL jitter\n[[ROUNDTABLE_STATUS: CONTINUE]]',
  });

  await flush();
  assert.equal(h.pending.length, 3);
  assert.equal(h.pending[2].agent, 'antigravity');
  assert.doesNotMatch(h.pending[2].args.prompt, /上一位发言方已提议本轮讨论收敛/);
  // Turn 3 (Antigravity) integrates jitter and proposes CONVERGED (count = 1) -> still must wait for ChatGPT!
  h.pending[2].resolve({
    ok: true,
    conversation_id: 'cid-1',
    reply: 'Agreed: write-through + 10% TTL jitter.\n[[ROUNDTABLE_STATUS: CONVERGED]]',
  });

  await flush();
  assert.equal(h.pending.length, 4);
  assert.equal(h.pending[3].agent, 'chatgpt');
  assert.match(h.pending[3].args.prompt, /上一位发言方已提议本轮讨论收敛/);
  // Turn 4 (ChatGPT) confirms CONVERGED (count = 2) -> stops immediately!
  h.pending[3].resolve({
    ok: true,
    thread_id: 'tid-1',
    reply: '无异议，同意该方案。\n[[ROUNDTABLE_STATUS: CONVERGED]]',
  });

  await done;
  assert.equal(h.pending.length, 4);
  assert.equal(h.room().activeRun, null);
  const aiMsgs = h.room().messages.filter((m) => m.sender === 'antigravity' || m.sender === 'chatgpt');
  assert.equal(aiMsgs.length, 4);
  for (const m of aiMsgs) {
    assert.doesNotMatch(m.text, /ROUNDTABLE_STATUS/);
  }
  assert.equal(aiMsgs[0].convergenceState, 'proposed');
  assert.equal(aiMsgs[1].convergenceState, '');
  assert.equal(aiMsgs[2].convergenceState, 'proposed');
  assert.equal(aiMsgs[3].convergenceState, 'confirmed');
});

test('Discussion is no longer capped at 5 rounds and continues freely past 7 rounds until mutual convergence', async () => {
  const h = workflowHarness();
  h.setRoom({
    id: 'room',
    title: 'Unlimited Rounds Test',
    messages: [{ id: 'u1', seq: 1, sender: 'user', text: 'Deep multi-round derivation' }],
    seenIds: { antigravity: [], chatgpt: [] },
    agyModel: 'gemini-4-carbon-high',
    activeRun: null,
  });
  const ctrl = new AbortController();
  h.controllers.set('room', ctrl);
  const done = h.ctx.executeRoomWorkflow('room', { mode: 'both', controller: ctrl });
  const flush = () => new Promise((r) => setImmediate(r));

  // Run 12 turns (6 full rounds) with CONTINUE — must NOT stop at round 5 (turn 10)!
  for (let i = 0; i < 12; i++) {
    await flush();
    assert.equal(h.pending.length, i + 1);
    const expectedAgent = i % 2 === 0 ? 'antigravity' : 'chatgpt';
    assert.equal(h.pending[i].agent, expectedAgent);
    h.pending[i].resolve({
      ok: true,
      conversation_id: 'cid-unlim',
      thread_id: 'tid-unlim',
      reply: `Turn ${i + 1} still refining\n[[ROUNDTABLE_STATUS: CONTINUE]]`,
    });
  }

  // Round 7 (Turn 13 & Turn 14): both sides mutually confirm CONVERGED -> stops cleanly!
  await flush();
  assert.equal(h.pending.length, 13);
  h.pending[12].resolve({ ok: true, conversation_id: 'cid-unlim', reply: 'Round 7 proposal\n[[ROUNDTABLE_STATUS: CONVERGED]]' });
  await flush();
  assert.equal(h.pending.length, 14);
  h.pending[13].resolve({ ok: true, thread_id: 'tid-unlim', reply: 'Round 7 confirmed\n[[ROUNDTABLE_STATUS: CONVERGED]]' });

  await done;
  assert.equal(h.pending.length, 14);
  assert.equal(h.room().messages.filter((m) => m.sender === 'system_note').length, 0);
  assert.equal(h.room().messages[h.room().messages.length - 1].convergenceState, 'confirmed');
});

test('Mid-discussion user interjection keeps the interrupted speaker instead of skipping to the other side, unless explicitly redirected', async () => {
  const h = workflowHarness();
  // 1. Active run currently waiting on 'antigravity' -> interjecting MUST keep 'antigravity' first, then 'chatgpt'!
  await h.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: '注意现有整体逻辑不要改变，只做说法上的改变', mode: 'both' });
  assert.deepEqual(h.room().activeRun.pendingAgents, ['antigravity']);
  for (const fn of h.queue) fn();
  assert.equal(h.pending.length, 1);
  assert.equal(h.pending[0].agent, 'antigravity');
  assert.equal(h.pending[0].args.waitForIdle, true);
  assert.match(h.pending[0].args.prompt, /已被用户中途打断/);
  h.pending[0].resolve({ ok: true, conversation_id: 'cid-int', reply: '已按补充要求只统一措辞\n[[ROUNDTABLE_STATUS: CONVERGED]]' });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.pending.length, 2);
  assert.equal(h.pending[1].agent, 'chatgpt');
  h.pending[1].resolve({ ok: true, thread_id: 'tid-int', reply: '确认无异议\n[[ROUNDTABLE_STATUS: CONVERGED]]' });
  await new Promise((r) => setImmediate(r));

  // 2. Clicking Stop while 'chatgpt' is thinking and then sending a message (even passively mentioning "Gemini") still keeps 'chatgpt'!
  const h2 = workflowHarness();
  h2.setRoom({ ...h2.room(), messages: [{ id: 'u1', seq: 1, sender: 'user', text: 'gpt先说' }], activeRun: { pendingAgents: ['chatgpt'] } });
  await h2.ctx.api['POST /api/rooms/stop']({ roomId: 'room' });
  await h2.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: '顺便对比一下之前 Gemini 方案里的公式', mode: 'both' });
  assert.deepEqual(h2.room().activeRun.pendingAgents, ['chatgpt']);

  // 3. Explicit directive ("让 gpt 先说") while 'antigravity' is thinking DOES honor the explicit switch
  const h3 = workflowHarness();
  await h3.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: '算了，让 gpt 先说吧', mode: 'both' });
  assert.deepEqual(h3.room().activeRun.pendingAgents, ['chatgpt']);

  // 4. Fresh room where background mentions Gemini first, then ends with "gpt先来" picks chatgpt
  const h4 = workflowHarness();
  h4.setRoom({ ...h4.room(), messages: [], activeRun: null });
  await h4.ctx.api['POST /api/rooms/send']({ roomId: 'room', text: '这个是Gemini的下一步实验方案，讨论一下是否可行，gpt先来', mode: 'both' });
  assert.deepEqual(h4.room().activeRun.pendingAgents, ['chatgpt']);

  // 5. Verify runAntigravityTurn waitForIdle polls until previous turn finishes in background
  let polls = 0;
  let submitted = false;
  const g = geminiHarness({
    getAgySummaryRow: () => {
      polls++;
      if (polls < 3) {
        return { project_id: '', step_count: 4, status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1, killed: 0 };
      }
      return { project_id: '', step_count: submitted ? 6 : 5, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 };
    },
    execAgentApi: async (args) => { submitted = true; return { args }; },
  });
  const waited = await g.ctx.runAntigravityTurn({ prompt: 'Interjected turn', conversationId: 'cid-busy', waitForIdle: true });
  assert.equal(waited.ok, true);
  assert.ok(polls >= 3);
});

test('POST /api/rooms/clear aborts active run, resets both session IDs & messages, and unlocks model selection while keeping project config', async () => {
  const h = workflowHarness();
  const activeCtrl = new AbortController();
  h.controllers.set('room', activeCtrl);
  h.setRoom({
    id: 'room',
    title: 'Project Alpha Roundtable',
    projectName: 'alpha',
    cwd: 'D:/projects/alpha',
    agyProjectId: 'proj-alpha-1',
    agyModel: 'claude-opus-5-5-medium',
    gptModel: 'gpt-6-astra',
    gptThinking: 'high',
    antigravityConversationId: 'cid-old-topic',
    chatgptThreadId: 'tid-old-topic',
    messages: [
      { id: 'u1', seq: 1, sender: 'user', text: 'Topic 1' },
      { id: 'a1', seq: 2, sender: 'antigravity', text: 'Reply 1' },
    ],
    seenIds: { antigravity: ['u1', 'a1'], chatgpt: ['u1'] },
    syncedSeq: { antigravity: 2, chatgpt: 1 },
    activeRun: { mode: 'both', pendingAgents: ['chatgpt'] },
  });

  const cleared = await h.ctx.api['POST /api/rooms/clear']({ roomId: 'room' });
  assert.equal(cleared.ok, true);
  assert.equal(activeCtrl.signal.aborted, true);
  assert.equal(h.controllers.has('room'), false);

  const r = h.room();
  assert.equal(r.title, 'Project Alpha Roundtable');
  assert.equal(r.projectName, 'alpha');
  assert.equal(r.cwd, 'D:/projects/alpha');
  assert.equal(r.agyProjectId, 'proj-alpha-1');
  assert.equal(r.agyModel, 'claude-opus-5-5-medium');
  assert.equal(r.gptModel, 'gpt-6-astra');
  assert.equal(r.gptThinking, 'high');
  assert.deepEqual(r.messages, []);
  assert.deepEqual(r.seenIds, { chatgpt: [], antigravity: [] });
  assert.equal(r.antigravityConversationId, '');
  assert.equal(r.chatgptThreadId, '');
  assert.equal(r.activeRun, null);

  // After clearing context, switching Antigravity model for Topic 2 succeeds cleanly!
  const sent = await h.ctx.api['POST /api/rooms/send']({
    roomId: 'room',
    text: 'Topic 2 completely isolated',
    mode: 'antigravity',
    agyModel: 'gemini-4-argon',
    agyThinking: 'low',
  });
  assert.equal(sent.ok, true);
  assert.equal(h.room().agyModel, 'gemini-4-argon-low');
});

test('Gemini Web sync upserts by URL chatId, preserves lazy-unloaded prefix in auto mode, and imports into Roundtable delta context', async () => {
  const h = workflowHarness();
  const synced1 = await h.ctx.api['POST /api/gemini-web/sync']({
    url: 'https://gemini.google.com/app/9f8e7d6c5b4a',
    title: '世界模型奖励函数设计 - Google Gemini',
    modelHint: '2.5 Pro',
    syncMode: 'manual',
    messages: [
      { role: 'user', text: '如何设计世界模型内在奖励？' },
      { role: 'gemini', text: '可以结合预测误差与信息增益。' },
      { role: 'user', text: '具体公式怎么写？' },
      { role: 'gemini', text: '可用 KL 散度近似信息增益。' },
    ],
  });
  assert.equal(synced1.ok, true);
  assert.equal(synced1.conversation.id, 'gweb_9f8e7d6c5b4a');
  assert.equal(synced1.conversation.title, '世界模型奖励函数设计');
  assert.equal(synced1.conversation.messageCount, 4);

  // Simulate infinite-scroller auto-sync where top 2 turns scrolled out of DOM and a 5th/6th turn arrived
  const syncedAuto = await h.ctx.api['POST /api/gemini-web/sync']({
    url: 'https://gemini.google.com/app/9f8e7d6c5b4a',
    syncMode: 'auto',
    messages: [
      { role: 'user', text: '具体公式怎么写？' },
      { role: 'gemini', text: '可用 KL 散度近似信息增益。' },
      { role: 'user', text: '如何防止高方差噪声陷阱？' },
      { role: 'gemini', text: '建议引入集成方差归一化。' },
    ],
  });
  assert.equal(syncedAuto.ok, true);
  assert.equal(syncedAuto.conversation.messageCount, 6);

  // Import into a new Roundtable room and verify incremental delta delivery
  const imported = await h.ctx.api['POST /api/rooms/import-gemini-web']({
    geminiId: 'gweb_9f8e7d6c5b4a',
    createNew: true,
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.importedCount, 6);
  assert.equal(h.room().messages.length, 6);
  assert.equal(h.room().messages[1].sender, 'gemini_web');

  // Send follow-up question in Roundtable: Turn 1 includes Gemini Web prior context + new question
  await h.ctx.api['POST /api/rooms/send']({
    roomId: 'room-imported',
    text: '请你们两位评估上面 Gemini 网页版提出的方差归一化方案是否可行',
    mode: 'antigravity',
  });
  for (const fn of h.queue) fn();
  assert.equal(h.pending.length, 1);
  assert.match(h.pending[0].args.prompt, /Gemini 官方网页端/);
  assert.match(h.pending[0].args.prompt, /建议引入集成方差归一化/);
  assert.match(h.pending[0].args.prompt, /评估上面 Gemini 网页版提出的方差归一化方案/);
  h.pending[0].resolve({ ok: true, conversation_id: 'cid-gweb-1', reply: '可行，但需裁剪上界。' });
  await new Promise((r) => setImmediate(r));

  // Subsequent turn for Antigravity must NOT re-send the 6 imported Gemini Web messages!
  const nextDelta = h.ctx.buildUnsyncedContextPrompt(h.room(), 'antigravity');
  assert.equal(nextDelta.deliveredIds.length, 0);
});

test('Antigravity sliding heartbeat prevents premature timeout while step_count advances, and /api/rooms/recover salvages late replies', async () => {
  // 1. Virtual clock test: timeoutSec = 300s, turn runs 450s (7.5 min) while advancing step_count every 25s -> MUST SUCCEED instead of dying at 300s!
  let vNow = 0;
  const g = geminiHarness({
    Date: { now: () => vNow },
    sleep: async () => { vNow += 25_000; }, // +25s per poll
    getAgySummaryRow: () => {
      if (vNow < 450_000) {
        return { project_id: '', step_count: Math.floor(vNow / 25_000) + 1, status: 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle: 1, killed: 0 };
      }
      return { project_id: '', step_count: 35, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 };
    },
    parseAgyTranscriptSince: () => ({
      maxStepIndex: vNow < 450_000 ? Math.floor(vNow / 25_000) : 35,
      replies: vNow < 450_000 ? [] : ['Deep 32-file research audit complete!'],
      toolsUsed: ['read_file(report.md)'],
    }),
  });

  const turnRes = await g.ctx.runAntigravityTurn({
    prompt: 'Audit repo',
    timeoutSec: 300,
  });
  assert.equal(turnRes.ok, true, `Expected sliding heartbeat to succeed at 450s while steps advance, got: ${turnRes.status} ${turnRes.error}`);
  assert.match(turnRes.reply, /Deep 32-file research audit complete/);

  // 2. Late-reply recovery endpoint (`POST /api/rooms/recover`) replaces system_error and resumes relay
  const h = workflowHarness();
  h.ctx.getAgySummaryRow = () => ({
    conversation_id: 'cid-late',
    status: 'CASCADE_RUN_STATUS_IDLE',
    not_fully_idle: 0,
    step_count: 49,
    killed: 0,
  });
  h.ctx.parseAgyTranscriptSince = (_cid, minStep) => {
    assert.equal(minStep, 10);
    return {
      maxStepIndex: 48,
      replies: ['Recovered full research conclusion.\n[[ROUNDTABLE_STATUS: CONVERGED]]'],
      toolsUsed: ['read_file(SUMMARY.json)'],
    };
  };
  h.setRoom({
    id: 'room',
    title: '全栈架构 · 三方研讨',
    antigravityConversationId: 'cid-late',
    chatgptThreadId: 'tid-ok',
    agyModel: 'gemini-4-carbon-high',
    seenIds: { antigravity: [], chatgpt: ['u1', 'g1'] },
    activeRun: null,
    messages: [
      { id: 'u1', seq: 1, sender: 'user', text: 'Plan' },
      { id: 'g1', seq: 2, sender: 'chatgpt', text: 'ChatGPT critique' },
      {
        id: 'err1',
        seq: 3,
        sender: 'system_error',
        senderLabel: 'Antigravity 提示',
        round: 1,
        metaBeforeStepIdx: 10,
        text: '⚠️ Antigravity 超时',
      },
    ],
  });

  const rec = await h.ctx.api['POST /api/rooms/recover']({
    roomId: 'room',
    errorMsgId: 'err1',
    continueRelay: false,
  });
  assert.equal(rec.ok, true);
  assert.equal(h.room().messages.length, 3);
  assert.equal(h.room().messages[2].sender, 'antigravity');
  assert.equal(h.room().messages[2].convergenceState, 'proposed');
  assert.doesNotMatch(h.room().messages[2].text, /ROUNDTABLE_STATUS/);
  assert.match(h.room().messages[2].text, /Recovered full research conclusion/);
});

test('Multi-project rooms mount all directories (--add-dir + workspace table), explicit firstSpeaker button overrides turn order, and Topic Spaces group/ungroup safely', async () => {
  const twoProjs = [
    { name: 'frontend-app', cwd: 'C:\\workspace\\frontend-app', agyProjectId: 'pid-front' },
    { name: 'backend-api', cwd: 'C:\\workspace\\backend-api', agyProjectId: 'pid-res' },
  ];

  // 1. ChatGPT receives -C <PROJECT_APP_DIR> (dedicated 三方圆桌 project) and --add-dir for ALL target projects
  const c = chatgptHarness([partial, { type: 'turn.completed' }]);
  const gptOut = await c.ctx.runChatgptTurn({ prompt: 'Compare paper and experiments', projects: twoProjs });
  assert.equal(gptOut.ok, true);
  const args = c.spawnCalls[0];
  const cIdx = args.indexOf('-C');
  assert.ok(cIdx >= 0 && args[cIdx + 1] === 'mock', `expected -C dedicated roundtable dir ('mock'), got ${args}`);
  assert.ok(args.includes('--add-dir') && args.includes('C:\\workspace\\frontend-app'), `missing --add-dir primary target dir in ${args}`);
  assert.ok(args.includes('--add-dir') && args.includes('C:\\workspace\\backend-api'), `missing --add-dir secondary target dir in ${args}`);

  // 2. Antigravity creates conversation under dedicated 三方圆桌 projectId (NOT target project's agyProjectId) while listing all target workspaces in prompt
  const agySubmissions = [];
  const g = geminiHarness({
    getRoundtableAgyProjectId: () => 'pid-roundtable-dedicated',
    execAgentApi: async (apiArgs, projectId) => {
      agySubmissions.push({ apiArgs, projectId });
      return { response: { newConversation: { conversationId: 'test-cid' } } };
    },
    getAgySummaryRow: () => ({ step_count: 2, status: 'CASCADE_RUN_STATUS_IDLE', not_fully_idle: 0, killed: 0 }),
  });
  const agyOut = await g.ctx.runAntigravityTurn({ prompt: 'Cross-check paper and repo', projects: twoProjs });
  assert.equal(agyOut.ok, true);
  assert.equal(agySubmissions[0].projectId, 'pid-roundtable-dedicated');
  const sentPrompt = agySubmissions[0].apiArgs[agySubmissions[0].apiArgs.length - 1];
  assert.match(sentPrompt, /当前联合绑定多项目工作区（共 2 个/);
  assert.match(sentPrompt, /三方圆桌/);
  assert.match(sentPrompt, /frontend-app/);
  assert.match(sentPrompt, /C:\\workspace\\backend-api/);

  // 3. Topic Spaces CRUD + safe ungroup on space deletion + explicit firstSpeaker button override
  const h = workflowHarness();
  const savedSpace = await h.ctx.api['POST /api/spaces/save']({
    name: '全栈架构空间',
    projects: twoProjs,
  });
  assert.equal(savedSpace.ok, true);
  const sid = savedSpace.space.id;

  const updatedRoom = await h.ctx.api['POST /api/rooms/update']({
    roomId: 'room',
    title: '接口与服务对照',
    spaceId: sid,
    projects: twoProjs,
  });
  assert.equal(updatedRoom.ok, true);
  assert.equal(h.room().spaceId, sid);
  assert.equal(h.room().projectName, 'frontend-app + backend-api');

  // Explicit firstSpeaker = 'chatgpt' overrides default 'antigravity' start!
  await h.ctx.api['POST /api/rooms/send']({
    roomId: 'room',
    text: '开始跨项目核对',
    mode: 'both',
    firstSpeaker: 'chatgpt',
  });
  assert.deepEqual(h.room().activeRun.pendingAgents, ['chatgpt']);
  for (const fn of h.queue) fn();
  assert.equal(h.pending[0].agent, 'chatgpt');
  assert.equal(h.pending[0].args.projects.length, 2);

  // Deleting the space ungroups the room safely without deleting messages
  await h.ctx.api['POST /api/spaces/delete']({ spaceId: sid });
  assert.equal(h.room().spaceId, '');
  assert.equal(h.room().messages.length, 2);
});

test('POST /api/rooms/export writes clean Markdown to Downloads or bound project dir and reveal-export validates exportId', async () => {
  const h = workflowHarness();
  h.setRoom({
    ...h.room(),
    title: 'API: 鉴权/重构? 方案',
    projects: [
      { name: 'frontend-app', cwd: 'C:\\workspace\\frontend-app' },
      { name: 'backend-api', cwd: 'C:\\workspace\\backend-api' },
    ],
    antigravityConversationId: 'cid-exp',
    chatgptThreadId: 'tid-exp',
    messages: [
      { id: 'm1', seq: 1, sender: 'user', senderLabel: '你', text: '对齐鉴权流程', createdAt: '2026-12-16T00:10:00.000Z' },
      { id: 'm2', seq: 2, sender: 'antigravity', senderLabel: 'Antigravity · Gemini 4 Carbon (High)', round: 1, text: '建议使用短期令牌。', createdAt: '2026-12-16T00:10:15.000Z' },
      { id: 'm3', seq: 3, sender: 'chatgpt', senderLabel: 'ChatGPT', round: 1, text: '同意，无异议。', createdAt: '2026-12-16T00:10:30.000Z' },
    ],
  });

  const dlOut = await h.ctx.api['POST /api/rooms/export']({ roomId: 'room', target: 'downloads' });
  assert.equal(dlOut.ok, true);
  assert.equal(dlOut.hasProjectDir, true);
  assert.equal(dlOut.savedDir, 'C:\\mock-downloads');
  assert.doesNotMatch(dlOut.fileName, /[\\/:*?"<>|]/);
  assert.match(dlOut.markdown, /关联多项目工作区 \(2\)/);
  assert.match(dlOut.markdown, /建议使用短期令牌/);
  assert.equal(h.exportsWritten.length, 1);

  const projOut = await h.ctx.api['POST /api/rooms/export']({ roomId: 'room', target: 'project' });
  assert.equal(projOut.ok, true);
  assert.equal(projOut.savedDir, 'C:\\workspace\\frontend-app');
  assert.equal(h.exportsWritten.length, 2);

  const revBad = await h.ctx.api['POST /api/rooms/reveal-export']({ exportId: 'forged-id' });
  assert.equal(revBad.ok, false);
  assert.equal(h.revealedPaths.length, 0);

  const revOk = await h.ctx.api['POST /api/rooms/reveal-export']({ exportId: dlOut.exportId });
  assert.equal(revOk.ok, true);
  assert.deepEqual(h.revealedPaths, [dlOut.savedPath]);
});
