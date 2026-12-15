const statusBox = document.getElementById('status-box');
const btnSyncNow = document.getElementById('btn-sync-now');
const btnFlush = document.getElementById('btn-flush');
const chkAuto = document.getElementById('chk-auto');

async function refreshStatus() {
  const res = await chrome.runtime.sendMessage({ type: 'CHECK_STATUS' });
  if (!res) return;
  chkAuto.checked = Boolean(res.autoSyncEnabled);
  if (res.online) {
    statusBox.innerHTML = `🟢 <b>本地接收服务在线</b> (127.0.0.1:${res.port})<br/>待补传离线记录：${res.queueCount || 0} 条`;
  } else if (res.authError) {
    statusBox.innerHTML = `🔴 <b>密钥需要同步</b>：${res.error || '请在扩展管理页点一次刷新图标'}`;
  } else {
    statusBox.innerHTML = `🟠 <b>本地服务未打开（离线暂存模式）</b><br/>点同步会先存在浏览器队列（当前 ${res.queueCount || 0} 条），打开 Antigravity 后自动补传。`;
  }
  btnFlush.style.display = res.online && res.queueCount > 0 ? 'block' : 'none';
}

chkAuto.addEventListener('change', () => {
  chrome.storage.local.set({ autoSyncEnabled: chkAuto.checked });
});

btnFlush.addEventListener('click', async () => {
  btnFlush.disabled = true;
  await chrome.runtime.sendMessage({ type: 'FLUSH_QUEUE' });
  await refreshStatus();
  btnFlush.disabled = false;
});

btnSyncNow.addEventListener('click', async () => {
  btnSyncNow.disabled = true;
  btnSyncNow.textContent = '⏳ 正在提取并同步...';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !tab.url.startsWith('https://gemini.google.com/')) {
      statusBox.innerHTML = `⚠️ 请先切换到已打开的 <b>gemini.google.com</b> 对话标签页。`;
      return;
    }
    const resp = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_AND_SYNC_ACTIVE_TAB' });
    if (resp && resp.ok) {
      statusBox.innerHTML = resp.queuedOffline
        ? `📦 已存入离线队列，打开 Antigravity 后将自动写入本地库。`
        : `✅ 同步成功！共保存 <b>${resp.count}</b> 条对话消息。`;
    } else {
      statusBox.innerHTML = `⚠️ ${resp?.error || '未能提取对话，请刷新一次 gemini.google.com 页面后再试。'}`;
    }
  } catch (_err) {
    statusBox.innerHTML = `⚠️ 请先刷新一次当前 gemini.google.com 页面以激活同步脚本。`;
  } finally {
    btnSyncNow.disabled = false;
    btnSyncNow.textContent = '⚡ 同步当前 Gemini 标签页';
  }
});

refreshStatus();
