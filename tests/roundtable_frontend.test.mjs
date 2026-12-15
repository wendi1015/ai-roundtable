import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../sidecars/roundtable/web/app.js', import.meta.url), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const room = (id, seq = 0) => ({
  id, title: id, messages: seq ? [{ seq, id: `${id}-${seq}`, sender: 'user', text: 'message' }] : [],
  activeRun: null, agyModel: 'gemini-4-carbon-high',
});

function harness() {
  const elements = new Map();
  const pending = [];
  const alerts = [];
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: '', disabled: false, innerHTML: '', textContent: '',
      scrollHeight: 0, scrollTop: 0, clientHeight: 0,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener() {}, focus() {},
    });
    return elements.get(id);
  };
  const context = {
    document: { getElementById: element, querySelectorAll: () => [] },
    window: { innerWidth: 1024, location: { search: '' }, confirm: () => false },
    confirm: () => false,
    fetch: (path, options) => new Promise((resolve) => {
      pending.push({
        path,
        options,
        respond: (data, status = 200) => resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => (typeof data === 'string' ? data : JSON.stringify(data)),
          json: async () => data,
        }),
      });
    }),
    alert: (message) => alerts.push(message), console,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimeout,
  };
  vm.createContext(context);
  assert.ok(source.includes('  startLoop();'));
  vm.runInContext(source.replace('  startLoop();',
    '  globalThis.subject = { state, selectRoom, pollCurrentRoom, sendMessage, refreshRoomList, renderCurrentRoom, renderRoomList, handleSidebarDeleteClick, handleHeaderClearClick, handleHeaderDeleteClick, refreshGeminiWebList, importGeminiConversation, cycleFirstSpeaker, openRoomModal, exportCurrentRoomMarkdown };'), context);
  element('select-agy-model').value = 'gemini-4-carbon';
  element('select-agy-thinking').value = 'high';
  element('select-gpt-model').value = '';
  element('select-gpt-thinking').value = '';
  return { ...context.subject, window: context.window, element, pending, alerts };
}

test('switching rooms immediately clears the previous room view and ignores its late response', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  h.state.currentRoom = room('A');
  const old = h.pollCurrentRoom();
  const selected = h.selectRoom('B');
  assert.equal(h.state.currentRoom, null);
  h.pending[1].respond({ ok: true, room: room('B') });
  await selected;
  h.pending[0].respond({ ok: true, room: room('A') });
  await old;
  assert.equal(h.state.currentRoomId, 'B');
  assert.equal(h.state.currentRoom.id, 'B');
});

test('A to B to A navigation rejects the earlier response for A', async () => {
  const h = harness();
  const first = h.selectRoom('A');
  const second = h.selectRoom('B');
  const third = h.selectRoom('A');
  h.pending[2].respond({ ok: true, room: room('A', 3) });
  await third;
  h.pending[0].respond({ ok: true, room: room('A', 1) });
  h.pending[1].respond({ ok: true, room: room('B', 2) });
  await Promise.all([first, second]);
  assert.equal(h.state.currentRoom.id, 'A');
  assert.equal(h.state.currentRoom.messages[0].seq, 3);
});

test('overlapping polls for the same room cannot roll back newer messages', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  const first = h.pollCurrentRoom();
  const second = h.pollCurrentRoom();
  h.pending[1].respond({ ok: true, room: room('A', 2) });
  await second;
  h.pending[0].respond({ ok: true, room: room('A', 1) });
  await first;
  assert.equal(h.state.currentRoom.messages[0].seq, 2);
});

test('a newer pending poll does not prevent an earlier response from displaying', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  const first = h.pollCurrentRoom();
  const second = h.pollCurrentRoom();
  h.pending[0].respond({ ok: true, room: room('A', 1) });
  await first;
  assert.equal(h.state.currentRoom?.messages[0].seq, 1);
  h.pending[1].respond({ ok: true, room: room('A', 2) });
  await second;
  assert.equal(h.state.currentRoom.messages[0].seq, 2);
});

test('a completed send cannot replace the room selected while it was pending', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  h.state.currentRoom = room('A');
  h.element('prompt-input').value = 'question';
  const sending = h.sendMessage();
  const selected = h.selectRoom('B');
  h.pending[1].respond({ ok: true, room: room('B', 4) });
  await selected;
  h.pending[0].respond({ ok: true, room: room('A', 1) });
  await tick();
  h.pending.find((p) => p.path === '/api/rooms').respond({ ok: true, rooms: [room('A'), room('B')] });
  await sending;
  assert.equal(h.state.currentRoomId, 'B');
  assert.equal(h.state.currentRoom.id, 'B');
  assert.equal(h.state.currentRoom.messages[0].seq, 4);
});

