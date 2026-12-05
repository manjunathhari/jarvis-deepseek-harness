// Microphone capture for the voice layer. Runs in an AudioContext at 16 kHz and posts
// 16-bit mono PCM in 64 ms frames (1024 samples, 2 KiB) to voice.js.
class MicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(1024);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      const s = Math.max(-1, Math.min(1, channel[i]));
      this.frame[this.filled++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.filled === this.frame.length) {
        const out = this.frame;
        this.port.postMessage(out.buffer, [out.buffer]);
        this.frame = new Int16Array(1024);
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic-capture', MicCapture);
