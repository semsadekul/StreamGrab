/**
 * Offscreen Document Controller.
 * Bridges background service worker messages to Web Workers for HLS/DASH/Direct
 * downloading, AES-128 decryption, OPFS buffering, and MP4/M4A remuxing.
 */

import { MSG } from '../shared/protocol.js';

const workersByJob = new Map();
const activeBlobUrls = new Set();
/** blobUrl -> jobId, so the job's OPFS files can be deleted once the download is saved. */
const blobJobs = new Map();
// Must match the directory name used by SegmentStore in download_worker.js.
const JOB_DIR_PREFIX = 'fvd_job_';

async function removeJobDir(jobId) {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(`${JOB_DIR_PREFIX}${jobId}`, { recursive: true });
  } catch {
    // Missing dir or still locked; the startup sweep catches leftovers
  }
}

// No worker exists yet when this document loads, so every job dir is a leftover
// from a crash, a closed browser, or a cancel that raced worker termination.
async function sweepJobDirs() {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) {
      if (name.startsWith(JOB_DIR_PREFIX)) {
        await root.removeEntry(name, { recursive: true }).catch(() => {});
      }
    }
  } catch {
    // OPFS unavailable
  }
}

sweepJobDirs();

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
  const {
    jobId,
    type,
    url,
    audioUrl,
    mode,
    headers,
    filename,
    preferredQuality,
    sabr,
    connections,
    retries,
    timeoutMs
  } = payload || {};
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
      blobJobs.set(blobUrl, data.jobId);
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
      removeJobDir(jobId);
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
    removeJobDir(jobId);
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
    preferredQuality: preferredQuality || 'highest',
    sabr: sabr || null,
    connections,
    retries,
    timeoutMs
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
  setTimeout(() => {
    cleanupWorker(jobId);
    removeJobDir(jobId);
  }, 150);
}

function revokeBlobUrl(blobUrl) {
  if (!blobUrl) return;
  try {
    URL.revokeObjectURL(blobUrl);
    activeBlobUrls.delete(blobUrl);
  } catch {
    // Ignore
  }
  const jobId = blobJobs.get(blobUrl);
  if (jobId) {
    blobJobs.delete(blobUrl);
    removeJobDir(jobId);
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