test('send completion fetches fresh details instead of replaying the send response snapshot', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  h.state.currentRoom = room('A', 2);
  h.element('prompt-input').value = 'question';
  const sending = h.sendMessage();
  h.pending[0].respond({ ok: true, room: room('A', 1) });
  await tick();
  const detail = h.pending.find((p) => p.path.startsWith('/api/rooms/detail'));
  assert.ok(detail, 'send must request details after the server accepts the message');
  detail.respond({ ok: true, room: room('A', 3) });
  await tick();
  h.pending.find((p) => p.path === '/api/rooms').respond({ ok: true, rooms: [room('A')] });
  await sending;
  assert.equal(h.state.currentRoom.messages[0].seq, 3);
});

test('creating a room for a send does not steal later selection or clear newly typed input', async () => {
  const h = harness();
  h.element('prompt-input').value = 'original question';
  const sending = h.sendMessage();
  const selected = h.selectRoom('B');
  h.pending[1].respond({ ok: true, room: room('B') });
  await selected;
  h.element('prompt-input').value = 'new draft in B';
  h.pending[0].respond({ ok: true, room: room('created') });
  await tick();
  const send = h.pending.find((p) => p.path === '/api/rooms/send');
  assert.equal(JSON.parse(send.options.body).roomId, 'created');
  send.respond({ ok: true, room: room('created', 1) });
  await tick();
  h.pending.find((p) => p.path === '/api/rooms').respond({ ok: true, rooms: [room('created'), room('B')] });
  await sending;
  assert.equal(h.state.currentRoomId, 'B');
  assert.equal(h.state.currentRoom.id, 'B');
  assert.equal(h.element('prompt-input').value, 'new draft in B');
});

test('out-of-order room lists cannot clear a newly selected room', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  h.state.currentRoom = room('A');
  const first = h.refreshRoomList();
  const second = h.refreshRoomList();
  h.pending[1].respond({ ok: true, rooms: [room('A')] });
  await second;
  h.pending[0].respond({ ok: true, rooms: [] });
  await first;
  assert.equal(h.state.currentRoomId, 'A');
  assert.equal(h.state.rooms.length, 1);
});

test('a newer pending room list does not suppress an earlier valid list', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  h.state.currentRoom = room('A');
  const first = h.refreshRoomList();
  const second = h.refreshRoomList();
  h.pending[0].respond({ ok: true, rooms: [room('A')] });
  await first;
  assert.equal(h.state.rooms.length, 1);
  h.pending[1].respond({ ok: true, rooms: [room('A'), room('B')] });
  await second;
  assert.equal(h.state.rooms.length, 2);
});

test('existing Antigravity sessions sync and lock concrete model + thinking level and do not request a switch', async () => {
  const h = harness();
  h.state.currentRoomId = 'A';
  h.state.currentRoom = {
    ...room('A'),
    antigravityConversationId: 'existing-id',
    agyModel: 'claude-opus-5-5-medium',
    messages: [{ seq: 1, id: 'm1', sender: 'antigravity', senderLabel: 'Antigravity · Opus 5.5 (Medium)', text: 'Opus reply' }],
  };
  h.element('select-agy-model').value = 'gemini-3.8-flash';
  h.element('select-agy-thinking').value = 'low';
  h.renderCurrentRoom();
  assert.equal(h.element('select-agy-model').disabled, true);
  assert.equal(h.element('select-agy-thinking').disabled, true);
  assert.equal(h.element('select-agy-model').value, 'claude-opus-5-5');
  assert.equal(h.element('select-agy-thinking').value, 'medium');
  assert.match(h.element('timeline').innerHTML, /Antigravity · Opus 5\.5 \(Medium\)/);
  assert.doesNotMatch(h.element('timeline').innerHTML, /Gemini/i);

  h.element('prompt-input').value = 'followup';
  h.element('select-gpt-model').value = 'gpt-6-astra';
  h.element('select-gpt-thinking').value = 'low';
  const sending = h.sendMessage();
  const payload = JSON.parse(h.pending[0].options.body);
  assert.equal(payload.agyModel, undefined);
  assert.equal(payload.agyThinking, undefined);
  assert.equal(payload.gptModel, 'gpt-6-astra');
  assert.equal(payload.gptThinking, 'low');
  h.pending[0].respond({ ok: false, error: 'test refusal' });
  await sending;
  assert.equal(h.alerts.length, 1);

  h.state.currentRoom = room('new');
  h.renderCurrentRoom();
  assert.equal(h.element('select-agy-model').disabled, false);
  assert.equal(h.element('select-agy-thinking').disabled, false);
});

