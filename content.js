/*
 * Runs only on https://mail.google.com/*.
 * Read-only: observes the page, and performs GET requests for attachment bytes
 * using the user's existing Gmail session. It never sends, edits or deletes mail.
 */
(function () {
  'use strict';

  const MAX_BYTES = 25 * 1024 * 1024;
  const seen = new Set();
  const inFlight = new Set();
  let scanTimer = null;
  let settings = null;

  /* --------------------------- page context ---------------------------- */

  function getEmailContext() {
    let threadId = '';
    try {
      const url = new URL(location.href);
      threadId = url.searchParams.get('th') || '';
      if (!threadId) {
        const parts = (url.hash || '').replace(/^#/, '').split('/').filter(Boolean);
        if (parts.length >= 2) threadId = decodeURIComponent(parts[parts.length - 1]);
      }
    } catch (_) {
      /* ignore */
    }

    let subject = document.title
      .replace(/\s*[-–]\s*Gmail\s*$/i, '')
      .replace(/^\(\d+\)\s*/, '')
      .trim();
    if (!subject || /^gmail$/i.test(subject)) {
      const heading = document.querySelector('[role="main"] h2, h2[data-thread-id]');
      if (heading && heading.innerText) subject = heading.innerText.trim();
    }
    return { threadId, subject: subject || '(Gmail message)' };
  }

  function isAttachmentLink(anchor) {
    if (!(anchor instanceof HTMLAnchorElement) || !anchor.href) return false;
    let url;
    try {
      url = new URL(anchor.href);
    } catch (_) {
      return false;
    }
    if (url.hostname !== 'mail.google.com') return false;
    const isAttachment =
      url.searchParams.get('view') === 'att' || url.searchParams.has('attid');
    if (!isAttachment) return false;
    // Ignore attachments inside the compose/draft window.
    if (anchor.closest('[role="dialog"]')) return false;
    if (anchor.closest('[aria-label*="compose" i]')) return false;
    return true;
  }

  function attachmentKey(url) {
    const thread = url.searchParams.get('th') || '';
    const attid = url.searchParams.get('attid') || '';
    if (thread && attid) return 'ta:' + thread + ':' + attid;
    return 'p:' + [
      thread,
      url.searchParams.get('permmsgid') || '',
      url.searchParams.get('realattid') || '',
      attid
    ].join('|');
  }

  function attachmentCandidates(rawUrl) {
    const candidates = [];
    const add = (value) => {
      if (value && !candidates.includes(value)) candidates.push(value);
    };

    // Try Gmail's own URL first. It often uses disp=safe, and forcing
    // disp=inline can make Gmail return HTTP 404.
    add(rawUrl);

    for (const disposition of ['attd', 'inline', 'safe']) {
      try {
        const url = new URL(rawUrl);
        url.searchParams.set('view', 'att');
        url.searchParams.set('disp', disposition);
        add(url.toString());
      } catch (_) {
        /* Keep whichever candidates we already have. */
      }
    }
    return candidates;
  }

  function guessFilename(anchor, url) {
    const candidates = [
      anchor.getAttribute('download'),
      anchor.getAttribute('data-tooltip'),
      anchor.getAttribute('aria-label'),
      anchor.getAttribute('title'),
      anchor.innerText,
      anchor.textContent
    ];
    for (const candidate of candidates) {
      const text = (candidate || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const match = text.match(/[^\s/\\]+\.[A-Za-z0-9]{2,5}\b/);
      if (match) return match[0];
    }
    const last = (url.searchParams.get('realattid') || '').split('_').pop();
    return last || '';
  }

  function filenameFromDisposition(disposition) {
    if (!disposition) return '';
    let match = disposition.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (match) {
      try {
        return decodeURIComponent(match[1].trim().replace(/^"|"$/g, ''));
      } catch (_) {
        return match[1].trim();
      }
    }
    match = disposition.match(/filename\s*=\s*"?([^";]+)"?/i);
    return match ? match[1].trim() : '';
  }

  function looksLikeHtml(buffer) {
    const length = Math.min(1024, buffer.byteLength);
    if (!length) return false;
    const head = new TextDecoder('utf-8')
      .decode(new Uint8Array(buffer, 0, length))
      .trim()
      .toLowerCase();
    return (
      head.startsWith('<!doctype html') ||
      head.startsWith('<html') ||
      head.startsWith('<meta') ||
      (head.startsWith('<?xml') && head.includes('<html'))
    );
  }

  async function fetchAttachment(rawUrl) {
    const failures = [];
    let networkError = null;

    for (const candidate of attachmentCandidates(rawUrl)) {
      let response;
      try {
        response = await fetch(candidate, {
          method: 'GET',
          credentials: 'include',
          redirect: 'follow'
        });
      } catch (error) {
        networkError = error;
        failures.push('network error');
        continue;
      }

      if (!response.ok) {
        failures.push('HTTP ' + response.status);
        continue;
      }

      const dispositionHeader = response.headers.get('content-disposition') || '';
      const contentType = response.headers.get('content-type') || '';
      const buffer = await response.arrayBuffer();

      // A spreadsheet/PDF/Word response should never start with HTML. If it
      // does, Gmail served an interstitial page; try the next URL variant.
      const htmlResponse =
        looksLikeHtml(buffer) && !/^text\/(plain|csv)|json|xml/i.test(contentType.trim());
      if (htmlResponse) {
        failures.push('web page');
        continue;
      }

      return { disposition: dispositionHeader, contentType, buffer };
    }

    const httpFailure = failures.find((failure) => failure.startsWith('HTTP '));
    if (httpFailure) {
      throw new Error(
        'Gmail returned ' + httpFailure + ' for the attachment download. Open or download it once in Gmail, then click Re-scan.'
      );
    }
    if (networkError && failures.every((failure) => failure === 'network error')) {
      throw networkError;
    }
    throw new Error('Gmail did not return the attachment bytes.');
  }

  /* ----------------------------- messaging ----------------------------- */

  function sendOnce(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) {
            resolve({
              ok: false,
              error: error.message,
              retry: /Receiving end does not exist/i.test(error.message)
            });
            return;
          }
          resolve(response || { ok: false, error: 'No response from extension' });
        });
      } catch (error) {
        const text = error && error.message ? error.message : String(error);
        resolve({
          ok: false,
          error: text,
          retry: /Receiving end does not exist/i.test(text)
        });
      }
    });
  }

  async function sendToBackground(message) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await sendOnce(message);
      if (!result.retry) return result;
      // The service worker may still be waking up; give it a moment.
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
    return { ok: false, error: 'Could not reach the extension background.' };
  }

  async function sendToBackgroundWithTimeout(message, milliseconds) {
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: 'Attachment download timed out.', timedOut: true }),
        milliseconds
      );
    });
    try {
      return await Promise.race([sendToBackground(message), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get({ settings: null });
      settings = stored.settings || null;
    } catch (_) {
      settings = null;
    }
    return settings;
  }

  function configured(saved) {
    if (!saved || saved.autoScan === false) return false;
    return Boolean(
      (saved.id && saved.id.trim()) ||
      (saved.name && saved.name.trim()) ||
      (saved.extraTerms && saved.extraTerms.length)
    );
  }

  /* ------------------------------ scanning ------------------------------ */

  async function scanBytes({ bufferB64, filename, mime, size, email }) {
    const result = await sendToBackground({
      type: 'ATTACHMENT_SCAN',
      email,
      filename,
      mime,
      size,
      bufferB64
    });
    if (result.ok) return 'ok';
    if (result.reason === 'unconfigured' || result.reason === 'auto-scan-disabled') return 'stop';
    console.warn('[ID Finder] scan failed:', result.error);
    return 'error';
  }

  async function scanPage() {
    if (!configured(settings)) return;

    const context = getEmailContext();
    const anchors = Array.from(
      document.querySelectorAll('a[href*="view=att"], a[href*="attid="]')
    ).filter(isAttachmentLink);

    for (const anchor of anchors) {
      let url;
      try {
        url = new URL(anchor.href);
      } catch (_) {
        continue;
      }
      const key = attachmentKey(url);
      if (seen.has(key) || inFlight.has(key)) continue;
      inFlight.add(key);

      const guessedName = guessFilename(anchor, url);
      // Office downloads are usually redirected to another Google host, where
      // a page-context fetch is blocked by CORS. Try the background first.
      const preferBackground = /\.(xlsx?|xlsm|docx?|docm|pptx?|pptm)$/i.test(guessedName);
      let backgroundAttempted = false;
      let backgroundError = '';

      if (preferBackground) {
        backgroundAttempted = true;
        const fetched = await sendToBackgroundWithTimeout(
          {
            type: 'FETCH_ATTACHMENT',
            url: url.toString(),
            filename: guessedName || 'attachment'
          },
          5000
        );
        if (fetched.ok) {
          const outcome = await scanBytes({
            bufferB64: fetched.bufferB64,
            filename: fetched.filename,
            mime: fetched.mime,
            size: fetched.size,
            email: context
          });
          if (outcome === 'stop') return;
          seen.add(key);
          inFlight.delete(key);
          continue;
        }
        backgroundError = fetched.error || '';
      }

      try {
        const { disposition, contentType, buffer } = await fetchAttachment(url.toString());

        if (buffer.byteLength > MAX_BYTES) {
          throw new Error('Attachment is larger than 25 MB.');
        }

        const filename =
          filenameFromDisposition(disposition) || guessedName || 'attachment';
        const mime = contentType.split(';')[0].trim() || 'application/octet-stream';

        const outcome = await scanBytes({
          bufferB64: MailDocCodec.bufToBase64(buffer),
          filename,
          mime,
          size: buffer.byteLength,
          email: context
        });
        if (outcome === 'stop') return;
        seen.add(key);
      } catch (error) {
        const message =
          backgroundAttempted && backgroundError
            ? backgroundError
            : error && error.message
              ? error.message
              : String(error);

        // A content-script fetch is subject to CORS. Gmail often redirects
        // attachment downloads to mail-attachment.googleusercontent.com, so
        // retry once from the service worker, which has host permission.
        const networkFailure =
          error instanceof TypeError || /failed to fetch|network|load failed/i.test(message);

        if (networkFailure && !backgroundAttempted) {
          const fallback = await sendToBackgroundWithTimeout(
            {
              type: 'ATTACHMENT_FETCH_SCAN',
              url: url.toString(),
              email: context,
              filename: guessedName || 'attachment'
            },
            8000
          );
          if (fallback.ok) {
            if (fallback.record && fallback.record.status === 'error') {
              console.warn('[ID Finder] background retry failed:', fallback.record.error);
            }
            seen.add(key);
            continue;
          }
          if (fallback.reason) {
            seen.add(key);
            continue;
          }
        }

        const friendly = /failed to fetch|networkerror|load failed/i.test(message)
          ? 'Could not download this attachment from Gmail. Reload the Gmail tab, make sure you are signed in, then click Re-scan.'
          : message;
        console.warn('[ID Finder] could not read attachment:', friendly);
        await sendToBackground({
          type: 'ATTACHMENT_ERROR',
          email: context,
          filename: guessedName || 'attachment',
          mime: '',
          size: 0,
          error: friendly
        });
        seen.add(key);
      } finally {
        inFlight.delete(key);
      }
    }
  }

  function scheduleScan(delay) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scanPage, typeof delay === 'number' ? delay : 900);
  }

  /* ------------------------------ lifecycle ----------------------------- */

  const observer = new MutationObserver(() => scheduleScan(900));
  observer.observe(document.documentElement || document.body, {
    childList: true,
    subtree: true
  });

  window.addEventListener('hashchange', () => scheduleScan(700));
  window.addEventListener('popstate', () => scheduleScan(700));
  window.addEventListener('focus', () => scheduleScan(1200));

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      settings = changes.settings.newValue || null;
      if (configured(settings)) scheduleScan(400);
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message && message.type === 'RESCAN') {
      seen.clear();
      scheduleScan(50);
      sendResponse({ ok: true });
    }
    if (message && message.type === 'CONTENT_PING') {
      let version = '';
      try {
        version = chrome.runtime.getManifest().version;
      } catch (_) {
        /* Extension was reloaded; this tab needs a refresh. */
      }
      sendResponse({ ok: true, version });
    }
    return false;
  });

  (async () => {
    await loadSettings();
    scheduleScan(1200);
  })();
})();
