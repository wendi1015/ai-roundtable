(function () {
  const state = {
    status: null,
    projects: [],
    rooms: [],
    currentRoomId: '',
    currentRoom: null,
    mode: 'both',
    pollTimer: null,
    lastRenderedSig: '',
    roomSelectionId: 0,
    roomRequestId: 0,
    roomAppliedRequestId: 0,
    roomListRequestId: 0,
    roomListAppliedRequestId: 0,
    syncedSelectorRoomId: '',
    pendingDeleteId: '',
    pendingDeleteTimer: null,
    pendingClearId: '',
    pendingClearTimer: null,
    pendingHeaderDeleteId: '',
    pendingHeaderDeleteTimer: null,
    toastTimer: null,
    geminiWebList: [],
    geminiExtDir: '',
    pendingGeminiDelId: '',
    pendingGeminiDelTimer: null,
    spaces: [],
    collapsedSpaces: {},
    firstSpeaker: 'auto',
    editingRoomId: '',
    editingSpaceId: '',
    pendingSpaceDelId: '',
    pendingSpaceDelTimer: null,
    modalSelectedProjects: [],
    spaceSelectedProjects: [],
    lastExport: null,
  };

  const AGY_FAMILY_LABELS = {
    'gemini-4-carbon': 'Gemini 4 Carbon',
    'gemini-4-argon': 'Gemini 4 Argon',
    'gemini-3.8-flash': 'Gemini 3.8 Flash',
    'claude-opus-5-5': 'Opus 5.5',
    pro: 'Pro',
    flash: 'Flash',
    flash_lite: 'Flash-Lite',
  };

  const THINKING_LABELS = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    ultra: 'Ultra',
  };

  function parseAgyModelId(modelId) {
    const raw = String(modelId || '').trim().toLowerCase();
    const m = raw.match(/^(gemini-4-carbon|gemini-4-argon|gemini-3\.8-flash|claude-opus-5-5)-(low|medium|high)$/);
    if (m) return { family: m[1], thinking: m[2], isLegacy: false };
    if (raw === 'pro' || raw === 'flash' || raw === 'flash_lite') {
      return { family: raw, thinking: '', isLegacy: true };
    }
    if (AGY_FAMILY_LABELS[raw]) {
      return { family: raw, thinking: 'high', isLegacy: false };
    }
    return { family: 'gemini-4-carbon', thinking: 'high', isLegacy: false };
  }

  function formatAgyModelLabel(modelId) {
    if (!modelId) return 'Gemini 4 Carbon (High)';
    const { family, thinking, isLegacy } = parseAgyModelId(modelId);
    const famLabel = AGY_FAMILY_LABELS[family] || modelId;
    if (isLegacy || !thinking) return famLabel;
    return `${famLabel} (${THINKING_LABELS[thinking] || thinking})`;
  }

  function formatGptModelLabel(model, thinking) {
    const m = String(model || '').trim();
    const t = String(thinking || '').trim().toLowerCase();
    const tLabel = THINKING_LABELS[t] || t;
    if (m && tLabel) return `${m} (${tLabel})`;
    if (m) return m;
    if (tLabel) return `思考: ${tLabel}`;
    return '';
  }

  const els = {
    sidebar: document.getElementById('sidebar'),
    btnToggleSidebar: document.getElementById('btn-toggle-sidebar'),
    btnCloseSidebar: document.getElementById('btn-close-sidebar'),
    statusAgy: document.getElementById('status-agy'),
    statusGpt: document.getElementById('status-gpt'),
    standaloneBox: document.getElementById('standalone-link-box'),
    btnNewSpace: document.getElementById('btn-new-space'),
    btnNewRoom: document.getElementById('btn-new-room'),
    roomList: document.getElementById('room-list'),
    roomTitle: document.getElementById('current-room-title'),
    roomSub: document.getElementById('current-room-sub'),
    btnEditRoom: document.getElementById('btn-edit-room'),
    btnImportGemini: document.getElementById('btn-import-gemini'),
    btnClear: document.getElementById('btn-clear'),
    btnSynthesize: document.getElementById('btn-synthesize'),
    btnExport: document.getElementById('btn-export'),
    btnDeleteRoom: document.getElementById('btn-delete-room'),
    toastBar: document.getElementById('toast-bar'),
    timeline: document.getElementById('timeline'),
    modeTabs: document.getElementById('mode-tabs'),
    btnFirstSpeaker: document.getElementById('btn-first-speaker'),
    agyOptsWrap: document.getElementById('agy-opts-wrap'),
    gptOptsWrap: document.getElementById('gpt-opts-wrap'),
    selectAgyModel: document.getElementById('select-agy-model'),
    selectAgyThinking: document.getElementById('select-agy-thinking'),
    selectGptModel: document.getElementById('select-gpt-model'),
    selectGptThinking: document.getElementById('select-gpt-thinking'),
    promptInput: document.getElementById('prompt-input'),
    btnStop: document.getElementById('btn-stop'),
    btnSend: document.getElementById('btn-send'),
    modalBackdrop: document.getElementById('modal-backdrop'),
    roomModalHeading: document.getElementById('room-modal-heading'),
    modalSpace: document.getElementById('modal-space'),
    modalProjectsList: document.getElementById('modal-projects-list'),
    modalCustomCwd: document.getElementById('modal-custom-cwd'),
    modalTitle: document.getElementById('modal-title'),
    btnModalClose: document.getElementById('btn-modal-close'),
    btnModalCancel: document.getElementById('btn-modal-cancel'),
    btnModalCreate: document.getElementById('btn-modal-create'),
    spaceModalBackdrop: document.getElementById('space-modal-backdrop'),
    spaceModalHeading: document.getElementById('space-modal-heading'),
    spaceModalName: document.getElementById('space-modal-name'),
    spaceProjectsList: document.getElementById('space-projects-list'),
    spaceCustomCwd: document.getElementById('space-custom-cwd'),
    btnSpaceModalClose: document.getElementById('btn-space-modal-close'),
    btnSpaceModalCancel: document.getElementById('btn-space-modal-cancel'),
    btnSpaceModalSave: document.getElementById('btn-space-modal-save'),
    geminiModalBackdrop: document.getElementById('gemini-modal-backdrop'),
    btnGeminiModalClose: document.getElementById('btn-gemini-modal-close'),
    geminiSearchInput: document.getElementById('gemini-search-input'),
    btnGeminiRefresh: document.getElementById('btn-gemini-refresh'),
    geminiConvList: document.getElementById('gemini-conv-list'),
    geminiPasteTitle: document.getElementById('gemini-paste-title'),
    geminiPasteText: document.getElementById('gemini-paste-text'),
    btnGeminiPasteImport: document.getElementById('btn-gemini-paste-import'),
  };

  async function apiFetch(path, options = {}, retried = false) {
    const isSidecarPane =
      window.sidecar &&
      typeof window.sidecar.fetch === 'function' &&
      window.location.search.includes('token=');

    let res;
    if (isSidecarPane) {
      res = await window.sidecar.fetch(path, options);
    } else {
      const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      if (window.__ROUNDTABLE_PAGE_TOKEN__) {
        headers['X-Roundtable-Token'] = window.__ROUNDTABLE_PAGE_TOKEN__;
      }
      res = await fetch(path, { ...options, headers });
      if (res.status === 401 && !retried) {
        try {
          const pageRes = await fetch('/');
          if (pageRes && pageRes.ok) {
            const html = await pageRes.text();
            const m = String(html || '').match(/window\.__ROUNDTABLE_PAGE_TOKEN__\s*=\s*["']([^"']+)["']/);
            if (m && m[1] && m[1] !== window.__ROUNDTABLE_PAGE_TOKEN__) {
              window.__ROUNDTABLE_PAGE_TOKEN__ = m[1];
              return apiFetch(path, options, true);
            }
          }
        } catch {}
      }
    }
    if (!res.ok) {
      const txt = await res.text();
      let msg = txt || `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(txt);
        if (parsed && parsed.error) msg = parsed.error;
      } catch {}
      throw new Error(msg);
    }
    return res.json();
  }

  function showToast(msg, isError = false) {
    const text = String(msg || '');
    if (els.toastBar) {
      els.toastBar.classList.remove('export-banner');
      els.toastBar.textContent = text;
      els.toastBar.classList.remove('hidden');
      if (isError) els.toastBar.classList.add('error');
      else els.toastBar.classList.remove('error');
      if (state.toastTimer) clearTimeout(state.toastTimer);
      state.toastTimer = setTimeout(() => {
        els.toastBar.classList.add('hidden');
      }, isError ? 5000 : 3200);
    }
    if (isError) {
      try {
        if (typeof alert === 'function') alert(text);
      } catch {}
    }
  }

  async function copyTextRobust(text) {
    const str = String(text || '');
    if (!str) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch {}
    try {
      if (document && typeof document.createElement === 'function' && document.body) {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.setAttribute('readonly', 'readonly');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
        ta.remove();
        return Boolean(ok);
      }
    } catch {}
    return false;
  }

  function showExportToast(exportRes) {
    if (!els.toastBar || !exportRes) return;
    els.toastBar.classList.remove('hidden', 'error');
    els.toastBar.classList.add('export-banner');
    const projBtn =
      exportRes.hasProjectDir && exportRes.target !== 'project'
        ? `<button type="button" class="toast-action-btn" data-export-action="save-project">📌 另存到项目目录</button>`
        : '';
    els.toastBar.innerHTML = `
      <div class="toast-export-info">
        <span>✅ 已导出 Markdown：</span>
        <code class="toast-path" title="${escapeHtml(exportRes.savedPath)}">${escapeHtml(exportRes.savedPath)}</code>
      </div>
      <div class="toast-export-actions">
        <button type="button" class="toast-action-btn" data-export-action="reveal">📂 打开所在文件夹</button>
        ${projBtn}
        <button type="button" class="toast-action-btn" data-export-action="copy">📋 复制全文</button>
        <button type="button" class="toast-close-btn" data-export-action="close" title="关闭">✕</button>
      </div>
    `;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      els.toastBar.classList.add('hidden');
      els.toastBar.classList.remove('export-banner');
    }, 15000);
  }

  function resetConfirmStates() {
    if (state.pendingDeleteTimer) clearTimeout(state.pendingDeleteTimer);
    if (state.pendingClearTimer) clearTimeout(state.pendingClearTimer);
    if (state.pendingHeaderDeleteTimer) clearTimeout(state.pendingHeaderDeleteTimer);
    state.pendingDeleteId = '';
    state.pendingDeleteTimer = null;
    state.pendingClearId = '';
    state.pendingClearTimer = null;
    state.pendingHeaderDeleteId = '';
    state.pendingHeaderDeleteTimer = null;
  }

  function syncHeaderActionButtons() {
    const hasRoom = Boolean(state.currentRoomId);
    if (els.btnEditRoom) {
      els.btnEditRoom.disabled = !hasRoom;
    }
    if (els.btnClear) {
      els.btnClear.disabled = !hasRoom;
      const confirmingClear = hasRoom && state.pendingClearId === state.currentRoomId;
      els.btnClear.textContent = confirmingClear ? '确认清空?' : '🧹 清空上下文';
      els.btnClear.classList.toggle('confirming', confirmingClear);
    }
    if (els.btnDeleteRoom) {
      els.btnDeleteRoom.disabled = !hasRoom;
      const confirmingDel = hasRoom && state.pendingHeaderDeleteId === state.currentRoomId;
      els.btnDeleteRoom.textContent = confirmingDel ? '确认删?' : '🗑 删除';
      els.btnDeleteRoom.classList.toggle('confirming', confirmingDel);
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Lightweight, safe, zero-CDN Markdown renderer
  function renderMarkdown(raw) {
    const src = String(raw || '').replace(/\r\n/g, '\n');
    const codeBlocks = [];
    const withPlaceholders = src.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      const langBadge = lang ? `<div style="font-size:11px;color:#94a3b8;margin-bottom:4px;">${escapeHtml(lang)}</div>` : '';
      codeBlocks.push(`<pre>${langBadge}<code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
      return `\u0000CODEBLOCK_${idx}\u0000`;
    });

    const lines = withPlaceholders.split('\n');
    const out = [];
    let inUl = false;
    let inOl = false;
    let inQuote = false;

    const closeLists = () => {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (inQuote) { out.push('</blockquote>'); inQuote = false; }
    };

    const inlineFmt = (s) => {
      let t = escapeHtml(s);
      t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
      t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      t = t.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      return t;
    };

    for (const line of lines) {
      const codeMatch = line.match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
      if (codeMatch) {
        closeLists();
        out.push(codeBlocks[Number(codeMatch[1])]);
        continue;
      }

      const trimmed = line.trim();
      if (!trimmed) {
        closeLists();
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,4})\s+(.*)$/);
      if (hMatch) {
        closeLists();
        const lvl = hMatch[1].length;
        out.push(`<h${lvl}>${inlineFmt(hMatch[2])}</h${lvl}>`);
        continue;
      }

      if (trimmed.startsWith('>')) {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (inOl) { out.push('</ol>'); inOl = false; }
        if (!inQuote) { out.push('<blockquote>'); inQuote = true; }
        out.push(`<p>${inlineFmt(trimmed.replace(/^>\s?/, ''))}</p>`);
        continue;
      } else if (inQuote) {
        out.push('</blockquote>');
        inQuote = false;
      }

      const ulMatch = trimmed.match(/^[-*+]\s+(.*)$/);
      if (ulMatch) {
        if (inOl) { out.push('</ol>'); inOl = false; }
        if (!inUl) { out.push('<ul>'); inUl = true; }
        out.push(`<li>${inlineFmt(ulMatch[1])}</li>`);
        continue;
      }

      const olMatch = trimmed.match(/^\d+\.\s+(.*)$/);
      if (olMatch) {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (!inOl) { out.push('<ol>'); inOl = true; }
        out.push(`<li>${inlineFmt(olMatch[1])}</li>`);
        continue;
      }

      closeLists();
      out.push(`<p>${inlineFmt(line)}</p>`);
    }

    closeLists();
    let html = out.join('\n');
    html = html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx) => codeBlocks[Number(idx)] || '');
    return html;
  }

  function fmtTime(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      return '';
    }
  }

  async function refreshStatusAndProjects() {
    try {
      const [st, pr, sp] = await Promise.all([
        apiFetch('/api/status'),
        apiFetch('/api/projects'),
        apiFetch('/api/spaces').catch(() => ({ spaces: [] })),
      ]);
      state.status = st;
      state.projects = pr.projects || [];
      state.spaces = sp.spaces || [];

      els.statusAgy.className = `status-pill ${st.antigravityReady ? 'ready' : 'offline'}`;
      els.statusAgy.innerHTML = `<i class="dot"></i> Antigravity ${st.antigravityReady ? '已连接' : '待启动'}`;

      els.statusGpt.className = `status-pill ${st.chatgptReady ? 'ready' : 'offline'}`;
      els.statusGpt.innerHTML = `<i class="dot"></i> ChatGPT ${st.chatgptReady ? '已连接' : '未检出'}`;

      if (st.standaloneUrl && !window.__ROUNDTABLE_STANDALONE__) {
        els.standaloneBox.innerHTML = `全屏网页版：<code>${escapeHtml(st.standaloneUrl)}</code>`;
      } else {
        els.standaloneBox.textContent = '双向会话自动同步至双端侧边栏';
      }

      renderModelOptions(st);
      renderRoomList();
    } catch (err) {
      console.error('status fetch error:', err);
    }
  }

  async function refreshSpacesList() {
    try {
      const sp = await apiFetch('/api/spaces');
      state.spaces = sp.spaces || [];
      renderRoomList();
    } catch {}
  }

  function renderModelOptions(st) {
    if (Array.isArray(st?.antigravityModels) && st.antigravityModels.length > 0) {
      const curAgy = els.selectAgyModel.value;
      els.selectAgyModel.innerHTML = st.antigravityModels
        .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`)
        .join('');
      if (curAgy) els.selectAgyModel.value = curAgy;
      if (!els.selectAgyModel.value) els.selectAgyModel.value = st.antigravityDefaults?.family || 'gemini-4-carbon';
    }
    if (Array.isArray(st?.chatgptModels)) {
      const curGpt = els.selectGptModel.value;
      const defMod = st.chatgptDefaults?.model ? `默认 (${st.chatgptDefaults.model})` : '默认模型';
      const opts = [`<option value="">${escapeHtml(defMod)}</option>`];
      for (const m of st.chatgptModels) {
        opts.push(`<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`);
      }
      els.selectGptModel.innerHTML = opts.join('');
      els.selectGptModel.value = curGpt || '';
    }
    if (Array.isArray(st?.chatgptThinkingLevels)) {
      const curThink = els.selectGptThinking.value;
      const defEff = st.chatgptDefaults?.thinkingLevel
        ? `默认 (${THINKING_LABELS[st.chatgptDefaults.thinkingLevel] || st.chatgptDefaults.thinkingLevel})`
        : '默认思考';
      const opts = [`<option value="">${escapeHtml(defEff)}</option>`];
      for (const t of st.chatgptThinkingLevels) {
        opts.push(`<option value="${escapeHtml(t.id)}">${escapeHtml(t.label)}</option>`);
      }
      els.selectGptThinking.innerHTML = opts.join('');
      els.selectGptThinking.value = curThink || '';
    }
  }

  function projKey(p) {
    return String(p?.cwd || p?.name || '').trim().toLowerCase();
  }

  function renderMultiProjectCheckboxes(containerEl, selectedList, prefix) {
    if (!containerEl) return;
    if (!state.projects || state.projects.length === 0) {
      containerEl.innerHTML = `<div style="padding:8px;color:var(--text-muted);font-size:11.5px;">暂未检出客户端登记项目，可在下方手动输入本地目录路径</div>`;
      return;
    }
    const selSet = new Set((selectedList || []).map(projKey).filter(Boolean));
    containerEl.innerHTML = state.projects
      .map((p, idx) => {
        const checked = selSet.has(projKey(p)) ? 'checked' : '';
        const srcTag = (p.sources || []).join('+');
        return `
          <label class="proj-chk-row">
            <input type="checkbox" data-proj-idx="${idx}" data-proj-scope="${prefix}" ${checked} />
            <span class="proj-chk-info">
              <span class="proj-chk-name">📁 ${escapeHtml(p.name)} ${srcTag ? `<small style="color:var(--text-muted);font-weight:400;">[${escapeHtml(srcTag)}]</small>` : ''}</span>
              <span class="proj-chk-path">${escapeHtml(p.cwd)}</span>
            </span>
          </label>
        `;
      })
      .join('');
  }

  function collectFinalProjects(selectedList, customCwdInput) {
    const out = [...(selectedList || [])];
    const seen = new Set(out.map(projKey).filter(Boolean));
    const rawExtra = String(customCwdInput?.value || '').trim();
    if (rawExtra) {
      for (const part of rawExtra.split(/[;\n]+/)) {
        const p = part.trim();
        if (!p) continue;
        const k = p.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          const base = p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
          out.push({ name: base, cwd: p, agyProjectId: '' });
        }
      }
    }
    return out;
  }

  function renderSingleRoomCardHtml(r) {
    const active = r.id === state.currentRoomId ? 'active' : '';
    const runningDot = r.activeRun ? '🟢 ' : '';
    const projLabel = r.projectName ? `📁 ${escapeHtml(r.projectName)}` : '🌐 全局';
    const confirming = state.pendingDeleteId === r.id;
    return `
      <div class="room-item ${active}" data-room-id="${escapeHtml(r.id)}">
        <div class="room-item-main">
          <div class="room-item-title">${runningDot}${escapeHtml(r.title)}</div>
          <div class="room-item-meta">
            <span>${projLabel}</span>
            <span>· ${r.messageCount || 0} 条</span>
          </div>
        </div>
        <button class="room-del-btn ${confirming ? 'confirming' : ''}" data-del-id="${escapeHtml(r.id)}" title="${confirming ? '再次点击确认删除该讨论群' : '删除该讨论群（点击两次确认）'}">${confirming ? '确认删?' : '🗑'}</button>
      </div>
    `;
  }

  async function refreshRoomList() {
    const requestId = ++state.roomListRequestId;
    const selectionId = state.roomSelectionId;
    const res = await apiFetch('/api/rooms');
    if (requestId < state.roomListAppliedRequestId) return;
    state.roomListAppliedRequestId = requestId;
    state.rooms = res.rooms || [];
    renderRoomList();

    if (!state.currentRoomId && state.rooms.length > 0) {
      await selectRoom(state.rooms[0].id);
    } else if (state.rooms.length === 0 && selectionId === state.roomSelectionId) {
      setCurrentRoomSelection('');
    }
  }

  function renderRoomList() {
    if (state.spaces.length === 0) {
      if (state.rooms.length === 0) {
        els.roomList.innerHTML = `<div style="padding:14px 8px;color:var(--text-muted);font-size:12px;text-align:center;">暂无讨论群，可新建主题空间或新建讨论群</div>`;
        return;
      }
      els.roomList.innerHTML = state.rooms.map(renderSingleRoomCardHtml).join('');
      return;
    }

    const spaceIdSet = new Set(state.spaces.map((s) => s.id));
    const blocks = [];

    for (const sp of state.spaces) {
      const spRooms = state.rooms.filter((r) => r.spaceId === sp.id);
      const collapsed = Boolean(state.collapsedSpaces[sp.id]);
      const arrow = collapsed ? '▸' : '▾';
      const pCount = Array.isArray(sp.projects) ? sp.projects.length : 0;
      const pNames = pCount > 0 ? sp.projects.map((p) => p.name || p.cwd).join(' + ') : '未绑默认项目';
      const confirmingSpDel = state.pendingSpaceDelId === sp.id;
      blocks.push(`
        <div class="space-group">
          <div class="space-header" data-space-toggle="${escapeHtml(sp.id)}" title="关联项目：${escapeHtml(pNames)}">
            <div class="space-header-main">
              <span style="font-size:11px;color:var(--text-muted);">${arrow}</span>
              <span class="space-name">📁 ${escapeHtml(sp.name)}</span>
              <span class="space-badge">${pCount > 0 ? `${pCount}项目 · ` : ''}${spRooms.length}</span>
            </div>
            <div class="space-header-btns">
              <button type="button" class="space-mini-btn" data-space-new-room="${escapeHtml(sp.id)}" title="在此主题空间下新建讨论群（自动继承空间项目）">＋</button>
              <button type="button" class="space-mini-btn" data-space-edit="${escapeHtml(sp.id)}" title="编辑主题空间名称与关联项目">✎</button>
              <button type="button" class="space-mini-btn ${confirmingSpDel ? 'confirming' : ''}" data-space-del="${escapeHtml(sp.id)}" title="解散主题空间（内部讨论群会保留到未分组）">${confirmingSpDel ? '确认删?' : '🗑'}</button>
            </div>
          </div>
          ${
            collapsed
              ? ''
              : `<div class="space-rooms">${
                  spRooms.length
                    ? spRooms.map(renderSingleRoomCardHtml).join('')
                    : `<div class="space-empty-tip">暂无讨论群，点击右上「＋」创建</div>`
                }</div>`
          }
        </div>
      `);
    }

    const ungrouped = state.rooms.filter((r) => !r.spaceId || !spaceIdSet.has(r.spaceId));
    if (ungrouped.length > 0) {
      const collapsedUngrouped = Boolean(state.collapsedSpaces.__ungrouped__);
      blocks.push(`
        <div class="space-group">
          <div class="space-header" data-space-toggle="__ungrouped__">
            <div class="space-header-main">
              <span style="font-size:11px;color:var(--text-muted);">${collapsedUngrouped ? '▸' : '▾'}</span>
              <span class="space-name">🗂 未分组讨论</span>
              <span class="space-badge">${ungrouped.length}</span>
            </div>
          </div>
          ${collapsedUngrouped ? '' : `<div class="space-rooms">${ungrouped.map(renderSingleRoomCardHtml).join('')}</div>`}
        </div>
      `);
    }

    els.roomList.innerHTML = blocks.join('');
  }

  function setCurrentRoomSelection(roomId) {
    resetConfirmStates();
    state.currentRoomId = roomId;
    state.currentRoom = null;
    state.syncedSelectorRoomId = '';
    state.roomSelectionId++;
    state.roomRequestId++;
    state.lastRenderedSig = '';
    renderRoomList();
    renderCurrentRoom(true);
  }

  async function selectRoom(roomId) {
    setCurrentRoomSelection(roomId);
    await pollCurrentRoom(true);
    if (window.innerWidth <= 720) {
      els.sidebar.classList.add('collapsed');
    }
  }

  async function pollCurrentRoom(forceScroll = false) {
    const roomId = state.currentRoomId;
    if (!roomId) return;
    const selectionId = state.roomSelectionId;
    const requestId = ++state.roomRequestId;
    try {
      const res = await apiFetch(`/api/rooms/detail?roomId=${encodeURIComponent(roomId)}`);
      // Pending requests must not starve updates; only an applied newer response can supersede this one.
      if (selectionId !== state.roomSelectionId || roomId !== state.currentRoomId) return;
      if (requestId < state.roomAppliedRequestId) return;
      if (!res.ok || !res.room || res.room.id !== roomId) return;
      state.roomAppliedRequestId = requestId;
      state.currentRoom = res.room;
      renderCurrentRoom(forceScroll);
    } catch (err) {
      console.error('poll room error:', err);
    }
  }

  function renderCurrentRoom(forceScroll = false) {
    syncHeaderActionButtons();
    const room = state.currentRoom;
    const inheritsModel = Boolean(room?.antigravityConversationId);
    const lockAgy = inheritsModel || Boolean(!room && state.currentRoomId);
    els.selectAgyModel.disabled = lockAgy;
    els.selectAgyThinking.disabled = lockAgy;
    const lockTip = inheritsModel
      ? '当前 Antigravity 会话已锁定建群时的模型与思考等级；如需切换请点击顶部「🧹 清空上下文」或新建三方讨论群。'
      : '选择新 Antigravity 会话使用的具体模型与思考等级';
    els.selectAgyModel.title = lockTip;
    els.selectAgyThinking.title = lockTip;

    if (room && (inheritsModel || state.syncedSelectorRoomId !== room.id)) {
      if (room.agyModel) {
        const parsed = parseAgyModelId(room.agyModel);
        els.selectAgyModel.value = parsed.family;
        if (parsed.thinking) els.selectAgyThinking.value = parsed.thinking;
      }
      if (state.syncedSelectorRoomId !== room.id) {
        els.selectGptModel.value = room.gptModel || '';
        els.selectGptThinking.value = room.gptThinking || '';
        state.syncedSelectorRoomId = room.id;
      }
    }

    if (!room) {
      els.roomTitle.textContent = 'AI 三方圆桌讨论室';
      els.roomSub.textContent = '你 + Google Antigravity + ChatGPT 实时同屏协作';
      els.btnStop.classList.add('hidden');
      els.timeline.innerHTML = buildEmptyGuideHtml();
      bindStarterCards();
      return;
    }

    els.roomTitle.textContent = room.title;
    const subParts = [];
    if (room.spaceId) {
      const sp = state.spaces.find((s) => s.id === room.spaceId);
      if (sp) subParts.push(`📂 空间: ${sp.name}`);
    }
    const roomProjs =
      Array.isArray(room.projects) && room.projects.length > 0
        ? room.projects
        : room.cwd || room.projectName
        ? [{ name: room.projectName || room.cwd, cwd: room.cwd || '' }]
        : [];
    if (roomProjs.length > 1) {
      subParts.push(`📁 多项目(${roomProjs.length}): ${roomProjs.map((p) => p.name || p.cwd).join(' + ')}`);
    } else if (roomProjs.length === 1) {
      subParts.push(`📁 ${roomProjs[0].name || roomProjs[0].cwd}${roomProjs[0].cwd && roomProjs[0].name !== roomProjs[0].cwd ? ' (' + roomProjs[0].cwd + ')' : ''}`);
    }
    const agyLabel = formatAgyModelLabel(room.agyModel);
    if (room.antigravityConversationId) {
      subParts.push(`Antigravity 会话: ${room.antigravityConversationId.slice(0, 8)} · ${agyLabel}`);
    } else {
      subParts.push(`Antigravity 待建会话: ${agyLabel}`);
    }
    const gptLabel = formatGptModelLabel(room.gptModel, room.gptThinking);
    if (room.chatgptThreadId) {
      subParts.push(`ChatGPT 会话: ${room.chatgptThreadId.slice(0, 8)}${gptLabel ? ' · ' + gptLabel : ''}`);
    }
    els.roomSub.textContent = subParts.join('  |  ') || '未绑定特定本地目录 · 新消息将自动建立双端持久会话';

    const run = room.activeRun;
    if (run) {
      els.btnStop.classList.remove('hidden');
      els.promptInput.placeholder = '讨论进行中，随时输入并回车即可中途插嘴补充要求（当前发言方将按新要求重新作答）……';
    } else {
      els.btnStop.classList.add('hidden');
      els.promptInput.placeholder = '输入议题开启交替讨论（双方双向确认收敛后自动停止，Enter 发送，Shift+Enter 换行）……';
    }

    const elapsedRunSec = run?.startedAt ? Math.max(1, Math.floor((Date.now() - run.startedAt) / 1000)) : 0;
    const sig = JSON.stringify({
      id: room.id,
      msgCount: room.messages.length,
      lastSeq: room.messages[room.messages.length - 1]?.seq || 0,
      run,
      elapsedBucket: run ? elapsedRunSec : 0,
    });
    if (sig === state.lastRenderedSig && !forceScroll) return;

    const nearBottom =
      forceScroll ||
      els.timeline.scrollHeight - els.timeline.scrollTop - els.timeline.clientHeight < 140;
    state.lastRenderedSig = sig;

    if (room.messages.length === 0 && !run) {
      els.timeline.innerHTML = buildEmptyGuideHtml();
      bindStarterCards();
      return;
    }

    const htmlItems = room.messages.map((m) => renderMessageBubble(m));

    if (run && Array.isArray(run.pendingAgents)) {
      for (const ag of run.pendingAgents) {
        const isAgy = ag === 'antigravity';
        const avatar = isAgy ? '🤖' : '🧠';
        const name = isAgy
          ? `Antigravity · ${agyLabel}`
          : `ChatGPT${gptLabel ? ' · ' + gptLabel : ''}`;
        const roundTxt =
          run.mode === 'both'
            ? run.convergenceCount >= 1
              ? `第 ${run.currentRound} 轮交替发言 · 对方已提议收敛，正在做双向确认`
              : `第 ${run.currentRound} 轮交替发言（双向确认收敛后自动停止）`
            : '正在思考与回复';
        const activity = run.liveActivity?.[ag] ? ` · ${escapeHtml(run.liveActivity[ag])}` : '';
        htmlItems.push(`
          <div class="msg-row ${ag}">
            <div class="avatar ${ag}">${avatar}</div>
            <div class="bubble">
              <div class="thinking-card">
                <span class="spinner"></span>
                <span><strong>${escapeHtml(name)}</strong> ${roundTxt}（已耗时 ${elapsedRunSec}s）${activity}</span>
              </div>
            </div>
          </div>
        `);
      }
    }

    els.timeline.innerHTML = htmlItems.join('');

    if (nearBottom) {
      els.timeline.scrollTop = els.timeline.scrollHeight;
    }
  }

  function renderMessageBubble(m) {
    if (m.sender === 'user') {
      const userLabel = m.senderLabel && m.senderLabel !== '你' ? m.senderLabel : '你';
      return `
        <div class="msg-row user">
          <div class="bubble">
            <div class="bubble-head" style="margin-bottom:4px;opacity:0.85;">
              <span class="speaker-name" style="color:#fff;">👤 ${escapeHtml(userLabel)}</span>
              <span style="font-size:11px;">${fmtTime(m.createdAt)}</span>
            </div>
            <div class="md-body">${renderMarkdown(m.text)}</div>
          </div>
          <div class="avatar user">你</div>
        </div>
      `;
    }

    const isAgy = m.sender === 'antigravity';
    const isGpt = m.sender === 'chatgpt';
    const isGweb = m.sender === 'gemini_web';
    const isNote = m.sender === 'system_note';
    const avatar = isAgy ? '🤖' : isGpt ? '🧠' : isGweb ? '✨' : isNote ? '🔔' : '⚠️';
    const roundBadge =
      m.round && m.round >= 1 && (isAgy || isGpt)
        ? `<span class="badge">第 ${m.round} 轮</span>`
        : '';
    const convBadge =
      m.convergenceState === 'confirmed'
        ? `<span class="badge badge-converged">✓ 确认收敛 · 自动停止</span>`
        : m.convergenceState === 'proposed'
        ? `<span class="badge badge-propose">提议收敛</span>`
        : '';
    const elapsedBadge = m.elapsedSec ? `<span>⏱ ${m.elapsedSec}s</span>` : '';

    let toolsHtml = '';
    if (Array.isArray(m.toolsUsed) && m.toolsUsed.length > 0) {
      const items = m.toolsUsed.map((t) => `<li><code>${escapeHtml(t)}</code></li>`).join('');
      toolsHtml = `
        <details class="tools-details">
          <summary>🔍 本轮自动查阅了 ${m.toolsUsed.length} 处项目上下文</summary>
          <ul>${items}</ul>
        </details>
      `;
    }

    const canRecoverAgy =
      m.sender === 'system_error' &&
      Boolean(state.currentRoom?.antigravityConversationId) &&
      (m.recoverableAgent === 'antigravity' || String(m.senderLabel || '').includes('Antigravity'));

    const recoverHtml = canRecoverAgy
      ? `
        <div class="recover-actions">
          <button type="button" class="primary-btn recover-btn" data-recover-id="${escapeHtml(m.id)}" data-recover-relay="1">🔄 收回后台回复并继续接力</button>
          <button type="button" class="ghost-btn recover-btn" data-recover-id="${escapeHtml(m.id)}" data-recover-relay="0">📥 仅收回回复</button>
        </div>
      `
      : '';

    return `
      <div class="msg-row ${escapeHtml(m.sender)}">
        <div class="avatar ${escapeHtml(m.sender)}">${avatar}</div>
        <div class="bubble">
          <div class="bubble-head">
            <span class="speaker-name">
              ${escapeHtml(m.senderLabel || m.sender)}
              ${roundBadge}
              ${convBadge}
            </span>
            <span class="bubble-meta">
              ${elapsedBadge}
              <span>${fmtTime(m.createdAt)}</span>
              <button class="copy-btn" data-copy-seq="${m.seq}">复制</button>
            </span>
          </div>
          ${toolsHtml}
          <div class="md-body">${renderMarkdown(m.text)}</div>
          ${recoverHtml}
        </div>
      </div>
    `;
  }

  function buildEmptyGuideHtml() {
    return `
      <div class="empty-guide">
        <h2>⚡ 开启你 + Antigravity + ChatGPT 三方实时群聊</h2>
        <p>支持<strong>主题空间分层管理</strong>与<strong>多项目联合上下文</strong>（如同时关联 frontend-app 与 backend-api），支持一键指定<strong>由哪一方率先发言</strong>。全程严格交替轮换发言，<strong>无轮次上限，双方双向确认无异议后自动停止</strong>，讨论中可随时插嘴引导。</p>
        <div class="starter-grid">
          <div class="starter-card" data-prompt="请结合当前绑定项目目录下的 AGENTS.md 和代码进展，梳理当前核心问题并交替推演改进方案，直到你们双方对落地步骤达成一致。">
            <strong>📂 结合本地项目工作区交替推演</strong>
            <span>双方共享只读代码视野，交替审查与补充，达成双向共识后自动收束</span>
          </div>
          <div class="starter-card" data-prompt="圆桌接力测试：Antigravity 先说一个 50 以内的正整数，ChatGPT 将其乘以 2 再加 3，双方核对结果无误后收敛结束。">
            <strong>🔢 交替接力 / 规则校验 / 脑暴共创</strong>
            <span>严格一替一棒轮换发言，零预设八股模板，你可随时中途插嘴改规则</span>
          </div>
          <div class="starter-card" data-prompt="我想设计一组消融实验验证核心模块的有效性，在单卡算力受限的前提下，你们建议怎么设计对比组？请交替讨论并收敛出一份精简方案。">
            <strong>🧪 架构与实验方案双向收敛</strong>
            <span>一方提议收敛后须经另一方确认无异议才停，避免单方草率收尾</span>
          </div>
        </div>
      </div>
    `;
  }

  function bindStarterCards() {
    document.querySelectorAll('.starter-card').forEach((el) => {
      el.addEventListener('click', () => {
        els.promptInput.value = el.getAttribute('data-prompt') || '';
        els.promptInput.focus();
      });
    });
  }

  async function sendMessage(overrideMode = '') {
    if (els.btnSend.disabled) return;
    const mode = overrideMode || state.mode;
    const text = els.promptInput.value.trim();
    if (!text && mode !== 'synthesize') return;

    let targetRoomId = state.currentRoomId;
    let selectionId = state.roomSelectionId;
    const inheritsAgy = Boolean(state.currentRoom?.antigravityConversationId) || Boolean(targetRoomId && !state.currentRoom);
    const rawAgyFamily = els.selectAgyModel.value || 'gemini-4-carbon';
    const isLegacyTier = rawAgyFamily === 'pro' || rawAgyFamily === 'flash' || rawAgyFamily === 'flash_lite';
    const agyModel = inheritsAgy ? undefined : rawAgyFamily;
    const agyThinking = inheritsAgy || isLegacyTier ? undefined : (els.selectAgyThinking.value || 'high');
    const gptModel = els.selectGptModel.value || '';
    const gptThinking = els.selectGptThinking.value || '';
    els.btnSend.disabled = true;
    if (mode !== 'synthesize') els.promptInput.value = '';
    try {
      if (!targetRoomId) {
        const created = await apiFetch('/api/rooms/create', {
          method: 'POST',
          body: JSON.stringify({
            title: text.slice(0, 24),
            agyModel,
            agyThinking,
            gptModel,
            gptThinking,
          }),
        });
        if (!created.ok || !created.room) throw new Error(created.error || '创建讨论室失败');
        targetRoomId = created.room.id;
        if (selectionId === state.roomSelectionId) {
          setCurrentRoomSelection(targetRoomId);
          selectionId = state.roomSelectionId;
        }
      }

      const res = await apiFetch('/api/rooms/send', {
        method: 'POST',
        body: JSON.stringify({
          roomId: targetRoomId,
          text: mode === 'synthesize' ? '' : text,
          mode,
          firstSpeaker: mode === 'both' && state.firstSpeaker !== 'auto' ? state.firstSpeaker : undefined,
          agyModel,
          agyThinking,
          gptModel,
          gptThinking,
        }),
      });

      if (!res.ok) throw new Error(res.error || '发送消息失败');
      if (selectionId === state.roomSelectionId && targetRoomId === state.currentRoomId) {
        // The send response can predate a concurrent poll; fetch details after acceptance.
        await pollCurrentRoom(true);
      }
      await refreshRoomList();
    } catch (err) {
      showToast(`发送失败: ${err.message}`, true);
    } finally {
      els.btnSend.disabled = false;
    }
  }

  function buildFallbackExportMarkdown(r) {
    const lines = [
      `# ${r.title}`,
      '',
      `- **关联项目**: ${r.projectName || '未绑定'} ${r.cwd ? `(\`${r.cwd}\`)` : ''}`,
      `- **Antigravity conversation_id**: \`${r.antigravityConversationId || '无'}\``,
      `- **ChatGPT thread_id**: \`${r.chatgptThreadId || '无'}\``,
      `- **导出时间**: ${new Date().toLocaleString('zh-CN')}`,
      '',
      '---',
      '',
    ];
    for (const m of r.messages) {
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
      lines.push(`## ${icon} ${m.senderLabel || m.sender}${rtag} — ${fmtTime(m.createdAt)}`);
      lines.push('');
      lines.push(m.text);
      lines.push('');
      lines.push('---');
      lines.push('');
    }
    return lines.join('\n');
  }

  async function exportCurrentRoomMarkdown(target = 'downloads') {
    const targetMode = target === 'project' ? 'project' : 'downloads';
    const r = state.currentRoom;
    if (!state.currentRoomId || !r || !Array.isArray(r.messages) || !r.messages.length) {
      showToast('当前讨论群暂无可导出的消息。', true);
      return null;
    }
    const origText = els.btnExport ? els.btnExport.textContent : '📥 导出 .md';
    if (els.btnExport) {
      els.btnExport.disabled = true;
      els.btnExport.textContent = '⏳ 导出中...';
    }
    try {
      const res = await apiFetch('/api/rooms/export', {
        method: 'POST',
        body: JSON.stringify({ roomId: state.currentRoomId, target: targetMode }),
      });
      if (!res || !res.ok) throw new Error((res && res.error) || '导出失败');
      state.lastExport = { ...res, roomId: state.currentRoomId };
      showExportToast(state.lastExport);
      return state.lastExport;
    } catch (err) {
      // Fallback for non-sandboxed browser tabs if backend save fails
      const isSidecarPane =
        window.sidecar &&
        typeof window.sidecar.fetch === 'function' &&
        window.location.search.includes('token=');
      if (!isSidecarPane && typeof Blob === 'function' && typeof URL !== 'undefined' && document?.body) {
        try {
          const md = buildFallbackExportMarkdown(r);
          const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
          const objUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = objUrl;
          a.download = `${String(r.title || '三方讨论').replace(/[\\/:*?"<>|]/g, '_')}_三方讨论纪要.md`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
          showToast('已触发浏览器下载 .md 文件');
          return null;
        } catch {}
      }
      showToast(`导出失败: ${err.message}`, true);
      return null;
    } finally {
      if (els.btnExport) {
        els.btnExport.disabled = false;
        els.btnExport.textContent = origText || '📥 导出 .md';
      }
    }
  }

  // Event Listeners
  els.btnToggleSidebar.addEventListener('click', () => {
    els.sidebar.classList.toggle('collapsed');
  });
  els.btnCloseSidebar.addEventListener('click', () => {
    els.sidebar.classList.add('collapsed');
  });

  function syncFirstSpeakerButton() {
    if (!els.btnFirstSpeaker) return;
    if (els.btnFirstSpeaker.style) {
      els.btnFirstSpeaker.style.display = state.mode === 'both' ? 'inline-flex' : 'none';
    }
    if (state.firstSpeaker === 'antigravity') {
      els.btnFirstSpeaker.textContent = '🤖 Antigravity 先';
      els.btnFirstSpeaker.className = 'first-speaker-btn agy-first';
    } else if (state.firstSpeaker === 'chatgpt') {
      els.btnFirstSpeaker.textContent = '🧠 ChatGPT 先';
      els.btnFirstSpeaker.className = 'first-speaker-btn gpt-first';
    } else {
      els.btnFirstSpeaker.textContent = '⚡ 首发: 自动';
      els.btnFirstSpeaker.className = 'first-speaker-btn';
    }
  }

  function cycleFirstSpeaker() {
    const order = ['auto', 'antigravity', 'chatgpt'];
    const idx = order.indexOf(state.firstSpeaker);
    state.firstSpeaker = order[(idx + 1) % order.length];
    syncFirstSpeakerButton();
  }

  if (els.btnFirstSpeaker) {
    els.btnFirstSpeaker.addEventListener('click', () => cycleFirstSpeaker());
  }

  els.modeTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.mode-tab');
    if (!btn) return;
    state.mode = btn.dataset.mode;
    document.querySelectorAll('.mode-tab').forEach((b) => b.classList.toggle('active', b === btn));
    if (els.agyOptsWrap?.style) els.agyOptsWrap.style.display = state.mode === 'chatgpt' ? 'none' : 'inline-flex';
    if (els.gptOptsWrap?.style) els.gptOptsWrap.style.display = state.mode === 'antigravity' ? 'none' : 'inline-flex';
    syncFirstSpeakerButton();
  });

  els.btnSend.addEventListener('click', () => sendMessage());
  els.promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });

  els.btnStop.addEventListener('click', async () => {
    if (!state.currentRoomId) return;
    await apiFetch('/api/rooms/stop', {
      method: 'POST',
      body: JSON.stringify({ roomId: state.currentRoomId }),
    });
    await pollCurrentRoom();
  });

  async function deleteRoomById(delId) {
    if (!delId) return;
    resetConfirmStates();
    try {
      const res = await apiFetch('/api/rooms/delete', {
        method: 'POST',
        body: JSON.stringify({ roomId: delId }),
      });
      if (res && res.ok === false) throw new Error(res.error || '删除失败');
      if (state.currentRoomId === delId) {
        setCurrentRoomSelection('');
      }
      await refreshRoomList();
      showToast('已删除该讨论群记录（客户端侧边栏历史会话不受影响）');
    } catch (err) {
      renderRoomList();
      syncHeaderActionButtons();
      showToast(`删除失败: ${err.message}`, true);
    }
  }

  async function clearRoomContext(roomId) {
    const targetId = roomId || state.currentRoomId;
    if (!targetId) return;
    resetConfirmStates();
    try {
      const res = await apiFetch('/api/rooms/clear', {
        method: 'POST',
        body: JSON.stringify({ roomId: targetId }),
      });
      if (!res || !res.ok) throw new Error(res?.error || '清空上下文失败');
      if (state.currentRoomId === targetId && res.room) {
        state.currentRoom = res.room;
        state.syncedSelectorRoomId = '';
        state.lastRenderedSig = '';
        renderCurrentRoom(true);
      }
      await refreshRoomList();
      showToast('已清空上下文，下一条消息将开启全新的双端会话（不污染新议题）');
    } catch (err) {
      syncHeaderActionButtons();
      showToast(`清空失败: ${err.message}`, true);
    }
  }

  async function handleSidebarDeleteClick(delId) {
    if (!delId) return;
    if (state.pendingDeleteId !== delId) {
      if (state.pendingDeleteTimer) clearTimeout(state.pendingDeleteTimer);
      state.pendingDeleteId = delId;
      renderRoomList();
      state.pendingDeleteTimer = setTimeout(() => {
        if (state.pendingDeleteId === delId) {
          state.pendingDeleteId = '';
          renderRoomList();
        }
      }, 3500);
      return;
    }
    await deleteRoomById(delId);
  }

  async function handleHeaderClearClick() {
    const targetId = state.currentRoomId;
    if (!targetId) return;
    if (state.pendingClearId !== targetId) {
      if (state.pendingClearTimer) clearTimeout(state.pendingClearTimer);
      state.pendingClearId = targetId;
      syncHeaderActionButtons();
      state.pendingClearTimer = setTimeout(() => {
        if (state.pendingClearId === targetId) {
          state.pendingClearId = '';
          syncHeaderActionButtons();
        }
      }, 3500);
      return;
    }
    await clearRoomContext(targetId);
  }

  async function handleHeaderDeleteClick() {
    const targetId = state.currentRoomId;
    if (!targetId) return;
    if (state.pendingHeaderDeleteId !== targetId) {
      if (state.pendingHeaderDeleteTimer) clearTimeout(state.pendingHeaderDeleteTimer);
      state.pendingHeaderDeleteId = targetId;
      syncHeaderActionButtons();
      state.pendingHeaderDeleteTimer = setTimeout(() => {
        if (state.pendingHeaderDeleteId === targetId) {
          state.pendingHeaderDeleteId = '';
          syncHeaderActionButtons();
        }
      }, 3500);
      return;
    }
    await deleteRoomById(targetId);
  }

  if (els.btnClear) els.btnClear.addEventListener('click', () => handleHeaderClearClick());
  if (els.btnDeleteRoom) els.btnDeleteRoom.addEventListener('click', () => handleHeaderDeleteClick());
  els.btnSynthesize.addEventListener('click', () => sendMessage('synthesize'));
  els.btnExport.addEventListener('click', () => exportCurrentRoomMarkdown('downloads'));
  if (els.toastBar) {
    els.toastBar.addEventListener('click', async (e) => {
      const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-export-action]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-export-action');
      if (act === 'close') {
        els.toastBar.classList.add('hidden');
        els.toastBar.classList.remove('export-banner');
        return;
      }
      if (act === 'reveal' && state.lastExport?.exportId) {
        try {
          await apiFetch('/api/rooms/reveal-export', {
            method: 'POST',
            body: JSON.stringify({ exportId: state.lastExport.exportId }),
          });
        } catch (err) {
          showToast(`打开文件夹失败: ${err.message}`, true);
        }
        return;
      }
      if (act === 'save-project') {
        await exportCurrentRoomMarkdown('project');
        return;
      }
      if (act === 'copy' && state.lastExport?.markdown) {
        const ok = await copyTextRobust(state.lastExport.markdown);
        if (ok) {
          btn.textContent = '✅ 已复制';
          setTimeout(() => {
            btn.textContent = '📋 复制全文';
          }, 1800);
        } else {
          showToast('当前环境剪贴板受限，请直接点击「打开所在文件夹」获取 .md 文件', true);
        }
      }
    });
  }

  async function handleSpaceDeleteClick(spaceId) {
    if (!spaceId) return;
    if (state.pendingSpaceDelId !== spaceId) {
      if (state.pendingSpaceDelTimer) clearTimeout(state.pendingSpaceDelTimer);
      state.pendingSpaceDelId = spaceId;
      renderRoomList();
      state.pendingSpaceDelTimer = setTimeout(() => {
        if (state.pendingSpaceDelId === spaceId) {
          state.pendingSpaceDelId = '';
          renderRoomList();
        }
      }, 3500);
      return;
    }
    state.pendingSpaceDelId = '';
    try {
      const res = await apiFetch('/api/spaces/delete', {
        method: 'POST',
        body: JSON.stringify({ spaceId }),
      });
      state.spaces = res.spaces || [];
      await refreshRoomList();
      if (state.currentRoom && state.currentRoom.spaceId === spaceId) {
        await pollCurrentRoom(false);
      }
      showToast('已解散该主题空间，原有讨论群已安全移回「未分组讨论」');
    } catch (err) {
      showToast(`删除空间失败: ${err.message}`, true);
    }
  }

  els.roomList.addEventListener('click', async (e) => {
    const spNewRoom = e.target.closest('[data-space-new-room]');
    if (spNewRoom) {
      e.stopPropagation();
      openRoomModal({ defaultSpaceId: spNewRoom.getAttribute('data-space-new-room') });
      return;
    }
    const spEdit = e.target.closest('[data-space-edit]');
    if (spEdit) {
      e.stopPropagation();
      const sp = state.spaces.find((s) => s.id === spEdit.getAttribute('data-space-edit'));
      if (sp) openSpaceModal({ editSpace: sp });
      return;
    }
    const spDel = e.target.closest('[data-space-del]');
    if (spDel) {
      e.stopPropagation();
      await handleSpaceDeleteClick(spDel.getAttribute('data-space-del'));
      return;
    }
    const spToggle = e.target.closest('[data-space-toggle]');
    if (spToggle) {
      const sid = spToggle.getAttribute('data-space-toggle');
      state.collapsedSpaces[sid] = !state.collapsedSpaces[sid];
      renderRoomList();
      return;
    }
    const delBtn = e.target.closest('[data-del-id]');
    if (delBtn) {
      e.stopPropagation();
      const delId = delBtn.getAttribute('data-del-id');
      await handleSidebarDeleteClick(delId);
      return;
    }
    const item = e.target.closest('[data-room-id]');
    if (item) {
      await selectRoom(item.getAttribute('data-room-id'));
    }
  });

  els.timeline.addEventListener('click', async (e) => {
    const recBtn = e.target.closest('[data-recover-id]');
    if (recBtn && state.currentRoomId) {
      const errorMsgId = recBtn.getAttribute('data-recover-id') || '';
      const continueRelay = recBtn.getAttribute('data-recover-relay') === '1';
      recBtn.disabled = true;
      try {
        const res = await apiFetch('/api/rooms/recover', {
          method: 'POST',
          body: JSON.stringify({ roomId: state.currentRoomId, errorMsgId, continueRelay }),
        });
        if (!res.ok) throw new Error(res.error || '尚未检测到已完成回复');
        await pollCurrentRoom(true);
        await refreshRoomList();
        showToast(
          res.relayStarted
            ? '已成功收回 Antigravity 后台回复，并自动交棒给 ChatGPT 继续讨论！'
            : '已成功收回 Antigravity 后台完整回复！'
        );
      } catch (err) {
        showToast(err.message, true);
      } finally {
        recBtn.disabled = false;
      }
      return;
    }

    const copyBtn = e.target.closest('[data-copy-seq]');
    if (!copyBtn || !state.currentRoom) return;
    const seq = Number(copyBtn.getAttribute('data-copy-seq'));
    const msg = state.currentRoom.messages.find((x) => x.seq === seq);
    if (msg) {
      await navigator.clipboard.writeText(msg.text);
      const orig = copyBtn.textContent;
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = orig; }, 1200);
    }
  });

  // Room & Space Modal controls
  function populateSpaceSelectOptions(selectedSpaceId = '') {
    if (!els.modalSpace) return;
    const opts = ['<option value="">🗂 不归属特定空间（未分组讨论）</option>'];
    for (const sp of state.spaces) {
      const pCount = Array.isArray(sp.projects) ? sp.projects.length : 0;
      opts.push(
        `<option value="${escapeHtml(sp.id)}">📁 ${escapeHtml(sp.name)}${pCount ? `（含 ${pCount} 个默认项目）` : ''}</option>`
      );
    }
    els.modalSpace.innerHTML = opts.join('');
    els.modalSpace.value = selectedSpaceId || '';
  }

  function splitKnownAndCustomProjects(projs = []) {
    const knownMap = new Map((state.projects || []).map((p) => [projKey(p), p]));
    const selectedKnown = [];
    const customPaths = [];
    for (const p of projs || []) {
      const k = projKey(p);
      if (k && knownMap.has(k)) {
        selectedKnown.push(knownMap.get(k));
      } else if (p?.cwd) {
        customPaths.push(p.cwd);
      } else if (p?.name) {
        selectedKnown.push(p);
      }
    }
    return { selectedKnown, customCwdText: customPaths.join('; ') };
  }

  function openRoomModal({ editRoom = null, defaultSpaceId = '' } = {}) {
    state.editingRoomId = editRoom ? editRoom.id : '';
    if (els.roomModalHeading) {
      els.roomModalHeading.textContent = editRoom ? '📂 编辑讨论群归属空间与关联项目' : '新建三方圆桌讨论群';
    }
    if (els.btnModalCreate) {
      els.btnModalCreate.textContent = editRoom ? '保存修改' : '创建并进入';
    }
    const initialSpaceId = editRoom
      ? (editRoom.spaceId || '')
      : (defaultSpaceId || state.currentRoom?.spaceId || '');
    populateSpaceSelectOptions(initialSpaceId);

    let initProjs = [];
    if (editRoom) {
      initProjs =
        Array.isArray(editRoom.projects) && editRoom.projects.length > 0
          ? editRoom.projects
          : editRoom.cwd || editRoom.projectName
          ? [{ name: editRoom.projectName || '', cwd: editRoom.cwd || '', agyProjectId: editRoom.agyProjectId || '' }]
          : [];
    } else if (initialSpaceId) {
      const sp = state.spaces.find((s) => s.id === initialSpaceId);
      if (sp && Array.isArray(sp.projects)) initProjs = [...sp.projects];
    }

    const { selectedKnown, customCwdText } = splitKnownAndCustomProjects(initProjs);
    state.modalSelectedProjects = selectedKnown;
    renderMultiProjectCheckboxes(els.modalProjectsList, state.modalSelectedProjects, 'room');
    if (els.modalCustomCwd) els.modalCustomCwd.value = customCwdText;
    els.modalTitle.value = editRoom ? (editRoom.title || '') : '';
    els.modalBackdrop.classList.remove('hidden');
    els.modalTitle.focus();
  }

  function openSpaceModal({ editSpace = null } = {}) {
    state.editingSpaceId = editSpace ? editSpace.id : '';
    if (els.spaceModalHeading) {
      els.spaceModalHeading.textContent = editSpace ? '📁 编辑主题项目空间' : '📁 新建主题项目空间';
    }
    const { selectedKnown, customCwdText } = splitKnownAndCustomProjects(editSpace?.projects || []);
    state.spaceSelectedProjects = selectedKnown;
    renderMultiProjectCheckboxes(els.spaceProjectsList, state.spaceSelectedProjects, 'space');
    if (els.spaceCustomCwd) els.spaceCustomCwd.value = customCwdText;
    if (els.spaceModalName) els.spaceModalName.value = editSpace ? (editSpace.name || '') : '';
    if (els.spaceModalBackdrop) els.spaceModalBackdrop.classList.remove('hidden');
    if (els.spaceModalName) els.spaceModalName.focus();
  }

  function handleCheckboxListChange(e, listKey) {
    const chk = e.target.closest('input[type="checkbox"][data-proj-idx]');
    if (!chk) return;
    const idx = Number(chk.getAttribute('data-proj-idx'));
    const proj = state.projects[idx];
    if (!proj) return;
    const k = projKey(proj);
    const cur = state[listKey] || [];
    if (chk.checked) {
      if (!cur.some((p) => projKey(p) === k)) {
        state[listKey] = [...cur, { name: proj.name, cwd: proj.cwd, agyProjectId: proj.agyProjectId || '' }];
      }
    } else {
      state[listKey] = cur.filter((p) => projKey(p) !== k);
    }
  }

  if (els.modalProjectsList) {
    els.modalProjectsList.addEventListener('change', (e) => handleCheckboxListChange(e, 'modalSelectedProjects'));
  }
  if (els.spaceProjectsList) {
    els.spaceProjectsList.addEventListener('change', (e) => handleCheckboxListChange(e, 'spaceSelectedProjects'));
  }

  if (els.modalSpace) {
    els.modalSpace.addEventListener('change', () => {
      // Auto-inherit space projects when creating a new room and switching space dropdown
      if (!state.editingRoomId) {
        const sid = els.modalSpace.value || '';
        const sp = state.spaces.find((s) => s.id === sid);
        const { selectedKnown, customCwdText } = splitKnownAndCustomProjects(sp?.projects || []);
        state.modalSelectedProjects = selectedKnown;
        renderMultiProjectCheckboxes(els.modalProjectsList, state.modalSelectedProjects, 'room');
        if (els.modalCustomCwd) els.modalCustomCwd.value = customCwdText;
      }
    });
  }

  const closeModal = () => els.modalBackdrop.classList.add('hidden');
  const closeSpaceModal = () => els.spaceModalBackdrop && els.spaceModalBackdrop.classList.add('hidden');

  els.btnNewRoom.addEventListener('click', () => openRoomModal());
  if (els.btnEditRoom) {
    els.btnEditRoom.addEventListener('click', () => {
      if (state.currentRoom) openRoomModal({ editRoom: state.currentRoom });
    });
  }
  if (els.btnNewSpace) {
    els.btnNewSpace.addEventListener('click', () => openSpaceModal());
  }
  els.btnModalClose.addEventListener('click', closeModal);
  els.btnModalCancel.addEventListener('click', closeModal);
  if (els.btnSpaceModalClose) els.btnSpaceModalClose.addEventListener('click', closeSpaceModal);
  if (els.btnSpaceModalCancel) els.btnSpaceModalCancel.addEventListener('click', closeSpaceModal);

  if (els.btnSpaceModalSave) {
    els.btnSpaceModalSave.addEventListener('click', async () => {
      const name = els.spaceModalName ? els.spaceModalName.value.trim() : '';
      if (!name) {
        showToast('请输入主题空间名称（如 全栈架构升级）', true);
        return;
      }
      const projects = collectFinalProjects(state.spaceSelectedProjects, els.spaceCustomCwd);
      try {
        const res = await apiFetch('/api/spaces/save', {
          method: 'POST',
          body: JSON.stringify({
            id: state.editingSpaceId || '',
            name,
            projects,
          }),
        });
        if (!res.ok) throw new Error(res.error || '保存空间失败');
        state.spaces = res.spaces || [];
        closeSpaceModal();
        renderRoomList();
        renderCurrentRoom(false);
        showToast(`已保存主题空间「${res.space?.name || name}」`);
      } catch (err) {
        showToast(`保存空间失败: ${err.message}`, true);
      }
    });
  }

  els.btnModalCreate.addEventListener('click', async () => {
    const spaceId = els.modalSpace ? els.modalSpace.value : '';
    const projects = collectFinalProjects(state.modalSelectedProjects, els.modalCustomCwd);
    const title = els.modalTitle.value.trim();

    try {
      if (state.editingRoomId) {
        const res = await apiFetch('/api/rooms/update', {
          method: 'POST',
          body: JSON.stringify({
            roomId: state.editingRoomId,
            title,
            spaceId,
            projects,
          }),
        });
        if (!res.ok) throw new Error(res.error || '更新失败');
        closeModal();
        if (state.currentRoomId === state.editingRoomId && res.room) {
          state.currentRoom = res.room;
          state.lastRenderedSig = '';
          renderCurrentRoom(false);
        }
        await refreshRoomList();
        showToast('已更新讨论群空间与多项目关联配置');
        return;
      }

      const rawAgyFamily = els.selectAgyModel.value || 'gemini-4-carbon';
      const isLegacyTier = rawAgyFamily === 'pro' || rawAgyFamily === 'flash' || rawAgyFamily === 'flash_lite';
      const res = await apiFetch('/api/rooms/create', {
        method: 'POST',
        body: JSON.stringify({
          title,
          spaceId,
          projects,
          agyModel: rawAgyFamily,
          agyThinking: isLegacyTier ? undefined : (els.selectAgyThinking.value || 'high'),
          gptModel: els.selectGptModel.value || '',
          gptThinking: els.selectGptThinking.value || '',
        }),
      });
      if (!res.ok || !res.room) throw new Error(res.error || '创建失败');
      closeModal();
      setCurrentRoomSelection(res.room.id);
      await refreshRoomList();
      await pollCurrentRoom(true);
    } catch (err) {
      showToast(`保存讨论群失败: ${err.message}`, true);
    }
  });

  // Gemini Official Web Conversation Import Modal
  async function refreshGeminiWebList() {
    if (!els.geminiConvList) return;
    try {
      const q = els.geminiSearchInput ? els.geminiSearchInput.value.trim() : '';
      const res = await apiFetch(`/api/gemini-web/list?query=${encodeURIComponent(q)}`);
      state.geminiWebList = res.conversations || [];
      if (res.extensionDir) state.geminiExtDir = res.extensionDir;
      renderGeminiWebList();
    } catch (err) {
      showToast(`读取 Gemini 同步列表失败: ${err.message}`, true);
    }
  }

  function renderGeminiWebList() {
    if (!els.geminiConvList) return;
    const list = state.geminiWebList || [];
    if (list.length === 0) {
      const extDir = state.geminiExtDir || '~/.gemini/antigravity/scratch/ai-roundtable/gemini-web-extension';
      els.geminiConvList.innerHTML = `
        <div style="padding:14px;font-size:12px;line-height:1.65;color:var(--text-muted);">
          <div style="font-weight:600;color:var(--text-main);margin-bottom:4px;">暂无已同步的 Gemini 网页对话</div>
          <div>1. 在 Chrome / Edge 打开 <code>chrome://extensions</code> 或 <code>edge://extensions</code>，开启「开发者模式」；</div>
          <div>2. 点击「加载已解压的扩展程序」，选择目录：<br/><code>${escapeHtml(extDir)}</code></div>
          <div>3. 在 <code>gemini.google.com</code> 右下角点击 <b>「⚡ 同步到圆桌」</b> 即可一键出现在此处（或展开下方直接粘贴文本导入）。</div>
        </div>
      `;
      return;
    }

    const canAppendCurrent = Boolean(state.currentRoomId);
    els.geminiConvList.innerHTML = list
      .map((item) => {
        const confirming = state.pendingGeminiDelId === item.id;
        const modelTag = item.modelHint ? ` · ${escapeHtml(item.modelHint)}` : '';
        return `
          <div class="gemini-conv-item" data-gweb-id="${escapeHtml(item.id)}">
            <div class="gemini-conv-main">
              <div class="gemini-conv-title" title="${escapeHtml(item.title)}">✨ ${escapeHtml(item.title)}</div>
              <div class="gemini-conv-meta">
                ${item.messageCount || 0} 条问答${modelTag} · 同步于 ${fmtTime(item.updatedAt)}
              </div>
            </div>
            <div class="gemini-conv-btns">
              <button type="button" class="primary-btn" style="padding:4px 9px;font-size:11.5px;" data-gweb-import-new="${escapeHtml(item.id)}">导入新建群</button>
              ${
                canAppendCurrent
                  ? `<button type="button" class="ghost-btn" style="padding:4px 8px;font-size:11.5px;" data-gweb-import-cur="${escapeHtml(item.id)}">导入当前群</button>`
                  : ''
              }
              <button type="button" class="room-del-btn ${confirming ? 'confirming' : ''}" style="opacity:0.85;" data-gweb-del="${escapeHtml(item.id)}">${confirming ? '确认删?' : '🗑'}</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  async function importGeminiConversation({ geminiId = '', createNew = true, title = '', rawText = '' } = {}) {
    const rawAgyFamily = els.selectAgyModel.value || 'gemini-4-carbon';
    const isLegacyTier = rawAgyFamily === 'pro' || rawAgyFamily === 'flash' || rawAgyFamily === 'flash_lite';
    try {
      const res = await apiFetch('/api/rooms/import-gemini-web', {
        method: 'POST',
        body: JSON.stringify({
          geminiId,
          createNew,
          roomId: createNew ? '' : state.currentRoomId,
          spaceId: createNew ? (state.currentRoom?.spaceId || '') : undefined,
          title,
          rawText,
          agyModel: rawAgyFamily,
          agyThinking: isLegacyTier ? undefined : (els.selectAgyThinking.value || 'high'),
          gptModel: els.selectGptModel.value || '',
          gptThinking: els.selectGptThinking.value || '',
        }),
      });
      if (!res.ok || !res.room) throw new Error(res.error || '导入失败');
      if (els.geminiModalBackdrop) els.geminiModalBackdrop.classList.add('hidden');
      setCurrentRoomSelection(res.room.id);
      await refreshRoomList();
      await pollCurrentRoom(true);
      showToast(`已导入 ${res.importedCount || 0} 条 Gemini 网页前情，直接输入问题即可让双端接着讨论！`);
    } catch (err) {
      showToast(`导入失败: ${err.message}`, true);
    }
  }

  async function handleGeminiDeleteClick(id) {
    if (!id) return;
    if (state.pendingGeminiDelId !== id) {
      if (state.pendingGeminiDelTimer) clearTimeout(state.pendingGeminiDelTimer);
      state.pendingGeminiDelId = id;
      renderGeminiWebList();
      state.pendingGeminiDelTimer = setTimeout(() => {
        if (state.pendingGeminiDelId === id) {
          state.pendingGeminiDelId = '';
          renderGeminiWebList();
        }
      }, 3500);
      return;
    }
    state.pendingGeminiDelId = '';
    try {
      await apiFetch('/api/gemini-web/delete', {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
      await refreshGeminiWebList();
      showToast('已从本地同步库移除该条 Gemini 记录');
    } catch (err) {
      showToast(`删除失败: ${err.message}`, true);
    }
  }

  if (els.btnImportGemini) {
    els.btnImportGemini.addEventListener('click', async () => {
      if (els.geminiModalBackdrop) els.geminiModalBackdrop.classList.remove('hidden');
      await refreshGeminiWebList();
    });
  }
  if (els.btnGeminiModalClose) {
    els.btnGeminiModalClose.addEventListener('click', () => els.geminiModalBackdrop.classList.add('hidden'));
  }
  if (els.btnGeminiRefresh) {
    els.btnGeminiRefresh.addEventListener('click', () => refreshGeminiWebList());
  }
  if (els.geminiSearchInput) {
    els.geminiSearchInput.addEventListener('input', () => refreshGeminiWebList());
  }
  if (els.geminiConvList) {
    els.geminiConvList.addEventListener('click', async (e) => {
      const impNew = e.target.closest('[data-gweb-import-new]');
      if (impNew) {
        await importGeminiConversation({ geminiId: impNew.getAttribute('data-gweb-import-new'), createNew: true });
        return;
      }
      const impCur = e.target.closest('[data-gweb-import-cur]');
      if (impCur) {
        await importGeminiConversation({ geminiId: impCur.getAttribute('data-gweb-import-cur'), createNew: false });
        return;
      }
      const del = e.target.closest('[data-gweb-del]');
      if (del) {
        await handleGeminiDeleteClick(del.getAttribute('data-gweb-del'));
      }
    });
  }
  if (els.btnGeminiPasteImport) {
    els.btnGeminiPasteImport.addEventListener('click', async () => {
      const rawText = els.geminiPasteText ? els.geminiPasteText.value.trim() : '';
      const title = els.geminiPasteTitle ? els.geminiPasteTitle.value.trim() : '';
      if (!rawText) {
        showToast('请先粘贴要导入的 Gemini 对话内容', true);
        return;
      }
      await importGeminiConversation({ createNew: true, title, rawText });
      if (els.geminiPasteText) els.geminiPasteText.value = '';
      if (els.geminiPasteTitle) els.geminiPasteTitle.value = '';
    });
  }

  // Periodic polling loop (fast when an AI turn is running, gentle when idle)
  async function startLoop() {
    await refreshStatusAndProjects();
    await refreshRoomList();

    // Auto-collapse sidebar on narrow Aux Pane (<560px) so chat timeline has room
    if (window.innerWidth < 560) {
      els.sidebar.classList.add('collapsed');
    }

    const tick = async () => {
      const isRunning = Boolean(state.currentRoom?.activeRun);
      if (state.currentRoomId) {
        await pollCurrentRoom(false);
      }
      state.pollTimer = setTimeout(tick, isRunning ? 1000 : 3500);
    };
    tick();
  }

  startLoop();
})();