test('new room send passes selected Antigravity and ChatGPT models and thinking levels', async () => {
  const h = harness();
  h.state.currentRoomId = 'new-room';
  h.state.currentRoom = room('new-room');
  h.element('select-agy-model').value = 'claude-opus-5-5';
  h.element('select-agy-thinking').value = 'low';
  h.element('select-gpt-model').value = 'gpt-6.1-sol';
  h.element('select-gpt-thinking').value = 'high';
  h.element('prompt-input').value = 'start opus discussion';
  const sending = h.sendMessage();
  const payload = JSON.parse(h.pending[0].options.body);
  assert.equal(payload.agyModel, 'claude-opus-5-5');
  assert.equal(payload.agyThinking, 'low');
  assert.equal(payload.gptModel, 'gpt-6.1-sol');
  assert.equal(payload.gptThinking, 'high');
  assert.equal(payload.rounds, undefined);
  assert.equal(payload.orderStyle, undefined);
  h.pending[0].respond({ ok: false, error: 'stop test' });
  await sending;
});

test('active discussion keeps composer unlocked for interjection and renders convergence badges', async () => {
  const h = harness();
  h.state.currentRoomId = 'live-room';
  h.state.currentRoom = {
    ...room('live-room'),
    activeRun: {
      mode: 'both',
      orderStyle: 'alternating',
      currentRound: 2,
      maxRounds: 5,
      convergenceCount: 1,
      pendingAgents: ['chatgpt'],
      startedAt: Date.now() - 2000,
    },
    messages: [
      { seq: 1, id: 'u1', sender: 'user', text: 'Question' },
      { seq: 2, id: 'a1', sender: 'antigravity', senderLabel: 'Antigravity · Opus 5.5 (High)', round: 2, convergenceState: 'proposed', text: 'Proposal ready' },
    ],
  };
  h.renderCurrentRoom();
  assert.equal(h.element('btn-send').disabled, false);
  assert.match(h.element('prompt-input').placeholder, /中途插嘴/);
  assert.match(h.element('timeline').innerHTML, /提议收敛/);
  assert.match(h.element('timeline').innerHTML, /正在做双向确认/);
});

test('two-step inline delete works inside sandboxed Sidecar iframe where window.confirm() returns false', async () => {
  const h = harness();
  h.state.rooms = [room('room-1', 2), room('room-2', 1)];
  h.state.currentRoomId = 'room-1';
  h.state.currentRoom = room('room-1', 2);
  h.renderRoomList();
  h.renderCurrentRoom();

  // 1st click on sidebar 🗑 enters inline confirmation state without calling /api/rooms/delete
  await h.handleSidebarDeleteClick('room-1');
  assert.equal(h.state.pendingDeleteId, 'room-1');
  assert.match(h.element('room-list').innerHTML, /确认删\?/);
  assert.equal(h.pending.length, 0);

  // 2nd click executes POST /api/rooms/delete even though confirm() === false
  const deleting = h.handleSidebarDeleteClick('room-1');
  assert.equal(h.pending[0].path, '/api/rooms/delete');
  assert.equal(JSON.parse(h.pending[0].options.body).roomId, 'room-1');
  h.pending[0].respond({ ok: true });
  await tick();
  const listReq = h.pending.find((p) => p.path === '/api/rooms');
  listReq.respond({ ok: true, rooms: [room('room-2', 1)] });
  await tick();
  const detailReq = h.pending.find((p) => p.path.startsWith('/api/rooms/detail?roomId=room-2'));
  if (detailReq) detailReq.respond({ ok: true, room: room('room-2', 1) });
  await deleting;

  assert.equal(h.state.currentRoomId, 'room-2');
  assert.match(h.element('toast-bar').textContent, /已删除/);
});

