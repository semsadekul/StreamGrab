/**
 * Isolated-world relay: forwards SABR request copies from yt_sabr_capture.js (page world)
 * to the background. The page can post anything, so only well-formed, bounded data passes.
 */
const MAX_BODY_BYTES = 256 * 1024;
let logged = false;

window.addEventListener('message', (event) => {
  const data = event.data;
  if (event.source !== window || data?.source !== 'streamgrab-sabr') return;
  if (typeof data.url !== 'string' || !(data.body instanceof Uint8Array)) return;
  if (data.body.length === 0 || data.body.length > MAX_BODY_BYTES) return;

  let binary = '';
  for (let i = 0; i < data.body.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, data.body.subarray(i, i + 0x8000));
  }
  chrome.runtime
    .sendMessage({ type: 'SABR_CAPTURE', payload: { url: data.url, body: btoa(binary) } })
    .then((res) => {
      if (logged) return;
      logged = true;
      console.debug('[StreamGrab] SABR stream picked up:', res?.ok ? 'usable' : 'no token in request');
    })
    .catch(() => {});
});
