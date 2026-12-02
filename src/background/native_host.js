/**
 * Connection to the StreamGrab local download engine (host/streamgrab_host.py)
 * over Chrome native messaging. The port stays open while the engine is in use,
 * which also keeps the service worker alive during host downloads.
 */

export const HOST_NAME = 'com.streamgrab.host';
const HELLO_TIMEOUT_MS = 3000;

export class NativeHost {
  /**
   * @param {Object} handlers
   * @param {(msg: Object) => void} handlers.onMessage progress/complete/error from the engine
   * @param {() => void} [handlers.onDisconnect]
   */
  constructor({ onMessage, onDisconnect }) {
    this.onMessage = onMessage;
    this.onDisconnect = onDisconnect || (() => {});
    this.port = null;
    this.ready = null;
  }

  /**
   * Connects once and caches the result.
   * @returns {Promise<{ version: string, ffmpeg: boolean, defaultDir: string } | null>}
   *   engine info, or null when the engine is not installed or not responding.
   */
  connect() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve) => {
      let port;
      try {
        port = chrome.runtime.connectNative(HOST_NAME);
      } catch {
        this.ready = null;
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(info);
      };
      const timer = setTimeout(() => {
        port.disconnect();
        this._reset();
        finish(null);
      }, HELLO_TIMEOUT_MS);

      port.onMessage.addListener((msg) => {
        if (msg?.type === 'hello') {
          finish(msg);
          return;
        }
        this.onMessage(msg);
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError; // "host not found" when not installed
        const wasConnected = settled;
        this._reset();
        finish(null);
        if (wasConnected) this.onDisconnect();
      });

      this.port = port;
      port.postMessage({ type: 'hello' });
    });
    return this.ready;
  }

  _reset() {
    this.port = null;
    this.ready = null;
  }

  /** Sends a message if connected; returns false otherwise. */
  async post(msg) {
    const info = await this.connect();
    if (!info || !this.port) return false;
    this.port.postMessage(msg);
    return true;
  }
}
