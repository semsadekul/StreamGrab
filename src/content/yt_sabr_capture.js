/**
 * Runs in YouTube's page (MAIN world) from document_start.
 * YouTube's player streams through SABR: POST requests to googlevideo.com/videoplayback whose
 * body carries the player's proof-of-origin token and client info. This copies that body so
 * StreamGrab can request other qualities with the same, already-issued token.
 * It only observes: the player's requests are passed through unchanged.
 */
(() => {
  const SABR_URL = /^https:\/\/[\w.-]+\.googlevideo\.com\/videoplayback\?/;
  const MIN_GAP_MS = 4000; // tokens are long-lived; one copy every few seconds per stream is plenty
  const lastSentById = new Map();

  let loggedType = false;

  function abrIdOf(url) {
    try {
      return new URL(url).searchParams.get('id') || '';
    } catch {
      return '';
    }
  }

  function send(url, bytes) {
    if (!bytes?.length) return;
    const id = abrIdOf(url);
    lastSentById.set(id, Date.now());
    while (lastSentById.size > 10) lastSentById.delete(lastSentById.keys().next().value);
    window.postMessage({ source: 'streamgrab-sabr', url, body: bytes }, location.origin);
  }

  /** body: ArrayBuffer, typed array, Blob, or a Request to read it from. */
  function report(url, body) {
    try {
      if (!SABR_URL.test(url) || !body) return;
      const id = abrIdOf(url);
      if (Date.now() - (lastSentById.get(id) || 0) < MIN_GAP_MS) return;
      if (body instanceof ArrayBuffer) return send(url, new Uint8Array(body.slice(0)));
      if (ArrayBuffer.isView(body)) {
        return send(url, new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)));
      }
      // Request/Blob: read a copy, so the player's own body stays unread.
      if (body instanceof Request) return void body.clone().arrayBuffer().then((b) => send(url, new Uint8Array(b)), () => {});
      if (body instanceof Blob) return void body.arrayBuffer().then((b) => send(url, new Uint8Array(b)), () => {});
      if (!loggedType) {
        loggedType = true;
        console.debug('[StreamGrab] unsupported SABR body type', Object.prototype.toString.call(body));
      }
    } catch {
      // Never break the player
    }
  }

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const isRequest = input instanceof Request;
    const url = isRequest ? input.url : String(input);
    if ((init?.method || (isRequest && input.method) || 'GET').toUpperCase() === 'POST') {
      report(url, init?.body ?? (isRequest ? input : null));
    }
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
