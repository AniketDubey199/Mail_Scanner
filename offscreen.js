/* Offscreen host: local parsers plus the Gmail API batch runner. */

let batchRunning = false;
let batchCancel = false;

function sendOnce(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          resolve({
            ok: false,
            error: error.message,
            retry: /Receiving end does not exist|message port closed/i.test(error.message)
          });
          return;
        }
        resolve(response || { ok: false, error: 'No response from the extension background' });
      });
    } catch (error) {
      const text = error && error.message ? error.message : String(error);
      resolve({
        ok: false,
        error: text,
        retry: /Receiving end does not exist|message port closed/i.test(text)
      });
    }
  });
}

async function sendToBackground(message) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await sendOnce(message);
    if (!result.retry) return result;
    await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
  }
  return { ok: false, error: 'Could not reach the extension background.' };
}

async function getBatchToken(force) {
  const result = await sendToBackground({ type: 'GMAIL_TOKEN', force: Boolean(force) });
  if (!result.ok) {
    const error = new Error(result.error || 'Gmail is not connected.');
    if (result.reason === 'needs-reconnect' || result.reason === 'not-connected') {
      error.needsReconnect = true;
    }
    throw error;
  }
  return result.token;
}

async function startBatch(run) {
  if (batchRunning) {
    await sendToBackground({
      type: 'BATCH_UPDATE',
      batch: {
        runId: run.runId,
        status: 'error',
        error: 'A batch scan is already running in this browser.',
        updatedAt: Date.now()
      }
    });
    return;
  }

  batchRunning = true;
  batchCancel = false;

  try {
    await window.MailBatch.runBatch({
      runId: run.runId,
      query: run.query,
      limit: run.limit,
      settings: run.settings,
      getToken: getBatchToken,
      isCancelled: () => batchCancel,
      onUpdate: async (state) => {
        await sendToBackground({ type: 'BATCH_UPDATE', batch: state });
      }
    });
  } catch (error) {
    await sendToBackground({
      type: 'BATCH_UPDATE',
      batch: {
        runId: run.runId,
        status: 'error',
        error: error && error.message ? error.message : String(error),
        updatedAt: Date.now()
      }
    });
  } finally {
    batchRunning = false;
    batchCancel = false;
    await sendToBackground({ type: 'BATCH_DONE', runId: run.runId });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  if (message.type === 'PING') {
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'BATCH_RUN') {
    if (batchRunning) {
      sendResponse({ ok: false, error: 'A batch scan is already running.' });
      return false;
    }
    startBatch(message);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'BATCH_CANCEL') {
    batchCancel = true;
    sendResponse({ ok: true, running: batchRunning });
    return false;
  }

  if (message.type !== 'SCAN_BUFFER') return false;

  (async () => {
    try {
      const buffer = window.MailDocCodec.base64ToBuf(message.bufferB64);
      const result = await window.MailDocParser.scan(
        buffer,
        message.filename,
        message.mime,
        message.settings
      );
      sendResponse({ ok: true, result });
    } catch (error) {
      sendResponse({
        ok: false,
        error: error && error.message ? error.message : String(error),
        detectedType: (error && error.detectedType) || 'unknown'
      });
    }
  })();

  return true;
});
