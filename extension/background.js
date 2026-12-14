'use strict';

const BACKEND_HTTP = 'http://127.0.0.1:8765';

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== 'yt-live-dub-stream') return;

  let sessionId = null;
  let sessionToken = null;
  let streamAbort = null;
  let closed = false;
  let generation = 0;

  let b64Queue = [];
  let flushingPcm = false;

  const safePost = (msg) => {
    if (closed) return;
    try {
      port.postMessage(msg);
    } catch (_err) {
      // Port disconnected
    }
  };

  const stopSession = async (notifyServer = true) => {
    generation += 1;
    b64Queue = [];
    const sid = sessionId;
    const tok = sessionToken;
    sessionId = null;
    sessionToken = null;

    if (streamAbort) {
      try {
        streamAbort.abort();
      } catch (_e) {
        // Ignore
      }
      streamAbort = null;
    }

    if (notifyServer && sid && tok) {
      try {
        await fetch(
          `${BACKEND_HTTP}/api/session/${encodeURIComponent(sid)}/control?token=${encodeURIComponent(tok)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'stop' }),
            cache: 'no-store',
          }
        );
      } catch (_e) {
        // Stream abort already triggers server cleanup
      }
    }
  };

  const pumpAudioQueue = async (expectedGen) => {
    if (flushingPcm) return;
    flushingPcm = true;
    try {
      while (!closed && expectedGen === generation && sessionId && sessionToken && b64Queue.length > 0) {
        const batch = b64Queue.splice(0, 20);
        const sid = sessionId;
        const tok = sessionToken;

        const res = await fetch(
          `${BACKEND_HTTP}/api/session/${encodeURIComponent(sid)}/audio_b64?token=${encodeURIComponent(tok)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chunks: batch }),
            cache: 'no-store',
          }
        );
        if (!res.ok && expectedGen === generation) {
          if (res.status === 404 || res.status === 403) {
            break;
          }
        }
      }
    } catch (err) {
      if (!closed && expectedGen === generation) {
        safePost({
          type: 'status',
          state: 'error',
          code: 'AUDIO_TX_ERROR',
          detail: `Audio send error: ${err.message}`,
        });
      }
    } finally {
      flushingPcm = false;
    }
  };

  const readEventStream = async (sid, tok, abortCtrl, myGen) => {
    try {
      const res = await fetch(
        `${BACKEND_HTTP}/api/session/${encodeURIComponent(sid)}/events?token=${encodeURIComponent(tok)}`,
        {
          method: 'GET',
          signal: abortCtrl.signal,
          cache: 'no-store',
        }
      );
      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!closed && myGen === generation) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let nlIdx;
        while ((nlIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.type !== 'keepalive') {
              safePost(parsed);
            }
          } catch (_e) {
            // Skip malformed NDJSON line
          }
        }
      }

      if (!closed && myGen === generation) {
        safePost({
          type: 'status',
          state: 'error',
          code: 'STREAM_ENDED',
          detail: 'Translation stream closed by server',
        });
      }
    } catch (err) {
      if (abortCtrl.signal.aborted || closed || myGen !== generation) {
        return;
      }
      safePost({
        type: 'status',
        state: 'error',
        code: 'BACKEND_UNREACHABLE',
        detail: `Stream disconnected (127.0.0.1:8765): ${err.message}`,
      });
    }
  };

  const startSession = async (startPayload) => {
    await stopSession(true);
    const myGen = generation;

    safePost({
      type: 'status',
      state: 'connecting',
      detail: 'Connecting to local proxy 127.0.0.1:8765...',
    });

    try {
      const res = await fetch(`${BACKEND_HTTP}/api/session/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(startPayload),
        cache: 'no-store',
      });
      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`HTTP ${res.status}: ${errBody.slice(0, 120)}`);
      }
      const data = await res.json();
      if (closed || myGen !== generation) return;

      sessionId = data.session_id;
      sessionToken = data.token;
      streamAbort = new AbortController();
      readEventStream(sessionId, sessionToken, streamAbort, myGen);
      if (b64Queue.length > 0) {
        pumpAudioQueue(myGen);
      }
    } catch (err) {
      if (closed || myGen !== generation) return;
      safePost({
        type: 'status',
        state: 'error',
        code: 'BACKEND_UNREACHABLE',
        detail: `Local proxy 127.0.0.1:8765 unreachable (${err.message}). Run ./start.sh`,
      });
    }
  };

  const sendControl = async (payload) => {
    if (!sessionId || !sessionToken) return;
    try {
      await fetch(
        `${BACKEND_HTTP}/api/session/${encodeURIComponent(sessionId)}/control?token=${encodeURIComponent(sessionToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          cache: 'no-store',
        }
      );
    } catch (_err) {
      // Ignore transient control error
    }
  };

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      safePost({ type: 'pong' });
      return;
    }

    if (msg.type === 'start') {
      startSession(msg);
      return;
    }

    if (msg.type === 'stop') {
      stopSession(true);
      safePost({ type: 'status', state: 'stopped', detail: 'Stopped' });
      return;
    }

    if (msg.type === 'pcm') {
      if (typeof msg.data === 'string' && msg.data.length > 0) {
        if (b64Queue.length < 60) {
          b64Queue.push(msg.data);
          if (sessionId && sessionToken) {
            pumpAudioQueue(generation);
          }
        }
      }
      return;
    }

    sendControl(msg);
  });

  port.onDisconnect.addListener(() => {
    closed = true;
    stopSession(true);
  });
});

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== 'object') return undefined;

  if (msg.type === 'FETCH_HEALTH') {
    return fetch(`${BACKEND_HTTP}/health`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data) => ({ ok: true, data }))
      .catch((err) => ({ ok: false, error: err.message }));
  }

  if (msg.type === 'FETCH_VOICES') {
    return fetch(`${BACKEND_HTTP}/api/voices`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data) => ({ ok: true, data }))
      .catch((err) => ({ ok: false, error: err.message }));
  }

  return undefined;
});
