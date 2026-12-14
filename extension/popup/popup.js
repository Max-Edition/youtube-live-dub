'use strict';

const backendBadge = document.getElementById('backendBadge');
const alertBox = document.getElementById('alertBox');
const youtubeControls = document.getElementById('youtubeControls');
const nonYoutubeHint = document.getElementById('nonYoutubeHint');
const videoTitleEl = document.getElementById('videoTitle');
const langSelect = document.getElementById('langSelect');
const toggleDubBtn = document.getElementById('toggleDubBtn');
const openPanelBtn = document.getElementById('openPanelBtn');
const activeCountEl = document.getElementById('activeCount');

let activeTabId = null;
let tabState = null;

function showAlert(text, isWarn = false) {
  alertBox.textContent = text;
  alertBox.className = isWarn ? 'alert warn' : 'alert';
}

function hideAlert() {
  alertBox.className = 'alert hidden';
}

async function checkBackend() {
  try {
    const res = await browser.runtime.sendMessage({ type: 'FETCH_HEALTH' });
    if (!res || !res.ok) {
      backendBadge.textContent = 'Offline';
      backendBadge.className = 'badge err';
      showAlert('Local proxy is not running. Execute ./start.sh in the project folder.');
      return false;
    }

    const data = res.data;
    activeCountEl.textContent = `Sessions: ${data.active_sessions}/${data.max_concurrent_sessions}`;

    if (!data.api_key_configured) {
      backendBadge.textContent = 'No API key';
      backendBadge.className = 'badge warn';
      showAlert('Proxy is running, but GEMINI_API_KEY is missing in backend/.env.', true);
      return true;
    }

    backendBadge.textContent = 'Ready';
    backendBadge.className = 'badge ok';
    hideAlert();
    return true;
  } catch (_err) {
    backendBadge.textContent = 'Error';
    backendBadge.className = 'badge err';
    showAlert('Unable to reach local proxy on 127.0.0.1:8765.');
    return false;
  }
}

function renderTabControls() {
  if (!tabState) return;
  videoTitleEl.textContent = tabState.videoTitle || 'YouTube';
  langSelect.value = tabState.settings?.targetLanguage || 'en';
  toggleDubBtn.textContent = tabState.isActive ? 'Stop dubbing' : 'Start live dub';
  toggleDubBtn.classList.toggle('stop', Boolean(tabState.isActive));
}

async function refreshActiveTab() {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab || !tab.id || !tab.url || !/^https:\/\/(www|m)\.youtube\.com\//.test(tab.url)) {
    youtubeControls.classList.add('hidden');
    nonYoutubeHint.classList.remove('hidden');
    return;
  }

  activeTabId = tab.id;
  try {
    tabState = await browser.tabs.sendMessage(activeTabId, { type: 'GET_TAB_STATE' });
    youtubeControls.classList.remove('hidden');
    nonYoutubeHint.classList.add('hidden');
    renderTabControls();
  } catch (_err) {
    youtubeControls.classList.add('hidden');
    nonYoutubeHint.classList.remove('hidden');
    nonYoutubeHint.textContent = 'Reload the YouTube tab (F5) to initialize the extension.';
  }
}

langSelect.addEventListener('change', async (e) => {
  if (!activeTabId) return;
  const res = await browser.tabs.sendMessage(activeTabId, {
    type: 'SET_LANGUAGE',
    language: e.target.value,
  });
  if (res && tabState) {
    tabState.settings = res.settings;
    renderTabControls();
  }
});

toggleDubBtn.addEventListener('click', async () => {
  if (!activeTabId || !tabState) return;
  const cmd = tabState.isActive ? 'STOP_DUB' : 'START_DUB';
  const res = await browser.tabs.sendMessage(activeTabId, { type: cmd });
  if (res) {
    tabState.isActive = res.isActive;
    renderTabControls();
  }
});

openPanelBtn.addEventListener('click', async () => {
  if (!activeTabId) return;
  await browser.tabs.sendMessage(activeTabId, { type: 'TOGGLE_PANEL' });
  window.close();
});

checkBackend();
refreshActiveTab();
