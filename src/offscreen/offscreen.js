/**
 * Offscreen Document Controller.
 * Bridges background service worker messages to Web Workers for HLS/DASH/Direct
 * downloading, AES-128 decryption, OPFS buffering, and MP4/M4A remuxing.
 */

import { MSG } from '../shared/protocol.js';

const workersByJob = new Map();
const activeBlobUrls = new Set();

function sendToBackground(payload) {
  try {
    chrome.runtime.sendMessage(payload).catch(() => {});
  } catch {
    // Ignore if service worker is inactive or unavailable
  }
}

function cleanupWorker(jobId) {
  const worker = workersByJob.get(jobId);
  if (worker) {
    workersByJob.delete(jobId);
    try {
      worker.terminate();
    } catch {
      // Ignore termination errors
    }
  }
}

function startJob(payload) {
  const { jobId, type, url, audioUrl, mode, headers, filename, preferredQuality } = payload || {};
  if (!jobId || !url) {
    sendToBackground({
      type: MSG.OFFSCREEN_JOB_ERROR,
      payload: {
        jobId,
        error: 'Missing jobId or url'
      }
    });
    return;
  }

  // Terminate any stale worker for the same jobId
  cleanupWorker(jobId);

  const worker = new Worker(new URL('../worker/download_worker.js', import.meta.url), {
    type: 'module'
  });
  workersByJob.set(jobId, worker);

  worker.onmessage = (event) => {
    const data = event.data || {};
    if (data.type === 'PROGRESS') {
      sendToBackground({
        type: MSG.OFFSCREEN_JOB_PROGRESS,
        payload: {
          jobId: data.jobId,
          progress: data.progress,
          bytesReceived: data.bytesReceived,
          totalBytes: data.totalBytes,
          speedBps: data.speedBps,
          stage: data.stage
        }
      });
    } else if (data.type === 'COMPLETE') {
      const blobUrl = URL.createObjectURL(data.blob);
      activeBlobUrls.add(blobUrl);
      sendToBackground({
        type: MSG.OFFSCREEN_JOB_COMPLETE,
        payload: {
          jobId: data.jobId,
          blobUrl,
          size: data.size,
          ext: data.ext,
          mimeType: data.mimeType
        }
      });
      cleanupWorker(jobId);
    } else if (data.type === 'ERROR') {
      sendToBackground({
        type: MSG.OFFSCREEN_JOB_ERROR,
        payload: {
          jobId: data.jobId,
          error: data.error || 'Worker error'
        }
      });
      cleanupWorker(jobId);
    }
  };

  worker.onerror = (err) => {
    sendToBackground({
      type: MSG.OFFSCREEN_JOB_ERROR,
      payload: {
        jobId,
        error: err?.message || 'Unexpected worker failure'
      }
    });
    cleanupWorker(jobId);
  };

  worker.postMessage({
    action: 'START_JOB',
    jobId,
    type: type || 'direct',
    url,
    audioUrl,
    mode: mode || 'video',
    headers: headers || {},
    filename: filename || '',
    preferredQuality: preferredQuality || 'highest'
  });
}

function cancelJob(jobId) {
  const worker = workersByJob.get(jobId);
  if (!worker) return;
  try {
    worker.postMessage({ action: 'CANCEL_JOB', jobId });
  } catch {
    // Ignore
  }
  setTimeout(() => cleanupWorker(jobId), 150);
}

function revokeBlobUrl(blobUrl) {
  if (!blobUrl) return;
  try {
    URL.revokeObjectURL(blobUrl);
    activeBlobUrls.delete(blobUrl);
  } catch {
    // Ignore
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') {
    return false;
  }

  const action = msg.type || msg.action;
  const data = msg.payload || msg;
  if (action === MSG.OFFSCREEN_START_JOB) {
    startJob(data);
    sendResponse({ ok: true });
    return false;
  }

  if (action === MSG.OFFSCREEN_CANCEL_JOB) {
    cancelJob(data.jobId);
    sendResponse({ ok: true });
    return false;
  }

  if (action === MSG.OFFSCREEN_REVOKE_URL) {
    revokeBlobUrl(data.blobUrl);
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