test('two-step header clear resets context and unlocks Antigravity model selectors', async () => {
  const h = harness();
  h.state.currentRoomId = 'room-ctx';
  h.state.currentRoom = {
    ...room('room-ctx', 2),
    antigravityConversationId: 'cid-locked',
    chatgptThreadId: 'tid-locked',
    agyModel: 'claude-opus-5-5-high',
  };
  h.renderCurrentRoom();
  assert.equal(h.element('select-agy-model').disabled, true);
  assert.equal(h.element('btn-clear').textContent, '🧹 清空上下文');

  // 1st click prompts inline confirmation
  await h.handleHeaderClearClick();
  assert.equal(h.element('btn-clear').textContent, '确认清空?');
  assert.equal(h.pending.length, 0);

  // 2nd click clears context and unlocks model dropdowns
  const clearing = h.handleHeaderClearClick();
  assert.equal(h.pending[0].path, '/api/rooms/clear');
  h.pending[0].respond({
    ok: true,
    room: {
      ...room('room-ctx', 0),
      antigravityConversationId: '',
      chatgptThreadId: '',
      agyModel: 'claude-opus-5-5-high',
    },
  });
  await tick();
  h.pending.find((p) => p.path === '/api/rooms').respond({ ok: true, rooms: [room('room-ctx', 0)] });
  await clearing;

  assert.equal(h.state.currentRoom.messages.length, 0);
  assert.equal(h.element('select-agy-model').disabled, false);
  assert.equal(h.element('select-agy-thinking').disabled, false);
  assert.equal(h.element('btn-clear').textContent, '🧹 清空上下文');
});

test('standalone apiFetch auto-refreshes stale window.__ROUNDTABLE_PAGE_TOKEN__ on HTTP 401 and succeeds on retry', async () => {
  const h = harness();
  h.window.__ROUNDTABLE_PAGE_TOKEN__ = 'stale-token-111';
  h.state.currentRoomId = 'room-stale';
  h.state.pendingHeaderDeleteId = 'room-stale';

  const deleting = h.handleHeaderDeleteClick();
  assert.equal(h.pending[0].path, '/api/rooms/delete');
  assert.equal(h.pending[0].options.headers['X-Roundtable-Token'], 'stale-token-111');
  h.pending[0].respond({ ok: false, error: 'Unauthorized page token' }, 401);
  await tick();

  // Should fetch GET / to obtain fresh PAGE_TOKEN
  assert.equal(h.pending[1].path, '/');
  h.pending[1].respond('<script>window.__ROUNDTABLE_PAGE_TOKEN__ = "fresh-token-222";</script>', 200);
  await tick();

  // Should retry POST /api/rooms/delete with fresh-token-222
  assert.equal(h.pending[2].path, '/api/rooms/delete');
  assert.equal(h.pending[2].options.headers['X-Roundtable-Token'], 'fresh-token-222');
  h.pending[2].respond({ ok: true }, 200);
  await tick();
  h.pending.find((p) => p.path === '/api/rooms').respond({ ok: true, rooms: [] });
  await deleting;

  assert.equal(h.window.__ROUNDTABLE_PAGE_TOKEN__, 'fresh-token-222');
  assert.equal(h.state.currentRoomId, '');
});

test('importing a synced Gemini Web conversation creates room and renders gemini_web bubbles cleanly', async () => {
  const h = harness();
  const importedRoom = {
    ...room('room-gweb', 0),
    title: '[Gemini续聊] 奖励函数设计',
    messages: [
      { seq: 1, id: 'm1', sender: 'user', senderLabel: '你（Gemini 网页前情）', text: '如何设计内在奖励？' },
      { seq: 2, id: 'm2', sender: 'gemini_web', senderLabel: '✨ Gemini 官方网页端', text: '可以使用信息增益。' },
    ],
  };

  const importing = h.importGeminiConversation({ geminiId: 'gweb_123', createNew: true });
  assert.equal(h.pending[0].path, '/api/rooms/import-gemini-web');
  assert.equal(JSON.parse(h.pending[0].options.body).geminiId, 'gweb_123');
  h.pending[0].respond({ ok: true, importedCount: 2, room: importedRoom });
  await tick();
  h.pending.find((p) => p.path === '/api/rooms').respond({ ok: true, rooms: [importedRoom] });
  await tick();
  const detail = h.pending.find((p) => p.path.startsWith('/api/rooms/detail?roomId=room-gweb'));
  detail.respond({ ok: true, room: importedRoom });
  await importing;

  assert.equal(h.state.currentRoomId, 'room-gweb');
  assert.match(h.element('timeline').innerHTML, /Gemini 官方网页端/);
  assert.match(h.element('timeline').innerHTML, /可以使用信息增益/);
  assert.match(h.element('timeline').innerHTML, /msg-row gemini_web/);
});

