/* global importScripts */
try {
  importScripts('sync_config.js');
} catch (_e) {
  // sync_config.js will be populated automatically by main.mjs
}

const DEFAULT_CFG = (self.__GEMINI_ROUNDTABLE_SYNC_CONFIG__ && typeof self.__GEMINI_ROUNDTABLE_SYNC_CONFIG__ === 'object')
  ? self.__GEMINI_ROUNDTABLE_SYNC_CONFIG__
  : { syncToken: '', defaultPort: 18765 };

const CANDIDATE_PORTS = Array.from(
  new Set([Number(DEFAULT_CFG.defaultPort) || 18765, 18765, 18766, 18767, 18768, 18769, 18770])
);

const MAX_OFFLINE_QUEUE = 100;

async function getStorageData(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, (res) => resolve(res || {})));
}

async function setStorageData(obj) {
  return new Promise((resolve) => chrome.storage.local.set(obj, () => resolve()));
}

async function getEffectiveToken() {
  const stored = await getStorageData(['overrideSyncToken']);
  return String(stored.overrideSyncToken || DEFAULT_CFG.syncToken || '').trim();
}

async function fetchLocalRoundtable(pathname, options = {}) {
  const token = await getEffectiveToken();
  const stored = await getStorageData(['lastActivePort']);
  const ports = stored.lastActivePort
    ? Array.from(new Set([Number(stored.lastActivePort), ...CANDIDATE_PORTS]))
    : CANDIDATE_PORTS;

  let lastErr = null;
  for (const port of ports) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        ...options,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'X-Gemini-Sync-Token': token,
          ...(options.headers || {}),
        },
      });
      clearTimeout(timer);
      if (res.status === 401) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || '同步密钥校验失败，请重载一次扩展');
      }
      if (res.ok) {
        const json = await res.json();
        if (stored.lastActivePort !== port) {
          await setStorageData({ lastActivePort: port });
        }
        return { ok: true, port, data: json };
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      clearTimeout(timer);
      if (String(err.message || '').includes('密钥校验失败')) {
        return { ok: false, authError: true, error: err.message };
      }
      lastErr = err;
    }
  }
  return { ok: false, offline: true, error: lastErr ? lastErr.message : '本地服务未启动' };
}

async function enqueueOfflineConversation(conv) {
  const { offlineQueue = [] } = await getStorageData(['offlineQueue']);
  const key = conv.chatId || conv.url || conv.title;
  const filtered = offlineQueue.filter((item) => (item.chatId || item.url || item.title) !== key);
  filtered.push({ ...conv, queuedAt: new Date().toISOString() });
  const trimmed = filtered.slice(-MAX_OFFLINE_QUEUE);
  await setStorageData({ offlineQueue: trimmed });
  return trimmed.length;
}

async function flushOfflineQueue() {
  const { offlineQueue = [] } = await getStorageData(['offlineQueue']);
  if (!offlineQueue.length) return { ok: true, flushed: 0, remaining: 0 };

  const res = await fetchLocalRoundtable('/api/gemini-web/sync', {
    method: 'POST',
    body: JSON.stringify({ conversations: offlineQueue }),
  });
  if (res.ok && res.data && res.data.ok) {
    await setStorageData({ offlineQueue: [] });
    return { ok: true, flushed: offlineQueue.length, remaining: 0, port: res.port };
  }
  return { ok: false, flushed: 0, remaining: offlineQueue.length, error: res.error };
}

async function handleSyncConversation(conv) {
  const res = await fetchLocalRoundtable('/api/gemini-web/sync', {
    method: 'POST',
    body: JSON.stringify(conv),
  });

  if (res.ok && res.data && res.data.ok) {
    // Also opportunistically flush any previously queued items
    await flushOfflineQueue().catch(() => {});
    return {
      ok: true,
      queuedOffline: false,
      port: res.port,
      conversation: res.data.conversation,
    };
  }

  if (res.authError) {
    return { ok: false, error: res.error };
  }

  // Offline fallback: store in chrome.storage.local and auto-flush later
  const queueCount = await enqueueOfflineConversation(conv);
  return {
    ok: true,
    queuedOffline: true,
    queueCount,
  };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('roundtableFlushQueue', { periodInMinutes: 2 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'roundtableFlushQueue') {
    flushOfflineQueue().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (!msg || !msg.type) return sendResponse({ ok: false });

    if (msg.type === 'SYNC_CONVERSATION') {
      const out = await handleSyncConversation(msg.payload || {});
      return sendResponse(out);
    }

    if (msg.type === 'CHECK_STATUS') {
      const { offlineQueue = [], autoSyncEnabled = false } = await getStorageData([
        'offlineQueue',
        'autoSyncEnabled',
      ]);
      const ping = await fetchLocalRoundtable('/api/gemini-web/ping', { method: 'GET' });
      if (ping.ok && offlineQueue.length > 0) {
        const flushed = await flushOfflineQueue();
        return sendResponse({
          ok: true,
          online: true,
          port: ping.port,
          queueCount: flushed.remaining,
          flushedCount: flushed.flushed,
          autoSyncEnabled: Boolean(autoSyncEnabled),
        });
      }
      return sendResponse({
        ok: true,
        online: Boolean(ping.ok),
        port: ping.port || 0,
        authError: Boolean(ping.authError),
        error: ping.error || '',
        queueCount: offlineQueue.length,
        autoSyncEnabled: Boolean(autoSyncEnabled),
      });
    }

    if (msg.type === 'FLUSH_QUEUE') {
      const out = await flushOfflineQueue();
      return sendResponse(out);
    }

    return sendResponse({ ok: false, error: 'Unknown message type' });
  })();
  return true;
});
