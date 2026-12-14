/**
 * CaptureProcessor: downmixes YouTube audio to mono, anti-alias resamples from
 * native AudioContext sampleRate (e.g. 48kHz / 44.1kHz) to 16kHz 16-bit LE PCM,
 * and emits 100ms chunks (1600 samples = 3200 bytes) encoded as pure base64
 * strings so Firefox Content Script Xray Vision never blocks cross-compartment
 * ArrayBuffer / TypedArray access.
 */
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function uint8ToBase64(bytes) {
  const len = bytes.length;
  let out = '';
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64_CHARS[(n >>> 18) & 63] +
      B64_CHARS[(n >>> 12) & 63] +
      B64_CHARS[(n >>> 6) & 63] +
      B64_CHARS[n & 63];
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i];
    out += B64_CHARS[(n >>> 2) & 63] + B64_CHARS[(n << 4) & 63] + '==';
  } else if (rem === 2) {
    const n = (bytes[i] << 8) | bytes[i + 1];
    out +=
      B64_CHARS[(n >>> 10) & 63] +
      B64_CHARS[(n >>> 4) & 63] +
      B64_CHARS[(n << 2) & 63] +
      '=';
  }
  return out;
}

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.chunkSamples = 1600; // 100ms at 16kHz = 3200 bytes
    this.active = false;
    this.ratio = sampleRate / this.targetRate;

    this.accumSum = 0;
    this.accumCount = 0;
    this.phase = 0;

    this.outBuffer = new Int16Array(this.chunkSamples);
    this.outBytes = new Uint8Array(this.outBuffer.buffer);
    this.outIndex = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'setActive') {
        this.active = Boolean(msg.active);
        if (!this.active) {
          this.outIndex = 0;
          this.accumSum = 0;
          this.accumCount = 0;
          this.phase = 0;
        }
      }
    };
  }

  process(inputs) {
    if (!this.active) {
      return true;
    }

    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    const frames = ch0.length;

    for (let i = 0; i < frames; i++) {
      const mono = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      this.accumSum += mono;
      this.accumCount += 1;
      this.phase += 1;

      if (this.phase >= this.ratio) {
        const avg = this.accumCount > 0 ? this.accumSum / this.accumCount : 0;
        const clamped = avg < -1 ? -1 : avg > 1 ? 1 : avg;
        this.outBuffer[this.outIndex++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

        this.phase -= this.ratio;
        this.accumSum = 0;
        this.accumCount = 0;

        if (this.outIndex >= this.chunkSamples) {
          const b64 = uint8ToBase64(this.outBytes);
          this.outIndex = 0;
          this.port.postMessage({
            type: 'pcm',
            b64,
            bytes: this.outBytes.byteLength,
          });
        }
      }
    }

    return true;
  }
}

registerProcessor('yt-dub-capture-processor', CaptureProcessor);
