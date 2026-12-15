(function () {
  if (window.__ROUNDTABLE_GEMINI_SYNC_INJECTED__) return;
  window.__ROUNDTABLE_GEMINI_SYNC_INJECTED__ = true;

  let autoSyncEnabled = false;
  let lastAutoSig = '';
  let autoDebounceTimer = null;
  let isSyncing = false;

  const NOISE_SELECTORS = [
    'model-thoughts',
    '.thoughts-container',
    '[data-test-id*="thought"]',
    'message-actions',
    'response-container-footer',
    'tts-control',
    'sources-carousel',
    'sources-list',
    'mat-icon',
    'button',
    'svg',
    'style',
    'script',
    '.code-block-decoration .buttons',
    '.action-buttons',
  ].join(',');

  function extractCodeBlockMarkdown(preOrBlock) {
    const clone = preOrBlock.cloneNode(true);
    let lang = '';
    const langEl = clone.querySelector(
      '.code-block-decoration span, .code-language, [data-test-id="code-language"]'
    );
    if (langEl) {
      lang = (langEl.textContent || '').trim().toLowerCase();
      langEl.remove();
    }
    clone.querySelectorAll('button, mat-icon, svg, .buttons').forEach((n) => n.remove());
    const codeEl = clone.querySelector('code') || clone;
    if (!lang && codeEl.className) {
      const m = codeEl.className.match(/language-([a-zA-Z0-9_+-]+)/);
      if (m) lang = m[1];
    }
    const rawCode = (codeEl.textContent || '').replace(/\n+$/, '');
    return `\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n`;
  }

  function nodeToMarkdown(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const el = node;
    const tag = el.tagName.toLowerCase();

    if (el.matches && el.matches(NOISE_SELECTORS)) return '';
    if (el.getAttribute('aria-hidden') === 'true' && tag !== 'pre' && tag !== 'code') {
      // Allow normal visible containers even if icon children are aria-hidden
      if (tag === 'mat-icon' || tag === 'svg') return '';
    }

    if (tag === 'code-block' || tag === 'pre') {
      return extractCodeBlockMarkdown(el);
    }

    if (tag === 'code') {
      const txt = (el.textContent || '').trim();
      return txt ? `\`${txt}\`` : '';
    }

    if (tag === 'br') return '\n';
    if (tag === 'hr') return '\n---\n';

    if (/^h[1-6]$/.test(tag)) {
      const lvl = Number(tag[1]);
      const inner = childrenToMarkdown(el).trim();
      return inner ? `\n${'#'.repeat(lvl)} ${inner}\n\n` : '';
    }

    if (tag === 'strong' || tag === 'b') {
      const inner = childrenToMarkdown(el).trim();
      return inner ? `**${inner}**` : '';
    }

    if (tag === 'em' || tag === 'i') {
      const inner = childrenToMarkdown(el).trim();
      return inner ? `*${inner}*` : '';
    }

    if (tag === 'a') {
      const inner = childrenToMarkdown(el).trim();
      const href = el.getAttribute('href') || '';
      if (href && /^https?:\/\//i.test(href) && inner && inner !== href) {
        return `[${inner}](${href})`;
      }
      return inner || href;
    }

    if (tag === 'blockquote') {
      const inner = childrenToMarkdown(el).trim();
      if (!inner) return '';
      return (
        '\n' +
        inner
          .split('\n')
          .map((ln) => `> ${ln}`)
          .join('\n') +
        '\n\n'
      );
    }

    if (tag === 'ul' || tag === 'ol') {
      const items = Array.from(el.children).filter((c) => c.tagName && c.tagName.toLowerCase() === 'li');
      const lines = items.map((li, i) => {
        const prefix = tag === 'ol' ? `${i + 1}. ` : '- ';
        const body = childrenToMarkdown(li).trim().replace(/\n+/g, '\n  ');
        return body ? `${prefix}${body}` : '';
      }).filter(Boolean);
      return lines.length ? `\n${lines.join('\n')}\n\n` : '';
    }

    if (tag === 'table') {
      const rows = Array.from(el.querySelectorAll('tr'));
      if (!rows.length) return '';
      const mdRows = rows.map((tr) => {
        const cells = Array.from(tr.querySelectorAll('th, td')).map((c) =>
          childrenToMarkdown(c).trim().replace(/\|/g, '\\|').replace(/\n+/g, ' ')
        );
        return `| ${cells.join(' | ')} |`;
      });
      if (mdRows.length >= 1) {
        const colCount = Math.max(1, rows[0].querySelectorAll('th, td').length);
        const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
        mdRows.splice(1, 0, sep);
      }
      return `\n${mdRows.join('\n')}\n\n`;
    }

    if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article') {
      const inner = childrenToMarkdown(el);
      if (!inner.trim()) return '';
      return tag === 'p' ? `${inner.trim()}\n\n` : `${inner}\n`;
    }

    return childrenToMarkdown(el);
  }

  function childrenToMarkdown(el) {
    let out = '';
    for (const child of el.childNodes) {
      out += nodeToMarkdown(child);
    }
    return out;
  }

  function cleanMarkdownText(raw) {
    return String(raw || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function detectChatIdFromUrl() {
    const u = location.href;
    const m =
      u.match(/gemini\.google\.com\/(?:u\/\d+\/)?(?:app|gem\/[^/?#]+)\/([a-zA-Z0-9_-]{6,})/i) ||
      u.match(/gemini\.google\.com\/(?:u\/\d+\/)?share\/([a-zA-Z0-9_-]{6,})/i);
    return m ? m[1] : '';
  }

  function detectTitle(firstUserMsg) {
    const selectors = [
      'conversations-list .selected .conversation-title',
      '[aria-selected="true"] .conversation-title',
      '[data-test-id="conversation-title"]',
      '.conversation-title.gds-label-l',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const t = (el?.textContent || '').trim();
      if (t && t !== 'Gemini' && t !== 'Google Gemini') return t;
    }
    const docTitle = (document.title || '')
      .replace(/\s*[-–|·]\s*Google\s*Gemini\s*$/i, '')
      .replace(/^Google\s*Gemini\s*$/i, '')
      .trim();
    if (docTitle && docTitle !== 'Gemini') return docTitle;
    return (firstUserMsg || '').split('\n')[0].trim().slice(0, 60) || 'Gemini 网页对话';
  }

  function detectModelHint() {
    const el = document.querySelector(
      '[data-test-id="bard-mode-menu-button"], .input-area-switch-label, button.model-picker-button'
    );
    const txt = (el?.textContent || '').replace(/\s+/g, ' ').trim();
    return txt.length <= 40 ? txt : '';
  }

  async function hydrateLazyHistoryIfNeeded() {
    const scroller =
      document.querySelector('infinite-scroller') ||
      document.querySelector('.chat-history') ||
      document.scrollingElement;
    if (!scroller || scroller.scrollTop <= 80) return;

    const savedTop = scroller.scrollTop;
    for (let step = 0; step < 8; step++) {
      const prevHeight = scroller.scrollHeight;
      scroller.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 550));
      if (scroller.scrollHeight === prevHeight || scroller.scrollTop === 0) break;
    }
    scroller.scrollTop = savedTop;
    await new Promise((r) => setTimeout(r, 150));
  }

  async function extractConversation({ scrollAll = false } = {}) {
    if (scrollAll) {
      await hydrateLazyHistoryIfNeeded();
    }

    const messages = [];
    const turnNodes = document.querySelectorAll('user-query, model-response');

    if (turnNodes.length > 0) {
      for (const node of turnNodes) {
        const tag = node.tagName.toLowerCase();
        if (tag === 'user-query') {
          const qEl = node.querySelector('.query-text, user-query-content') || node;
          const text = cleanMarkdownText(nodeToMarkdown(qEl));
          if (text) messages.push({ role: 'user', text });
        } else if (tag === 'model-response') {
          const rEl =
            node.querySelector(
              'message-content.model-response-text, message-content, .model-response-text, .markdown, .response-content'
            ) || node;
          const text = cleanMarkdownText(nodeToMarkdown(rEl));
          if (text) messages.push({ role: 'gemini', text });
        }
      }
    } else {
      // Fallback for share pages or updated layouts
      const altNodes = document.querySelectorAll('[data-message-author-role]');
      for (const node of altNodes) {
        const roleAttr = (node.getAttribute('data-message-author-role') || '').toLowerCase();
        const role = roleAttr === 'user' ? 'user' : 'gemini';
        const text = cleanMarkdownText(nodeToMarkdown(node));
        if (text) messages.push({ role, text });
      }
    }

    const firstUser = messages.find((m) => m.role === 'user')?.text || messages[0]?.text || '';
    return {
      chatId: detectChatIdFromUrl(),
      title: detectTitle(firstUser),
      url: location.href,
      modelHint: detectModelHint(),
      syncMode: scrollAll ? 'manual' : 'auto',
      messages,
    };
  }

  // --- Shadow DOM Floating Pill UI ---
  const host = document.createElement('div');
  host.id = 'agy-roundtable-gemini-sync-root';
  host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483646;font-family:system-ui,-apple-system,sans-serif;';
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        background: rgba(17, 24, 39, 0.92);
        backdrop-filter: blur(8px);
        color: #f3f4f6;
        border: 1px solid rgba(99, 102, 241, 0.45);
        border-radius: 999px;
        padding: 5px 10px;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
        font-size: 12px;
        user-select: none;
      }
      .pill.minimized .full-only { display: none; }
      button {
        border: none;
        background: linear-gradient(135deg, #4f46e5, #2563eb);
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        padding: 4px 10px;
        border-radius: 999px;
        cursor: pointer;
        transition: opacity 0.15s;
      }
      button:hover { opacity: 0.92; }
      button:disabled { opacity: 0.55; cursor: default; }
      .auto-chip {
        background: rgba(255, 255, 255, 0.1);
        color: #cbd5e1;
        padding: 3px 8px;
        font-weight: 500;
      }
      .auto-chip.on {
        background: rgba(16, 185, 129, 0.22);
        color: #6ee7b7;
        border: 1px solid rgba(16, 185, 129, 0.45);
      }
      .min-btn {
        background: transparent;
        color: #94a3b8;
        padding: 2px 5px;
        font-weight: 600;
      }
      .status {
        font-size: 11px;
        color: #93c5fd;
        max-width: 190px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
    </style>
    <div class="pill" id="pill">
      <button id="btn-sync" title="将当前 Gemini 对话同步到本地历史库（供 Antigravity / ChatGPT / 三方圆桌读取）">⚡ 同步到圆桌</button>
      <button id="btn-auto" class="auto-chip full-only" title="开启后每轮回答结束自动归档到本地库">自动: 关</button>
      <span id="status" class="status full-only"></span>
      <button id="btn-min" class="min-btn" title="折叠/展开">–</button>
    </div>
  `;

  document.documentElement.appendChild(host);

  const pillEl = shadow.getElementById('pill');
  const btnSync = shadow.getElementById('btn-sync');
  const btnAuto = shadow.getElementById('btn-auto');
  const btnMin = shadow.getElementById('btn-min');
  const statusEl = shadow.getElementById('status');

  function setStatus(text, isErr = false) {
    statusEl.textContent = text || '';
    statusEl.style.color = isErr ? '#fca5a5' : '#93c5fd';
  }

  function renderAutoChip() {
    btnAuto.textContent = autoSyncEnabled ? '自动: 开' : '自动: 关';
    btnAuto.classList.toggle('on', autoSyncEnabled);
  }

  chrome.storage.local.get(['autoSyncEnabled', 'pillMinimized'], (res) => {
    autoSyncEnabled = Boolean(res?.autoSyncEnabled);
    renderAutoChip();
    if (res?.pillMinimized) {
      pillEl.classList.add('minimized');
      btnMin.textContent = '⚡';
      btnSync.style.display = 'none';
    }
  });

  btnMin.addEventListener('click', () => {
    const min = pillEl.classList.toggle('minimized');
    btnMin.textContent = min ? '⚡' : '–';
    btnSync.style.display = min ? 'none' : 'inline-block';
    chrome.storage.local.set({ pillMinimized: min });
  });

  btnAuto.addEventListener('click', () => {
    autoSyncEnabled = !autoSyncEnabled;
    renderAutoChip();
    chrome.storage.local.set({ autoSyncEnabled });
    if (autoSyncEnabled) triggerSync({ scrollAll: false, silent: false });
  });

  async function triggerSync({ scrollAll = true, silent = false } = {}) {
    if (isSyncing) return { ok: false, busy: true };
    isSyncing = true;
    if (!silent) {
      btnSync.disabled = true;
      setStatus(scrollAll ? '⏳ 提取中...' : '⏳ 自动归档...');
    }
    try {
      const payload = await extractConversation({ scrollAll });
      if (!payload.messages.length) {
        if (!silent) setStatus('未检测到对话消息', true);
        return { ok: false, error: '当前页面未检测到对话消息' };
      }

      const resp = await chrome.runtime.sendMessage({
        type: 'SYNC_CONVERSATION',
        payload,
      });

      if (resp && resp.ok) {
        lastAutoSig = `${payload.chatId}:${payload.messages.length}:${payload.messages[payload.messages.length - 1]?.text.length || 0}`;
        const label = resp.queuedOffline
          ? `📦 离线暂存(${resp.queueCount})`
          : `✅ 已同步(${payload.messages.length}条)`;
        setStatus(label, false);
        return { ok: true, count: payload.messages.length, queuedOffline: resp.queuedOffline };
      } else {
        setStatus(resp?.error || '同步失败', true);
        return { ok: false, error: resp?.error || '同步失败' };
      }
    } catch (err) {
      if (!silent) setStatus(`错误: ${err.message}`, true);
      return { ok: false, error: err.message };
    } finally {
      isSyncing = false;
      btnSync.disabled = false;
    }
  }

  btnSync.addEventListener('click', () => triggerSync({ scrollAll: true, silent: false }));

  // Auto-sync MutationObserver (debounced 3.8s after streaming settles)
  const observer = new MutationObserver(() => {
    if (!autoSyncEnabled || isSyncing) return;
    if (autoDebounceTimer) clearTimeout(autoDebounceTimer);
    autoDebounceTimer = setTimeout(async () => {
      if (!autoSyncEnabled || isSyncing) return;
      const turns = document.querySelectorAll('user-query, model-response');
      if (!turns.length) return;
      const lastLen = (turns[turns.length - 1]?.textContent || '').length;
      const sig = `${detectChatIdFromUrl()}:${turns.length}:${lastLen}`;
      if (sig !== lastAutoSig && lastLen > 10) {
        await triggerSync({ scrollAll: false, silent: true });
      }
    }, 3800);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // Allow toolbar popup to trigger sync on active tab
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'EXTRACT_AND_SYNC_ACTIVE_TAB') {
      triggerSync({ scrollAll: true, silent: false }).then(sendResponse);
      return true;
    }
  });
})();
