/**
 * PlaybackProcessor: lock-free ring buffer that accepts 24kHz 16-bit LE mono PCM
 * chunks (as pure base64 strings to avoid Firefox Xray ArrayBuffer compartment
 * restrictions) from Gemini 4 Live Translate, smoothly resamples to native
 * AudioContext sampleRate, eliminates clicks via short fades, and emits speaking
 * state for smooth Auto-Ducking of the original YouTube audio.
 */
const B64_LOOKUP = new Int16Array(128).fill(-1);
{
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) {
    B64_LOOKUP[chars.charCodeAt(i)] = i;
  }
}

function base64ToInt16Array(b64) {
  const len = b64.length;
  if (len === 0) return new Int16Array(0);
  let pad = 0;
  if (b64.charCodeAt(len - 1) === 61) pad++;
  if (len > 1 && b64.charCodeAt(len - 2) === 61) pad++;
  const byteLen = ((len * 3) >>> 2) - pad;
  const bytes = new Uint8Array(byteLen);

  let outIdx = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < len; i++) {
    const code = b64.charCodeAt(i);
    if (code === 61 || code >= 128) continue;
    const val = B64_LOOKUP[code];
    if (val < 0) continue;
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (outIdx < byteLen) {
        bytes[outIdx++] = (acc >>> bits) & 0xff;
      }
    }
  }
  const sampleCount = outIdx >>> 1;
  return new Int16Array(bytes.buffer, 0, sampleCount);
}

class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.inputRate = 24000;
    this.step = this.inputRate / sampleRate;

    // 15 seconds ring buffer at 24kHz
    this.capacity = this.inputRate * 15;
    this.ring = new Float32Array(this.capacity);
    this.writePos = 0;
    this.readPos = 0;
    this.available = 0;

    // 60ms startup jitter cushion to prevent micro-stutters on first syllable
    this.minStartSamples = Math.floor(this.inputRate * 0.06);
    this.playing = false;
    this.readFrac = 0;
    this.fadeGain = 0;
    this.fadeStep = 1 / Math.max(1, Math.floor(sampleRate * 0.005));

    // Ducking hysteresis (~450ms hold after speech stops)
    this.speakingReported = false;
    this.silenceFrames = 0;
    this.releaseFramesThreshold = Math.floor(sampleRate * 0.45);

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'pcm') {
        if (typeof msg.b64 === 'string') {
          this._enqueuePcm16(base64ToInt16Array(msg.b64));
        } else if (msg.buffer) {
          this._enqueuePcm16(new Int16Array(msg.buffer));
        }
      } else if (msg.type === 'clear') {
        this._clear();
      }
    };
  }

  _enqueuePcm16(int16) {
    const len = int16.length;
    if (len === 0) return;

    const maxAllowed = this.capacity - 1;
    if (this.available + len > maxAllowed) {
      const drop = this.available + len - maxAllowed;
      this.readPos = (this.readPos + drop) % this.capacity;
      this.available = Math.max(0, this.available - drop);
      this.readFrac = 0;
    }

    for (let i = 0; i < len; i++) {
      this.ring[this.writePos] = int16[i] / 32768.0;
      this.writePos = (this.writePos + 1) % this.capacity;
    }
    this.available += len;
  }

  _clear() {
    this.readPos = 0;
    this.writePos = 0;
    this.available = 0;
    this.readFrac = 0;
    this.playing = false;
    this.fadeGain = 0;
    this.silenceFrames = this.releaseFramesThreshold;
    if (this.speakingReported) {
      this.speakingReported = false;
      this.port.postMessage({ type: 'speaking', active: false });
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) {
      return true;
    }
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const frames = outL.length;

    if (!this.playing && this.available >= this.minStartSamples) {
      this.playing = true;
    }

    let producedAudio = false;

    for (let i = 0; i < frames; i++) {
      if (this.playing && this.available > 1) {
        const idx0 = this.readPos;
        const idx1 = (this.readPos + 1) % this.capacity;
        const s0 = this.ring[idx0];
        const s1 = this.ring[idx1];
        const sample = s0 + (s1 - s0) * this.readFrac;

        this.fadeGain = Math.min(1, this.fadeGain + this.fadeStep);
        const val = sample * this.fadeGain;
        outL[i] = val;
        if (outR) outR[i] = val;
        producedAudio = true;

        this.readFrac += this.step;
        while (this.readFrac >= 1 && this.available > 0) {
          this.readFrac -= 1;
          this.readPos = (this.readPos + 1) % this.capacity;
          this.available -= 1;
        }

        if (this.available <= 1) {
          this.playing = false;
        }
      } else {
        if (this.fadeGain > 0) {
          this.fadeGain = Math.max(0, this.fadeGain - this.fadeStep);
        }
        outL[i] = 0;
        if (outR) outR[i] = 0;
      }
    }

    if (producedAudio) {
      this.silenceFrames = 0;
      if (!this.speakingReported) {
        this.speakingReported = true;
        this.port.postMessage({ type: 'speaking', active: true });
      }
    } else if (this.speakingReported) {
      this.silenceFrames += frames;
      if (this.silenceFrames >= this.releaseFramesThreshold) {
        this.speakingReported = false;
        this.port.postMessage({ type: 'speaking', active: false });
      }
    }

    return true;
  }
}

registerProcessor('yt-dub-playback-processor', PlaybackProcessor);