test('Topic spaces render collapsible tree, auto-inherit multi-projects in room modal, and cycleFirstSpeaker passes explicit firstSpeaker', async () => {
  const h = harness();
  h.state.projects = [
    { name: 'frontend-app', cwd: 'C:\\workspace\\frontend-app', agyProjectId: 'p1', sources: ['Antigravity'] },
    { name: 'backend-api', cwd: 'C:\\workspace\\backend-api', agyProjectId: 'p2', sources: ['Antigravity', 'ChatGPT'] },
  ];
  h.state.spaces = [
    {
      id: 'space_fullstack',
      name: '全栈架构空间',
      projects: [
        { name: 'frontend-app', cwd: 'C:\\workspace\\frontend-app', agyProjectId: 'p1' },
        { name: 'backend-api', cwd: 'C:\\workspace\\backend-api', agyProjectId: 'p2' },
      ],
    },
  ];
  h.state.rooms = [
    { ...room('r-in-space', 3), title: '接口对齐', spaceId: 'space_fullstack', projectName: 'frontend-app + backend-api' },
    { ...room('r-loose', 1), title: '日常随聊', spaceId: '' },
  ];
  h.renderRoomList();
  assert.match(h.element('room-list').innerHTML, /全栈架构空间/);
  assert.match(h.element('room-list').innerHTML, /2项目/);
  assert.match(h.element('room-list').innerHTML, /未分组讨论/);

  // Opening New Room Modal under space_fullstack automatically pre-selects both frontend-app & backend-api
  h.openRoomModal({ defaultSpaceId: 'space_fullstack' });
  assert.equal(h.state.modalSelectedProjects.length, 2);

  // Cycling First-Speaker button: auto -> antigravity -> chatgpt
  assert.equal(h.state.firstSpeaker, 'auto');
  h.cycleFirstSpeaker();
  assert.equal(h.state.firstSpeaker, 'antigravity');
  assert.match(h.element('btn-first-speaker').textContent, /Antigravity 先/);
  h.cycleFirstSpeaker();
  assert.equal(h.state.firstSpeaker, 'chatgpt');
  assert.match(h.element('btn-first-speaker').textContent, /ChatGPT 先/);

  // Sending message forwards firstSpeaker: 'chatgpt' and does NOT render any 5-round cap text
  h.state.currentRoomId = 'r-in-space';
  h.state.currentRoom = { ...h.state.rooms[0], projects: h.state.spaces[0].projects };
  h.renderCurrentRoom();
  assert.match(h.element('current-room-sub').textContent, /多项目\(2\): frontend-app \+ backend-api/);

  h.element('prompt-input').value = '对比前后端接口契约';
  const sending = h.sendMessage();
  const payload = JSON.parse(h.pending[0].options.body);
  assert.equal(payload.firstSpeaker, 'chatgpt');
  h.pending[0].respond({ ok: false, error: 'done check' });
  await sending;
});

test('exportCurrentRoomMarkdown saves via backend API inside sandboxed Sidecar iframe and renders interactive export banner', async () => {
  const h = harness();
  h.state.currentRoomId = 'r-exp';
  h.state.currentRoom = {
    ...room('r-exp', 1),
    title: '导出测试群',
    messages: [
      { seq: 1, id: 'u1', sender: 'user', senderLabel: '你', text: '总结一下方案' },
      { seq: 2, id: 'a1', sender: 'antigravity', senderLabel: 'Antigravity', round: 1, text: '核心方案已收敛' },
    ],
  };

  const exporting = h.exportCurrentRoomMarkdown('downloads');
  assert.equal(h.element('btn-export').disabled, true);
  assert.equal(h.pending[0].path, '/api/rooms/export');
  const reqBody = JSON.parse(h.pending[0].options.body);
  assert.deepEqual(reqBody, { roomId: 'r-exp', target: 'downloads' });

  h.pending[0].respond({
    ok: true,
    exportId: 'exp_123',
    fileName: '导出测试群_三方讨论纪要_20261216_002500.md',
    savedPath: 'C:\\Downloads\\导出测试群_三方讨论纪要_20261216_002500.md',
    target: 'downloads',
    hasProjectDir: true,
    markdown: '# 导出测试群\n\n核心方案已收敛\n',
  });
  const res = await exporting;
  assert.equal(res.exportId, 'exp_123');
  assert.equal(h.element('btn-export').disabled, false);
  assert.match(h.element('toast-bar').innerHTML, /已导出 Markdown/);
  assert.match(h.element('toast-bar').innerHTML, /data-export-action="reveal"/);
  assert.match(h.element('toast-bar').innerHTML, /data-export-action="save-project"/);
  assert.match(h.element('toast-bar').innerHTML, /data-export-action="copy"/);
});
