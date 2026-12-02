/**
 * Runs in YouTube's page (MAIN world) from document_start.
 * YouTube's player streams through SABR: POST requests to googlevideo.com/videoplayback whose
 * body carries the player's proof-of-origin token and client info. This copies that body so
 * StreamGrab can request other qualities with the same, already-issued token.
 * It only observes: the player's requests are passed through unchanged.
 */
(() => {
  const SABR_URL = /^https:\/\/[\w.-]+\.googlevideo\.com\/videoplayback\?/;
  const MIN_GAP_MS = 4000; // tokens are long-lived; one copy every few seconds is plenty
  let lastSent = 0;

  function report(url, body) {
    try {
      if (!SABR_URL.test(url) || !body || Date.now() - lastSent < MIN_GAP_MS) return;
      let bytes = null;
      if (body instanceof ArrayBuffer) bytes = new Uint8Array(body.slice(0));
      else if (ArrayBuffer.isView(body)) bytes = new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
      if (!bytes || bytes.length === 0) return;
      lastSent = Date.now();
      window.postMessage({ source: 'streamgrab-sabr', url, body: bytes }, location.origin);
    } catch {
      // Never break the player
    }
  }

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    if ((init?.method || input?.method || 'GET').toUpperCase() === 'POST') report(url, init?.body);
    return origFetch.apply(this, arguments);
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__sgSabr = String(method).toUpperCase() === 'POST' ? String(url) : '';
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__sgSabr) report(this.__sgSabr, body);
    return origSend.apply(this, arguments);
  };
})();
