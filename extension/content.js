'use strict';

(() => {
  if (window.__YT_LIVE_DUB_INITIALIZED__) return;
  window.__YT_LIVE_DUB_INITIALIZED__ = true;

  const DEFAULT_SETTINGS = {
    targetLanguage: 'en',
    voiceName: '',
    autoDuck: true,
    duckVolume: 0.12,
    dubVolume: 1.15,
    showSubtitles: true,
    showOriginalSubtitle: true,
    useVideoContext: true,
    customGlossary: '',
  };

  const TARGET_LANGUAGES = [
    { code: 'en', label: 'English (EN)' },
    { code: 'es', label: 'Spanish (ES)' },
    { code: 'de', label: 'German (DE)' },
    { code: 'fr', label: 'French (FR)' },
    { code: 'uk', label: 'Ukrainian (UK)' },
    { code: 'pl', label: 'Polish (PL)' },
    { code: 'ja', label: 'Japanese (JA)' },
    { code: 'ru', label: 'Russian (RU)' },
  ];

  const DEFAULT_VOICES = [
    { id: '', label: 'Auto-clone speaker voice' },
    { id: 'Kore', label: 'Kore - confident, neutral' },
    { id: 'Puck', label: 'Puck - lively, energetic' },
    { id: 'Charon', label: 'Charon - deep, informative' },
    { id: 'Fenrir', label: 'Fenrir - expressive, dynamic' },
    { id: 'Aoede', label: 'Aoede - soft, narrative' },
    { id: 'Zephyr', label: 'Zephyr - clear, modern' },
    { id: 'Orus', label: 'Orus - crisp, documentary' },
    { id: 'Leda', label: 'Leda - calm, warm' },
  ];

  let settings = { ...DEFAULT_SETTINGS };
  let voices = [...DEFAULT_VOICES];
  let isActive = false;
  let isStarting = false;
  let connectionState = 'idle';
  let statusDetail = 'Ready';
  let isDubSpeaking = false;
  let panelOpen = false;
  let currentVideoId = null;
  let txBytes = 0;
  let rxBytes = 0;
  let lastStatsUpdateTs = 0;
  let keepaliveTimer = null;

  // Web Audio graph state
  let audioCtx = null;
  let workletsLoaded = false;
  let captureNode = null;
  let silentSinkGain = null;
  let playbackNode = null;
  let dubGainNode = null;
  let attachedVideo = null;
  const videoAudioGraphMap = new WeakMap(); // video -> { sourceNode, originalGain }

  // Port to background.js
  let port = null;

  // Subtitle buffers
  let inputTranscriptBuf = '';
  let outputTranscriptBuf = '';
  let subtitleHideTimer = null;

  // UI refs (inside Shadow DOM + player button)
  let playerButton = null;
  let playerButtonDot = null;
  let uiRefs = null;
  let subtitleRefs = null;

  // --- Utilities ---

  // Firefox Content-Script Xray helper: safely clones plain JS objects into
  // the page compartment when posting messages to AudioWorkletNode.port.
  function toPageObject(obj) {
    if (typeof cloneInto === 'function') {
      return cloneInto(obj, window);
    }
    return obj;
  }

  function postToWorklet(workletNode, payload) {
    if (!workletNode) return;
    workletNode.port.postMessage(toPageObject(payload));
  }

  function getVideoElement() {
    const videos = Array.from(document.querySelectorAll('video'));
    const playing = videos.find(
      (v) => !v.paused && !v.ended && v.readyState >= 2 && v.offsetWidth > 0
    );
    if (playing) return playing;
    const main = document.querySelector('video.html5-main-video');
    if (main && (main.readyState > 0 || main.currentSrc)) return main;
    const withSrc = videos.find((v) => v.readyState > 0 || v.currentSrc);
    return withSrc || main || videos[0] || null;
  }

  function getYouTubeVideoId() {
    const params = new URLSearchParams(window.location.search);
    if (params.has('v')) return params.get('v');
    const shortsMatch = window.location.pathname.match(/^\/shorts\/([A-Za-z0-9_-]+)/);
    if (shortsMatch) return shortsMatch[1];
    const liveMatch = window.location.pathname.match(/^\/live\/([A-Za-z0-9_-]+)/);
    if (liveMatch) return liveMatch[1];
    return null;
  }

  function getVideoMetadata() {
    const titleEl =
      document.querySelector('h1.ytd-watch-metadata yt-formatted-string') ||
      document.querySelector('h1.title yt-formatted-string') ||
      document.querySelector('meta[name="title"]');
    const channelEl =
      document.querySelector('#owner #channel-name a') ||
      document.querySelector('ytd-channel-name a');

    const title = titleEl
      ? (titleEl.textContent || titleEl.getAttribute('content') || '').trim()
      : document.title.replace(/\s*-\s*YouTube$/, '').trim();
    const channel = channelEl ? (channelEl.textContent || '').trim() : '';
    return { title, channel };
  }

  async function loadSettings() {
    try {
      const stored = await browser.storage.local.get('ytLiveDubSettings');
      if (stored && stored.ytLiveDubSettings) {
        settings = { ...DEFAULT_SETTINGS, ...stored.ytLiveDubSettings };
      }
    } catch (_err) {
      // Storage unavailable
    }
  }

  async function saveSettings() {
    try {
      await browser.storage.local.set({ ytLiveDubSettings: settings });
    } catch (_err) {
      // Ignore storage errors
    }
  }

  async function fetchVoices() {
    try {
      const res = await browser.runtime.sendMessage({ type: 'FETCH_VOICES' });
      if (res && res.ok && res.data && Array.isArray(res.data.voices) && res.data.voices.length > 0) {
        voices = res.data.voices.map((v) => ({
          id: v.id || '',
          label: v.style ? `${v.label} — ${v.style}` : v.label,
        }));
        populateVoiceSelect();
      }
    } catch (_err) {
      // Keep default list
    }
  }

  // --- Audio Pipeline ---

  async function loadWorkletWithFallback(ctx, relativePath) {
    const extUrl = browser.runtime.getURL(relativePath);
    try {
      await ctx.audioWorklet.addModule(extUrl);
      return;
    } catch (_directErr) {
      const resp = await fetch(extUrl);
      if (!resp.ok) {
        throw new Error(`Failed to fetch worklet ${relativePath}: HTTP ${resp.status}`);
      }
      const code = await resp.text();
      const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
      try {
        await ctx.audioWorklet.addModule(blobUrl);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    }
  }

  async function ensureAudioGraph(video) {
    if (!audioCtx) {
      audioCtx = new AudioContext({ latencyHint: 'interactive' });
    }
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    if (!workletsLoaded) {
      await loadWorkletWithFallback(audioCtx, 'worklets/capture-processor.js');
      await loadWorkletWithFallback(audioCtx, 'worklets/playback-processor.js');
      workletsLoaded = true;
    }

    if (!captureNode) {
      captureNode = new AudioWorkletNode(audioCtx, 'yt-dub-capture-processor');
      // CRITICAL for Firefox Web Audio: an AudioWorkletNode with no path to
      // audioCtx.destination is skipped by the audio render graph and never runs
      // process(). Routing through a zero-gain sink keeps it pulled silently.
      silentSinkGain = audioCtx.createGain();
      silentSinkGain.gain.value = 0;
      captureNode.connect(silentSinkGain);
      silentSinkGain.connect(audioCtx.destination);

      captureNode.port.onmessage = (event) => {
        try {
          const msg = event.data;
          if (msg && msg.type === 'pcm' && typeof msg.b64 === 'string' && port && isActive) {
            const chunkBytes = typeof msg.bytes === 'number' ? msg.bytes : Math.floor((msg.b64.length * 3) / 4);
            txBytes += chunkBytes;
            port.postMessage({
              type: 'pcm',
              data: msg.b64,
            });
            maybeUpdateTelemetry();
          }
        } catch (err) {
          connectionState = 'error';
          statusDetail = `Audio stream error: ${err.message}`;
          updateUiState();
        }
      };
    }

    if (!playbackNode) {
      playbackNode = new AudioWorkletNode(audioCtx, 'yt-dub-playback-processor');
      dubGainNode = audioCtx.createGain();
      dubGainNode.gain.value = settings.dubVolume;
      playbackNode.connect(dubGainNode);
      dubGainNode.connect(audioCtx.destination);

      playbackNode.port.onmessage = (event) => {
        const msg = event.data;
        if (msg && msg.type === 'speaking') {
          isDubSpeaking = Boolean(msg.active);
          applyAudioDucking();
          updateUiState();
        }
      };
    }

    let videoNodes = videoAudioGraphMap.get(video);
    if (!videoNodes) {
      const sourceNode = audioCtx.createMediaElementSource(video);
      const originalGain = audioCtx.createGain();
      originalGain.gain.value = 1.0;
      sourceNode.connect(originalGain);
      originalGain.connect(audioCtx.destination);
      videoNodes = { sourceNode, originalGain };
      videoAudioGraphMap.set(video, videoNodes);
    }

    // Reconnect captureNode to current video source if changed
    if (attachedVideo !== video) {
      if (attachedVideo) {
        const prev = videoAudioGraphMap.get(attachedVideo);
        if (prev) {
          try {
            prev.sourceNode.disconnect(captureNode);
          } catch (_e) {
            // Not connected
          }
        }
        detachVideoListeners(attachedVideo);
      }

      videoNodes.sourceNode.connect(captureNode);
      attachVideoListeners(video);
      attachedVideo = video;
    }

    return videoNodes;
  }

  function applyAudioDucking() {
    if (!audioCtx || !attachedVideo) return;
    const videoNodes = videoAudioGraphMap.get(attachedVideo);
    if (!videoNodes) return;

    const now = audioCtx.currentTime;
    let targetGain = 1.0;
    if (isActive) {
      if (settings.autoDuck) {
        targetGain = isDubSpeaking ? settings.duckVolume : 1.0;
      } else {
        targetGain = settings.duckVolume;
      }
    }
    const timeConstant = targetGain < videoNodes.originalGain.gain.value ? 0.06 : 0.22;
    videoNodes.originalGain.gain.setTargetAtTime(targetGain, now, timeConstant);
  }

  function applyDubVolume() {
    if (!audioCtx || !dubGainNode) return;
    dubGainNode.gain.setTargetAtTime(settings.dubVolume, audioCtx.currentTime, 0.04);
  }

  // --- Video Player Event Sync ---

  const onVideoPause = () => {
    if (!isActive) return;
    postToWorklet(captureNode, { type: 'setActive', active: false });
    postToWorklet(playbackNode, { type: 'clear' });
    isDubSpeaking = false;
    applyAudioDucking();
    if (port) port.postMessage({ type: 'pause' });
  };

  const onVideoPlay = async () => {
    if (!isActive) return;
    if (audioCtx && audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    postToWorklet(captureNode, { type: 'setActive', active: true });
    if (port) port.postMessage({ type: 'resume' });
  };

  const onVideoSeeked = () => {
    if (!isActive) return;
    postToWorklet(playbackNode, { type: 'clear' });
    isDubSpeaking = false;
    applyAudioDucking();
    clearSubtitles();
    if (port) port.postMessage({ type: 'seek' });
  };

  function attachVideoListeners(video) {
    video.addEventListener('pause', onVideoPause);
    video.addEventListener('play', onVideoPlay);
    video.addEventListener('seeked', onVideoSeeked);
  }

  function detachVideoListeners(video) {
    video.removeEventListener('pause', onVideoPause);
    video.removeEventListener('play', onVideoPlay);
    video.removeEventListener('seeked', onVideoSeeked);
  }

  // --- Session Lifecycle ---

  function buildStartPayload(type = 'start') {
    const meta = settings.useVideoContext ? getVideoMetadata() : { title: '', channel: '' };
    return {
      type,
      target_language: settings.targetLanguage,
      voice_name: settings.voiceName || '',
      video_title: meta.title,
      channel_name: meta.channel,
      custom_glossary: settings.customGlossary || '',
    };
  }

  function startKeepalive() {
    stopKeepalive();
    // Keeps Firefox MV3 event page awake even during long video pauses
    keepaliveTimer = setInterval(() => {
      if (port && isActive) {
        try {
          port.postMessage({ type: 'ping' });
        } catch (_e) {
          // Handled by onDisconnect
        }
      }
    }, 12000);
  }

  function stopKeepalive() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  function ensurePort() {
    if (port) return port;
    port = browser.runtime.connect({ name: 'yt-live-dub-stream' });
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object' || msg.type === 'pong') return;

      if (msg.type === 'audio' && typeof msg.data === 'string') {
        if (playbackNode && isActive) {
          try {
            const approxBytes = Math.floor((msg.data.length * 3) / 4);
            rxBytes += approxBytes;
            postToWorklet(playbackNode, { type: 'pcm', b64: msg.data });
            maybeUpdateTelemetry();
          } catch (err) {
            connectionState = 'error';
            statusDetail = `Playback error: ${err.message}`;
            updateUiState();
          }
        }
        return;
      }

      if (msg.type === 'interrupted') {
        postToWorklet(playbackNode, { type: 'clear' });
        isDubSpeaking = false;
        applyAudioDucking();
        return;
      }

      if (msg.type === 'transcript') {
        handleTranscript(msg.role, msg.text || '');
        return;
      }

      if (msg.type === 'status') {
        connectionState = msg.state || 'idle';
        statusDetail = msg.detail || '';
        if (
          connectionState === 'error' &&
          (msg.code === 'MISSING_API_KEY' ||
            msg.code === 'BACKEND_UNREACHABLE' ||
            msg.code === 'STREAM_ENDED' ||
            msg.code === 'AUDIO_TX_ERROR' ||
            (typeof msg.code === 'string' && msg.code.startsWith('WS_')))
        ) {
          isActive = false;
          isDubSpeaking = false;
          stopKeepalive();
          postToWorklet(captureNode, { type: 'setActive', active: false });
          applyAudioDucking();
        }
        updateUiState();
      }
    });

    port.onDisconnect.addListener(() => {
      port = null;
      if (isActive) {
        // Auto-recover seamlessly if Firefox restarted the MV3 background script
        connectionState = 'reconnecting';
        statusDetail = 'Reconnecting background stream...';
        updateUiState();
        setTimeout(() => {
          if (!isActive) return;
          try {
            const recovered = ensurePort();
            recovered.postMessage(buildStartPayload('start'));
          } catch (_err) {
            connectionState = 'error';
            statusDetail = 'Lost connection to extension background worker';
            isActive = false;
            stopKeepalive();
            postToWorklet(captureNode, { type: 'setActive', active: false });
            applyAudioDucking();
            updateUiState();
          }
        }, 300);
      }
    });
    return port;
  }

  async function startDubbing() {
    if (isStarting) return;
    isStarting = true;
    try {
      const video = getVideoElement();
      if (!video) {
        connectionState = 'error';
        statusDetail = 'No YouTube video element found on this page.';
        updateUiState();
        return;
      }

      try {
        await ensureAudioGraph(video);
      } catch (err) {
        connectionState = 'error';
        statusDetail = `Audio capture error: ${err.message}`;
        updateUiState();
        return;
      }

      currentVideoId = getYouTubeVideoId();
      txBytes = 0;
      rxBytes = 0;
      isActive = true;
      clearSubtitles();
      postToWorklet(playbackNode, { type: 'clear' });

      const activePort = ensurePort();
      startKeepalive();
      activePort.postMessage(buildStartPayload('start'));

      const shouldCapture = !video.paused && !video.ended;
      postToWorklet(captureNode, { type: 'setActive', active: shouldCapture });

      applyAudioDucking();
      applyDubVolume();
      updateUiState();
      maybeUpdateTelemetry(true);
    } finally {
      isStarting = false;
    }
  }

  function stopDubbing() {
    isActive = false;
    isDubSpeaking = false;
    connectionState = 'stopped';
    statusDetail = 'Stopped';
    stopKeepalive();

    postToWorklet(captureNode, { type: 'setActive', active: false });
    postToWorklet(playbackNode, { type: 'clear' });
    if (port) {
      try {
        port.postMessage({ type: 'stop' });
      } catch (_e) {
        // Ignore
      }
    }

    applyAudioDucking();
    clearSubtitles();
    updateUiState();
  }

  function pushLiveConfigUpdate() {
    if (!isActive || !port) return;
    postToWorklet(playbackNode, { type: 'clear' });
    isDubSpeaking = false;
    applyAudioDucking();
    clearSubtitles();
    port.postMessage(buildStartPayload('update_config'));
  }

  // --- Live Bilingual Subtitles ---

  function handleTranscript(role, text) {
    const clean = text.trim();
    if (!clean) return;

    if (role === 'input') {
      inputTranscriptBuf = appendTranscriptTail(inputTranscriptBuf, clean, 140);
    } else if (role === 'output') {
      outputTranscriptBuf = appendTranscriptTail(outputTranscriptBuf, clean, 180);
    }
    renderSubtitles();
  }

  function appendTranscriptTail(existing, chunk, maxChars) {
    const joined = existing ? `${existing} ${chunk}` : chunk;
    const normalized = joined.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxChars) return normalized;
    // Keep the most recent words cleanly
    const sliced = normalized.slice(-maxChars);
    const firstSpace = sliced.indexOf(' ');
    return firstSpace > 0 ? sliced.slice(firstSpace + 1) : sliced;
  }

  function clearSubtitles() {
    inputTranscriptBuf = '';
    outputTranscriptBuf = '';
    if (subtitleHideTimer) {
      clearTimeout(subtitleHideTimer);
      subtitleHideTimer = null;
    }
    if (subtitleRefs) {
      subtitleRefs.container.classList.remove('visible');
      subtitleRefs.orig.textContent = '';
      subtitleRefs.trans.textContent = '';
    }
  }

  function renderSubtitles() {
    if (!subtitleRefs) return;
    if (!settings.showSubtitles || !isActive) {
      subtitleRefs.container.classList.remove('visible');
      return;
    }

    subtitleRefs.orig.textContent = settings.showOriginalSubtitle ? inputTranscriptBuf : '';
    subtitleRefs.orig.style.display =
      settings.showOriginalSubtitle && inputTranscriptBuf ? 'block' : 'none';
    subtitleRefs.trans.textContent = outputTranscriptBuf;

    if (outputTranscriptBuf || (settings.showOriginalSubtitle && inputTranscriptBuf)) {
      subtitleRefs.container.classList.add('visible');
      if (subtitleHideTimer) clearTimeout(subtitleHideTimer);
      subtitleHideTimer = setTimeout(() => {
        if (subtitleRefs) subtitleRefs.container.classList.remove('visible');
      }, 6500);
    }
  }

  // --- DOM Helpers (Trusted-Types Safe: zero innerHTML) ---

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'dataset') {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = dv;
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v !== null && v !== undefined) {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children) {
      if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else if (child) node.appendChild(child);
    }
    return node;
  }

  function createSvgIcon(size = 22) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');

    const bars = [
      [3, 10, 2.2, 4],
      [7.2, 6, 2.2, 12],
      [11.4, 3.5, 2.2, 17],
      [15.6, 7, 2.2, 10],
      [19.8, 10, 2.2, 4],
    ];
    for (const [x, y, w, h] of bars) {
      const rect = document.createElementNS(ns, 'rect');
      rect.setAttribute('x', String(x));
      rect.setAttribute('y', String(y));
      rect.setAttribute('width', String(w));
      rect.setAttribute('height', String(h));
      rect.setAttribute('rx', '1.1');
      rect.setAttribute('fill', 'currentColor');
      svg.appendChild(rect);
    }
    return svg;
  }

  // --- Shadow DOM Floating Panel & Subtitle Overlay ---

  const PANEL_CSS = `
    :host {
      all: initial;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    }
    * { box-sizing: border-box; }

    .panel {
      position: fixed;
      top: 70px;
      right: 20px;
      width: 344px;
      max-width: calc(100vw - 24px);
      background: hsla(224, 34%, 11%, 0.94);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      color: hsl(214, 32%, 94%);
      border: 1px solid hsla(217, 33%, 42%, 0.35);
      border-radius: 16px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.04) inset;
      padding: 16px;
      z-index: 2147483640;
      opacity: 0;
      transform: translateY(-8px) scale(0.98);
      pointer-events: none;
      transition: opacity 180ms ease, transform 200ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    .panel.open {
      opacity: 1;
      transform: translateY(0) scale(1);
      pointer-events: auto;
    }

    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 14px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 9px;
    }
    .brand-badge {
      width: 30px;
      height: 30px;
      border-radius: 9px;
      background: linear-gradient(135deg, hsl(199, 89%, 52%), hsl(245, 86%, 67%));
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 4px 14px hsla(225, 85%, 60%, 0.35);
    }
    .brand-title {
      font-size: 14px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: #f8fafc;
    }
    .brand-sub {
      font-size: 11px;
      color: hsl(215, 20%, 65%);
    }
    .close-btn {
      background: transparent;
      border: none;
      color: hsl(215, 20%, 65%);
      width: 28px;
      height: 28px;
      border-radius: 8px;
      font-size: 18px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 140ms ease, color 140ms ease;
    }
    .close-btn:hover {
      background: hsla(215, 28%, 35%, 0.45);
      color: #fff;
    }

    .status-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border-radius: 10px;
      background: hsla(222, 32%, 17%, 0.9);
      border: 1px solid hsla(217, 28%, 32%, 0.5);
      margin-bottom: 14px;
      font-size: 12px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: hsl(215, 16%, 50%);
      transition: background 180ms ease, box-shadow 180ms ease;
    }
    .dot.live {
      background: hsl(156, 72%, 52%);
      box-shadow: 0 0 10px hsla(156, 72%, 52%, 0.85);
    }
    .dot.speaking {
      background: hsl(192, 95%, 58%);
      box-shadow: 0 0 12px hsla(192, 95%, 58%, 0.95);
      animation: pulse 1.1s infinite ease-in-out;
    }
    .dot.connecting, .dot.reconnecting {
      background: hsl(43, 96%, 56%);
      animation: pulse 1s infinite ease-in-out;
    }
    .dot.paused, .dot.paused_standby {
      background: hsl(217, 91%, 65%);
    }
    .dot.error {
      background: hsl(0, 84%, 60%);
      box-shadow: 0 0 8px hsla(0, 84%, 60%, 0.7);
    }
    @keyframes pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.35); opacity: 0.6; }
    }
    .status-text {
      color: hsl(214, 24%, 84%);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }

    .section {
      margin-bottom: 12px;
    }
    .label-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
      font-size: 11.5px;
      font-weight: 600;
      color: hsl(215, 20%, 72%);
    }
    .val-pill {
      font-variant-numeric: tabular-nums;
      color: hsl(199, 89%, 70%);
      font-weight: 600;
    }

    .lang-switch {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      background: hsla(222, 32%, 17%, 0.9);
      padding: 4px;
      border-radius: 11px;
      border: 1px solid hsla(217, 28%, 32%, 0.45);
    }
    .lang-btn {
      border: none;
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      background: transparent;
      color: hsl(215, 20%, 72%);
      transition: all 150ms ease;
    }
    .lang-btn:hover {
      color: #fff;
    }
    .lang-btn.active {
      background: linear-gradient(135deg, hsla(199, 89%, 52%, 0.28), hsla(245, 86%, 67%, 0.34));
      color: #fff;
      box-shadow: 0 0 0 1px hsla(199, 89%, 62%, 0.55) inset;
    }

    .primary-btn {
      width: 100%;
      padding: 11px 14px;
      border: none;
      border-radius: 11px;
      font-size: 13.5px;
      font-weight: 700;
      cursor: pointer;
      color: #fff;
      background: linear-gradient(135deg, hsl(199, 89%, 48%), hsl(245, 78%, 62%));
      box-shadow: 0 8px 20px hsla(224, 80%, 50%, 0.35);
      transition: transform 120ms ease, filter 150ms ease, background 180ms ease;
      margin-bottom: 14px;
    }
    .primary-btn:hover { filter: brightness(1.08); }
    .primary-btn:active { transform: scale(0.985); }
    .primary-btn.stop {
      background: linear-gradient(135deg, hsl(350, 78%, 54%), hsl(12, 78%, 50%));
      box-shadow: 0 8px 20px hsla(350, 78%, 45%, 0.32);
    }

    select, input[type="text"] {
      width: 100%;
      padding: 8px 10px;
      border-radius: 9px;
      border: 1px solid hsla(217, 28%, 34%, 0.65);
      background: hsla(222, 32%, 16%, 0.95);
      color: #f1f5f9;
      font-size: 12.5px;
      outline: none;
      transition: border-color 140ms ease;
    }
    select:focus, input[type="text"]:focus {
      border-color: hsl(199, 89%, 58%);
    }

    input[type="range"] {
      width: 100%;
      accent-color: hsl(199, 89%, 56%);
      cursor: pointer;
      height: 5px;
    }

    .toggles {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding-top: 4px;
    }
    .toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12.5px;
      color: hsl(214, 24%, 86%);
      cursor: pointer;
      user-select: none;
    }
    .toggle-row input {
      width: 16px;
      height: 16px;
      accent-color: hsl(199, 89%, 56%);
      cursor: pointer;
    }

    .divider {
      height: 1px;
      background: hsla(217, 28%, 32%, 0.45);
      margin: 10px 0 12px;
    }

    .advanced-summary {
      font-size: 11.5px;
      font-weight: 600;
      color: hsl(215, 20%, 68%);
      cursor: pointer;
      user-select: none;
      margin-bottom: 6px;
    }

    .telemetry {
      margin-top: 10px;
      padding-top: 8px;
      border-top: 1px solid hsla(217, 28%, 32%, 0.35);
      display: flex;
      justify-content: space-between;
      font-size: 10.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: hsl(215, 18%, 58%);
    }
  `;

  const SUBTITLE_CSS = `
    :host {
      all: initial;
      font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    }
    .sub-wrap {
      position: absolute;
      left: 50%;
      bottom: 68px;
      transform: translateX(-50%) translateY(6px);
      max-width: min(82%, 820px);
      padding: 9px 16px;
      border-radius: 12px;
      background: hsla(224, 38%, 8%, 0.84);
      backdrop-filter: blur(10px);
      border: 1px solid hsla(215, 28%, 45%, 0.28);
      text-align: center;
      pointer-events: none;
      opacity: 0;
      transition: opacity 180ms ease, transform 180ms ease;
      z-index: 60;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
    }
    .sub-wrap.visible {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
    .sub-orig {
      font-size: 13px;
      line-height: 1.35;
      color: hsla(214, 24%, 82%, 0.78);
      margin-bottom: 3px;
    }
    .sub-trans {
      font-size: 18px;
      font-weight: 600;
      line-height: 1.38;
      color: #ffffff;
      text-shadow: 0 1px 3px rgba(0, 0, 0, 0.7);
    }
  `;

  function mountPanel() {
    if (uiRefs) return;

    const host = el('div', { id: 'yt-live-dub-panel-host' });
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(el('style', { text: PANEL_CSS }));

    const statusDot = el('span', { className: 'dot' });
    const statusText = el('span', { className: 'status-text', text: statusDetail });

    const langSelect = el(
      'select',
      {
        onChange: (e) => selectLanguage(e.target.value),
      },
      TARGET_LANGUAGES.map((l) => el('option', { value: l.code, text: l.label }))
    );

    const toggleBtn = el('button', {
      className: 'primary-btn',
      text: 'Start live dub',
      onClick: () => (isActive ? stopDubbing() : startDubbing()),
    });

    const voiceSelect = el('select', {
      onChange: (e) => {
        settings.voiceName = e.target.value;
        saveSettings();
        pushLiveConfigUpdate();
      },
    });

    const duckValLabel = el('span', { className: 'val-pill' });
    const duckSlider = el('input', {
      type: 'range',
      min: '0',
      max: '60',
      step: '2',
      onInput: (e) => {
        settings.duckVolume = Number(e.target.value) / 100;
        duckValLabel.textContent = `${e.target.value}%`;
        applyAudioDucking();
        saveSettings();
      },
    });

    const dubValLabel = el('span', { className: 'val-pill' });
    const dubSlider = el('input', {
      type: 'range',
      min: '20',
      max: '200',
      step: '5',
      onInput: (e) => {
        settings.dubVolume = Number(e.target.value) / 100;
        dubValLabel.textContent = `${e.target.value}%`;
        applyDubVolume();
        saveSettings();
      },
    });

    const autoDuckCheckbox = el('input', {
      type: 'checkbox',
      onChange: (e) => {
        settings.autoDuck = e.target.checked;
        applyAudioDucking();
        saveSettings();
      },
    });

    const subCheckbox = el('input', {
      type: 'checkbox',
      onChange: (e) => {
        settings.showSubtitles = e.target.checked;
        renderSubtitles();
        saveSettings();
      },
    });

    const origSubCheckbox = el('input', {
      type: 'checkbox',
      onChange: (e) => {
        settings.showOriginalSubtitle = e.target.checked;
        renderSubtitles();
        saveSettings();
      },
    });

    const ctxCheckbox = el('input', {
      type: 'checkbox',
      onChange: (e) => {
        settings.useVideoContext = e.target.checked;
        saveSettings();
        pushLiveConfigUpdate();
      },
    });

    const glossaryInput = el('input', {
      type: 'text',
      placeholder: 'Terms: Kubernetes, LoRA, FastAPI...',
      maxlength: '200',
      onChange: (e) => {
        settings.customGlossary = e.target.value.trim();
        saveSettings();
        pushLiveConfigUpdate();
      },
    });

    const telemetryLeft = el('span', { text: '↑ 0 KB · ↓ 0 KB' });
    const telemetryRight = el('span', { text: 'Audio: -' });

    const panel = el('div', { className: 'panel' }, [
      el('div', { className: 'header' }, [
        el('div', { className: 'brand' }, [
          el('div', { className: 'brand-badge' }, [createSvgIcon(17)]),
          el('div', {}, [
            el('div', { className: 'brand-title', text: 'YouTube Live Dub' }),
            el('div', { className: 'brand-sub', text: 'local proxy · 127.0.0.1:8765' }),
          ]),
        ]),
        el('button', {
          className: 'close-btn',
          title: 'Close',
          text: '×',
          onClick: () => setPanelOpen(false),
        }),
      ]),
      el('div', { className: 'status-bar' }, [statusDot, statusText]),
      el('div', { className: 'section' }, [
        el('div', { className: 'label-row' }, [el('span', { text: 'Target language' })]),
        langSelect,
      ]),
      toggleBtn,
      el('div', { className: 'section' }, [
        el('div', { className: 'label-row' }, [el('span', { text: 'Dubbing voice' })]),
        voiceSelect,
      ]),
      el('div', { className: 'section' }, [
        el('div', { className: 'label-row' }, [
          el('span', { text: 'Original audio while speaking' }),
          duckValLabel,
        ]),
        duckSlider,
      ]),
      el('div', { className: 'section' }, [
        el('div', { className: 'label-row' }, [
          el('span', { text: 'Translated voice volume' }),
          dubValLabel,
        ]),
        dubSlider,
      ]),
      el('div', { className: 'divider' }),
      el('div', { className: 'toggles' }, [
        el('label', { className: 'toggle-row' }, [
          el('span', { text: 'Auto-duck original audio' }),
          autoDuckCheckbox,
        ]),
        el('label', { className: 'toggle-row' }, [
          el('span', { text: 'Live subtitle overlay' }),
          subCheckbox,
        ]),
        el('label', { className: 'toggle-row' }, [
          el('span', { text: 'Show source transcript' }),
          origSubCheckbox,
        ]),
      ]),
      el('div', { className: 'divider' }),
      el('details', {}, [
        el('summary', { className: 'advanced-summary', text: 'Advanced (context & glossary)' }),
        el('label', { className: 'toggle-row', style: 'margin:8px 0;' }, [
          el('span', { text: 'Send video title as context' }),
          ctxCheckbox,
        ]),
        el('div', { className: 'section', style: 'margin-bottom:0;' }, [
          el('div', { className: 'label-row' }, [el('span', { text: 'Custom glossary (optional)' })]),
          glossaryInput,
        ]),
      ]),
      el('div', { className: 'telemetry' }, [telemetryLeft, telemetryRight]),
    ]);

    shadow.appendChild(panel);
    document.documentElement.appendChild(host);

    uiRefs = {
      panel,
      statusDot,
      statusText,
      langSelect,
      toggleBtn,
      voiceSelect,
      duckSlider,
      duckValLabel,
      dubSlider,
      dubValLabel,
      autoDuckCheckbox,
      subCheckbox,
      origSubCheckbox,
      ctxCheckbox,
      glossaryInput,
      telemetryLeft,
      telemetryRight,
    };

    populateVoiceSelect();
    syncInputsFromSettings();
    updateUiState();

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && panelOpen) setPanelOpen(false);
    });
  }

  function mountSubtitleOverlay() {
    const player = document.querySelector('.html5-video-player');
    if (!player) return;
    if (player.querySelector('#yt-live-dub-subtitles-host')) return;

    const host = el('div', { id: 'yt-live-dub-subtitles-host' });
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(el('style', { text: SUBTITLE_CSS }));

    const orig = el('div', { className: 'sub-orig' });
    const trans = el('div', { className: 'sub-trans' });
    const container = el('div', { className: 'sub-wrap' }, [orig, trans]);
    shadow.appendChild(container);
    player.appendChild(host);

    subtitleRefs = { host, container, orig, trans };
  }

  function injectPlayerButton() {
    const rightControls = document.querySelector('.ytp-right-controls');
    if (!rightControls) return;
    if (rightControls.querySelector('#yt-live-dub-ytp-btn')) return;

    const dot = el('span', {
      style:
        'position:absolute;top:9px;right:8px;width:7px;height:7px;border-radius:50%;' +
        'background:transparent;transition:background 180ms ease,box-shadow 180ms ease;',
    });

    const btn = el(
      'button',
      {
        id: 'yt-live-dub-ytp-btn',
        className: 'ytp-button',
        title: 'YouTube Live Dub',
        style:
          'position:relative;display:inline-flex;align-items:center;justify-content:center;' +
          'vertical-align:top;color:#fff;opacity:0.92;',
        onClick: (e) => {
          e.stopPropagation();
          setPanelOpen(!panelOpen);
        },
      },
      [createSvgIcon(22), dot]
    );

    rightControls.prepend(btn);
    playerButton = btn;
    playerButtonDot = dot;
    updateUiState();
  }

  function populateVoiceSelect() {
    if (!uiRefs) return;
    const select = uiRefs.voiceSelect;
    while (select.firstChild) select.removeChild(select.firstChild);
    for (const v of voices) {
      select.appendChild(el('option', { value: v.id, text: v.label }));
    }
    select.value = settings.voiceName || '';
  }

  function syncInputsFromSettings() {
    if (!uiRefs) return;
    uiRefs.langSelect.value = settings.targetLanguage;
    uiRefs.voiceSelect.value = settings.voiceName || '';

    const duckPct = Math.round(settings.duckVolume * 100);
    uiRefs.duckSlider.value = String(duckPct);
    uiRefs.duckValLabel.textContent = `${duckPct}%`;

    const dubPct = Math.round(settings.dubVolume * 100);
    uiRefs.dubSlider.value = String(dubPct);
    uiRefs.dubValLabel.textContent = `${dubPct}%`;

    uiRefs.autoDuckCheckbox.checked = settings.autoDuck;
    uiRefs.subCheckbox.checked = settings.showSubtitles;
    uiRefs.origSubCheckbox.checked = settings.showOriginalSubtitle;
    uiRefs.ctxCheckbox.checked = settings.useVideoContext;
    uiRefs.glossaryInput.value = settings.customGlossary || '';
  }

  function selectLanguage(code) {
    if (settings.targetLanguage === code) return;
    settings.targetLanguage = code;
    saveSettings();
    syncInputsFromSettings();
    pushLiveConfigUpdate();
  }

  function setPanelOpen(open) {
    panelOpen = Boolean(open);
    mountPanel();
    if (uiRefs) {
      uiRefs.panel.classList.toggle('open', panelOpen);
    }
  }

  function maybeUpdateTelemetry(force = false) {
    if (!uiRefs) return;
    const now = performance.now();
    if (!force && now - lastStatsUpdateTs < 350) return;
    lastStatsUpdateTs = now;
    const txKb = (txBytes / 1024).toFixed(1);
    const rxKb = (rxBytes / 1024).toFixed(1);
    uiRefs.telemetryLeft.textContent = `↑ ${txKb} KB · ↓ ${rxKb} KB`;
    uiRefs.telemetryRight.textContent = `Audio: ${audioCtx ? audioCtx.state : '—'}`;
  }

  function updateUiState() {
    maybeUpdateTelemetry(true);
    if (uiRefs) {
      const dotClass =
        connectionState === 'live' && isDubSpeaking ? 'speaking' : connectionState;
      uiRefs.statusDot.className = `dot ${dotClass}`;

      const langLabel = settings.targetLanguage.toUpperCase();
      const friendlyState = {
        idle: 'Ready',
        connecting: 'Connecting to Gemini Live...',
        live: isDubSpeaking
          ? `Live (${langLabel}) · speaking`
          : `Live (${langLabel}) · listening`,
        paused: 'Paused (waiting for Play)',
        paused_standby: 'Standby (saving API quota)',
        reconnecting: 'Reconnecting stream...',
        stopped: 'Stopped',
        error: statusDetail || 'Connection error',
      };
      uiRefs.statusText.textContent =
        connectionState === 'error' ? statusDetail || 'Error' : friendlyState[connectionState] || statusDetail;

      uiRefs.toggleBtn.textContent = isActive ? 'Stop dubbing' : 'Start live dub';
      uiRefs.toggleBtn.classList.toggle('stop', isActive);
    }

    if (playerButtonDot) {
      if (!isActive) {
        playerButtonDot.style.background = 'transparent';
        playerButtonDot.style.boxShadow = 'none';
      } else if (connectionState === 'error') {
        playerButtonDot.style.background = '#f87171';
        playerButtonDot.style.boxShadow = '0 0 8px #f87171';
      } else if (connectionState === 'live') {
        playerButtonDot.style.background = isDubSpeaking ? '#38bdf8' : '#34d399';
        playerButtonDot.style.boxShadow = isDubSpeaking ? '0 0 10px #38bdf8' : '0 0 8px #34d399';
      } else {
        playerButtonDot.style.background = '#fbbf24';
        playerButtonDot.style.boxShadow = '0 0 8px #fbbf24';
      }
    }
  }

  // --- Popup RPC Handler ---

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return undefined;

    if (msg.type === 'GET_TAB_STATE') {
      return Promise.resolve({
        isActive,
        connectionState,
        statusDetail,
        settings,
        videoFound: Boolean(getVideoElement()),
        videoTitle: getVideoMetadata().title,
      });
    }
    if (msg.type === 'TOGGLE_PANEL') {
      setPanelOpen(!panelOpen);
      return Promise.resolve({ ok: true });
    }
    if (msg.type === 'SET_LANGUAGE' && msg.language) {
      selectLanguage(msg.language);
      return Promise.resolve({ ok: true, settings });
    }
    if (msg.type === 'START_DUB') {
      return startDubbing().then(() => ({ ok: true, isActive, connectionState }));
    }
    if (msg.type === 'STOP_DUB') {
      stopDubbing();
      return Promise.resolve({ ok: true, isActive, connectionState });
    }
    return undefined;
  });

  // --- SPA Navigation & Init ---

  function handleNavigation() {
    injectPlayerButton();
    mountSubtitleOverlay();

    const newVideoId = getYouTubeVideoId();
    if (isActive && newVideoId && newVideoId !== currentVideoId) {
      currentVideoId = newVideoId;
      // Give YouTube DOM a moment to update title/video
      setTimeout(async () => {
        const video = getVideoElement();
        if (video) {
          try {
            await ensureAudioGraph(video);
          } catch (_e) {
            // Keep existing graph
          }
        }
        pushLiveConfigUpdate();
      }, 650);
    }
  }

  async function init() {
    await loadSettings();
    mountPanel();
    injectPlayerButton();
    mountSubtitleOverlay();
    fetchVoices();

    window.addEventListener('yt-navigate-finish', handleNavigation);

    const observer = new MutationObserver(() => {
      injectPlayerButton();
      mountSubtitleOverlay();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener('beforeunload', () => {
      if (isActive) stopDubbing();
    });
  }

  init();
})();
