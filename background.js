/* Service worker: routes attachment bytes to the local parser and stores results. */

importScripts('base64.js');

const OFFSCREEN_PATH = 'offscreen.html';
const MAX_RESULTS = 100;
const MAX_BYTES = 25 * 1024 * 1024; // Gmail's own attachment limit
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const GMAIL_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

const DEFAULT_SETTINGS = {
  id: '',
  name: '',
  extraTerms: [],
  alternateNameOrder: true,
  autoScan: true
};

const DEFAULT_GMAIL_CONFIG = {
  clientId: '',
  clientSecret: ''
};

let creatingOffscreen = null;
let connectingGmail = null;
let refreshingGmailToken = null;

/* ----------------------------- helpers -------------------------------- */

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

function attachmentCandidates(rawUrl) {
  const candidates = [];
  const add = (value) => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };

  // Gmail's own link is the most likely to work. It usually uses disp=safe;
  // replacing that with disp=inline can return HTTP 404 on some accounts.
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

async function fetchAttachmentBytes(rawUrl) {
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

    // Ignore an HTML interstitial and try the next URL variant.
    const htmlPage =
      looksLikeHtml(buffer) && !/^text\/(plain|csv)|json|xml/i.test(contentType.trim());
    if (htmlPage) {
      failures.push('web page');
      continue;
    }

    return { buffer, dispositionHeader, contentType };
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

async function getSettings() {
  const stored = await chrome.storage.local.get({ settings: DEFAULT_SETTINGS });
  return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

function hasTerms(settings) {
  return Boolean(
    (settings.id && settings.id.trim()) ||
    (settings.name && settings.name.trim()) ||
    (settings.extraTerms && settings.extraTerms.length)
  );
}

function typeFromName(filename, mime) {
  const name = (filename || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  const type = (mime || '').toLowerCase();
  if (ext === 'pdf' || type.includes('pdf')) return 'pdf';
  if (['docx', 'docm'].includes(ext) || type.includes('wordprocessingml')) return 'docx';
  if (['xlsx', 'xlsm'].includes(ext) || type.includes('spreadsheetml')) return 'xlsx';
  if (['csv', 'txt', 'log', 'json', 'xml', 'md'].includes(ext) || type.startsWith('text/')) return 'text';
  if (['doc', 'xls', 'ppt'].includes(ext) || type.includes('ms-excel') || type.includes('msword')) {
    return 'legacy-office';
  }
  return 'unknown';
}

function termsSignature(settings) {
  return JSON.stringify([
    settings.id || '',
    settings.name || '',
    settings.extraTerms || [],
    settings.alternateNameOrder !== false
  ]);
}

/* ------------------------- Gmail API (read-only) ------------------------ */

async function getGmailConfig() {
  const stored = await chrome.storage.local.get({ gmailAuthConfig: DEFAULT_GMAIL_CONFIG });
  return { ...DEFAULT_GMAIL_CONFIG, ...(stored.gmailAuthConfig || {}) };
}

async function getGmailAuth() {
  const stored = await chrome.storage.local.get({ gmailAuth: null });
  return stored.gmailAuth || null;
}

async function gmailStatus() {
  const config = await getGmailConfig();
  const auth = await getGmailAuth();
  return {
    configured: Boolean(config.clientId && config.clientSecret),
    connected: Boolean(auth && (auth.refreshToken || auth.accessToken)),
    emailAddress: (auth && auth.emailAddress) || '',
    expiresAt: (auth && auth.expiresAt) || 0,
    scope: (auth && auth.scope) || ''
  };
}

function base64UrlEncode(bytes) {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function createPkce() {
  const verifier = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64UrlEncode(digest) };
}

function authFailure(message, needsReconnect) {
  const error = new Error(message);
  if (needsReconnect) error.needsReconnect = true;
  return error;
}

async function exchangeToken(body) {
  let response;
  try {
    response = await fetch(GMAIL_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
  } catch (_) {
    throw authFailure(
      'Could not reach Google to finish the Gmail connection. Check your connection and try again.'
    );
  }

  let data = {};
  try {
    data = await response.json();
  } catch (_) {
    /* Fall back to the status code below. */
  }

  if (!response.ok) {
    if (data.error === 'invalid_grant') {
      await chrome.storage.local.remove('gmailAuth');
      throw authFailure(
        'Gmail access expired or was revoked. Click Connect Gmail again in Settings.',
        true
      );
    }
    if (data.error === 'invalid_client') {
      throw authFailure('Google rejected the OAuth Client ID or Client secret.');
    }
    if (data.error === 'redirect_uri_mismatch') {
      throw authFailure(
        'The redirect URI does not match Google Cloud. Copy the redirect URI from Settings into your OAuth client.'
      );
    }
    throw authFailure(
      data.error_description ||
        data.error ||
        'Google could not finish the Gmail connection (HTTP ' + response.status + ').'
    );
  }

  if (!data.access_token) throw authFailure('Google did not return an access token.');
  return data;
}

async function refreshGmailAccessToken() {
  if (refreshingGmailToken) return refreshingGmailToken;

  refreshingGmailToken = (async () => {
    const config = await getGmailConfig();
    const auth = await getGmailAuth();
    if (!auth || !auth.refreshToken) {
      throw authFailure('Gmail is not connected. Open Settings and click Connect Gmail.', true);
    }
    if (!config.clientId || !config.clientSecret) {
      throw authFailure('Add your Gmail OAuth Client ID and secret in Settings.', true);
    }

    const data = await exchangeToken(
      new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: auth.refreshToken,
        grant_type: 'refresh_token'
      })
    );

    const updated = {
      ...auth,
      accessToken: data.access_token,
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      scope: data.scope || auth.scope || GMAIL_SCOPE,
      tokenType: data.token_type || auth.tokenType || 'Bearer'
    };
    if (data.refresh_token) updated.refreshToken = data.refresh_token;
    await chrome.storage.local.set({ gmailAuth: updated });
    return updated.accessToken;
  })().finally(() => {
    refreshingGmailToken = null;
  });

  return refreshingGmailToken;
}

async function getGmailAccessToken(force) {
  const auth = await getGmailAuth();
  if (!auth || (!auth.refreshToken && !auth.accessToken)) {
    throw authFailure('Gmail is not connected. Open Settings and click Connect Gmail.', true);
  }
  if (!force && auth.accessToken && auth.expiresAt && auth.expiresAt > Date.now() + 60 * 1000) {
    return auth.accessToken;
  }
  return refreshGmailAccessToken();
}

async function connectGmail() {
  const config = await getGmailConfig();
  if (!config.clientId || !config.clientSecret) {
    throw authFailure('Add your OAuth Client ID and Client secret in Settings first.');
  }

  const redirectUri = chrome.identity.getRedirectURL();
  const pkce = await createPkce();
  const state = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random();

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', config.clientId);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', GMAIL_SCOPE);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', pkce.challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  let responseUrl;
  try {
    responseUrl = await chrome.identity.launchWebAuthFlow({
      url: authUrl.toString(),
      interactive: true
    });
  } catch (error) {
    throw authFailure(
      'Google sign-in could not be opened. ' +
        (error && error.message ? error.message : 'Try again.')
    );
  }

  if (!responseUrl) throw authFailure('Google sign-in was cancelled.');

  let result;
  try {
    result = new URL(responseUrl);
  } catch (_) {
    throw authFailure('Google returned an unexpected sign-in response.');
  }

  if (result.searchParams.get('error')) {
    throw authFailure('Google sign-in was cancelled or access was denied.');
  }
  if (result.searchParams.get('state') !== state) {
    throw authFailure('The Google sign-in response did not match this request. Try again.');
  }
  const code = result.searchParams.get('code');
  if (!code) throw authFailure('Google did not return an authorization code.');

  const data = await exchangeToken(
    new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: pkce.verifier
    })
  );

  const auth = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    scope: data.scope || GMAIL_SCOPE,
    tokenType: data.token_type || 'Bearer',
    connectedAt: Date.now(),
    emailAddress: ''
  };

  try {
    const profileResponse = await fetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      { headers: { Authorization: 'Bearer ' + auth.accessToken } }
    );
    if (profileResponse.ok) {
      const profile = await profileResponse.json();
      auth.emailAddress = profile.emailAddress || '';
    }
  } catch (_) {
    /* The account name is cosmetic; the token is what matters. */
  }

  await chrome.storage.local.set({ gmailAuth: auth });
  return gmailStatus();
}

async function connectGmailOnce() {
  if (!connectingGmail) {
    connectingGmail = connectGmail().finally(() => {
      connectingGmail = null;
    });
  }
  return connectingGmail;
}

async function markBatchInterrupted() {
  const { batch } = await chrome.storage.local.get({ batch: null });
  if (batch && (batch.status === 'running' || batch.status === 'cancelling')) {
    await chrome.storage.local.set({
      batch: {
        ...batch,
        status: 'interrupted',
        error: batch.error || 'The batch scan was interrupted. Start it again.',
        finishedAt: Date.now(),
        updatedAt: Date.now(),
        current: null
      }
    });
    await updateBadge();
  }
}

async function updateBadge() {
  const { results, batch } = await chrome.storage.local.get({ results: [], batch: null });
  let matches = results.filter((r) => r.status === 'match').length;

  // Avoid counting the same attachment twice when an email that was already
  // scanned in batch mode is later opened and scanned live in Gmail.
  const liveMatches = new Set(
    results
      .filter((r) => r.status === 'match')
      .map(
        (r) =>
          String(r.subject || '')
            .trim()
            .toLowerCase() +
          '\u0000' +
          String(r.filename || '')
            .trim()
            .toLowerCase()
      )
  );

  for (const item of (batch && batch.items) || []) {
    for (const attachment of item.attachments || []) {
      if (attachment.status !== 'match') continue;
      const key =
        String(item.subject || '')
          .trim()
          .toLowerCase() +
        '\u0000' +
        String(attachment.filename || '')
          .trim()
          .toLowerCase();
      if (liveMatches.has(key)) continue;
      matches++;
    }
  }
  await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  await chrome.action.setBadgeText({ text: matches ? String(Math.min(matches, 99)) : '' });
}

/* --------------------------- offscreen parser -------------------------- */

async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
    });
    return contexts.length > 0;
  }
  if (typeof clients !== 'undefined' && clients.matchAll) {
    const matched = await clients.matchAll();
    return matched.some((client) => client.url.includes(chrome.runtime.getURL(OFFSCREEN_PATH)));
  }
  return false;
}

function pingOffscreen() {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, 250);
    try {
      chrome.runtime.sendMessage({ target: 'offscreen', type: 'PING' }, (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          resolve(false);
          return;
        }
        resolve(Boolean(response && response.ok));
      });
    } catch (_) {
      settled = true;
      clearTimeout(timer);
      resolve(false);
    }
  });
}

async function ensureOffscreen() {
  if (!(await hasOffscreen())) {
    if (creatingOffscreen) {
      await creatingOffscreen;
    } else {
      creatingOffscreen = chrome.offscreen
        .createDocument({
          url: OFFSCREEN_PATH,
          reasons: ['WORKERS', 'DOM_PARSER', 'BLOBS'],
          justification: 'Extract text from PDF, Word and Excel attachment bytes locally.'
        })
        .catch((error) => {
          const message = String(error && error.message ? error.message : error);
          if (!message.includes('single offscreen')) throw error;
        })
        .finally(() => {
          creatingOffscreen = null;
        });
      await creatingOffscreen;
    }
  }

  // createDocument can resolve just before the listener is ready, so handshake.
  for (let attempt = 0; attempt < 40; attempt++) {
    if (await pingOffscreen()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Parser document did not become ready.');
}

function parseOnce(bufferB64, filename, mime, settings) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(
        {
          target: 'offscreen',
          type: 'SCAN_BUFFER',
          bufferB64,
          filename,
          mime,
          settings
        },
        (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (!response) {
            reject(new Error('Parser did not respond'));
            return;
          }
          if (!response.ok) {
            const failure = new Error(response.error || 'Parsing failed');
            failure.detectedType = response.detectedType || 'unknown';
            reject(failure);
            return;
          }
          resolve(response.result);
        }
      );
    } catch (error) {
      reject(error);
    }
  });
}

async function parseInOffscreen(bufferB64, filename, mime, settings) {
  await ensureOffscreen();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await parseOnce(bufferB64, filename, mime, settings);
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      if (attempt < 2 && /Receiving end does not exist|message port closed/i.test(message)) {
        await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
}

/* ----------------------------- results -------------------------------- */

async function addResult(record) {
  const { results } = await chrome.storage.local.get({ results: [] });
  const duplicate = results.findIndex(
    (r) =>
      r.source === record.source &&
      r.threadId === record.threadId &&
      r.filename === record.filename &&
      r.size === record.size
  );
  if (duplicate >= 0) results.splice(duplicate, 1);
  results.unshift(record);
  await chrome.storage.local.set({ results: results.slice(0, MAX_RESULTS) });
  await updateBadge();
}

async function scanAndRecord({ source, email, filename, mime, size, bufferB64, settings }) {
  let parsed = null;
  let error = null;
  let errorType = 'unknown';

  if (!bufferB64) {
    error = 'No file data received.';
  } else if (size > MAX_BYTES) {
    error = 'File is larger than 25 MB; skipped.';
  } else {
    try {
      parsed = await parseInOffscreen(bufferB64, filename, mime, settings);
    } catch (err) {
      error = err && err.message ? err.message : String(err);
      errorType = (err && err.detectedType) || typeFromName(filename, mime);
    }
  }

  const warning =
    parsed && !error && parsed.textLength === 0
      ? 'No extractable text found. This may be a scanned/image-only document.'
      : null;

  const record = {
    id: (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random(),
    createdAt: Date.now(),
    source,
    subject: (email && email.subject) || '',
    threadId: (email && email.threadId) || '',
    filename: filename || '(unnamed)',
    mime: mime || '',
    size: size || 0,
    type: parsed ? parsed.type : errorType,
    status: error ? 'error' : parsed.hits.length ? 'match' : 'clear',
    hits: parsed ? parsed.hits : [],
    error,
    warning,
    sections: parsed ? parsed.sections : 0,
    textLength: parsed ? parsed.textLength : 0,
    terms: {
      id: settings.id || '',
      name: settings.name || '',
      extraTerms: settings.extraTerms || []
    }
  };

  await addResult(record);
  return record;
}

function friendlyError(message) {
  if (/failed to fetch|networkerror|load failed/i.test(String(message || ''))) {
    return 'Could not download this attachment from Gmail. Reload the Gmail tab, make sure you are signed in, then click Re-scan.';
  }
  return message;
}

async function recordError({ email, filename, mime, size, error, settings }) {
  const record = {
    id: (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random(),
    createdAt: Date.now(),
    source: 'gmail',
    subject: (email && email.subject) || '',
    threadId: (email && email.threadId) || '',
    filename: filename || 'attachment',
    mime: mime || '',
    size: size || 0,
    type: typeFromName(filename, mime),
    status: 'error',
    hits: [],
    error: friendlyError(error) || 'Could not read this attachment.',
    warning: null,
    sections: 0,
    textLength: 0,
    terms: {
      id: settings.id || '',
      name: settings.name || '',
      extraTerms: settings.extraTerms || []
    }
  };
  await addResult(record);
  return record;
}

/* ---------------------------- messaging ------------------------------- */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'ATTACHMENT_SCAN') {
    (async () => {
      const settings = await getSettings();
      if (!settings.autoScan) {
        sendResponse({ ok: false, reason: 'auto-scan-disabled' });
        return;
      }
      if (!hasTerms(settings)) {
        sendResponse({ ok: false, reason: 'unconfigured' });
        return;
      }
      const record = await scanAndRecord({
        source: 'gmail',
        email: message.email,
        filename: message.filename,
        mime: message.mime,
        size: message.size,
        bufferB64: message.bufferB64,
        settings
      });
      sendResponse({ ok: true, record });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'FETCH_ATTACHMENT') {
    (async () => {
      try {
        const fetched = await fetchAttachmentBytes(message.url);
        if (fetched.buffer.byteLength > MAX_BYTES) {
          throw new Error('Attachment is larger than 25 MB.');
        }
        const filename =
          filenameFromDisposition(fetched.dispositionHeader) ||
          message.filename ||
          'attachment';
        const mime = (fetched.contentType || '').split(';')[0].trim() || 'application/octet-stream';
        sendResponse({
          ok: true,
          filename,
          mime,
          size: fetched.buffer.byteLength,
          bufferB64: MailDocCodec.bufToBase64(fetched.buffer)
        });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      }
    })();
    return true;
  }

  if (message.type === 'ATTACHMENT_FETCH_SCAN') {
    (async () => {
      const settings = await getSettings();
      if (!settings.autoScan) {
        sendResponse({ ok: false, reason: 'auto-scan-disabled' });
        return;
      }
      if (!hasTerms(settings)) {
        sendResponse({ ok: false, reason: 'unconfigured' });
        return;
      }

      let record;
      try {
        const fetched = await fetchAttachmentBytes(message.url);
        if (fetched.buffer.byteLength > MAX_BYTES) {
          throw new Error('Attachment is larger than 25 MB.');
        }
        const filename =
          filenameFromDisposition(fetched.dispositionHeader) ||
          message.filename ||
          'attachment';
        const mime = (fetched.contentType || '').split(';')[0].trim() || 'application/octet-stream';
        record = await scanAndRecord({
          source: 'gmail',
          email: message.email,
          filename,
          mime,
          size: fetched.buffer.byteLength,
          bufferB64: MailDocCodec.bufToBase64(fetched.buffer),
          settings
        });
      } catch (error) {
        record = await recordError({
          email: message.email,
          filename: message.filename || 'attachment',
          mime: '',
          size: 0,
          error: error && error.message ? error.message : String(error),
          settings
        });
      }
      sendResponse({ ok: true, record });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'ATTACHMENT_ERROR') {
    (async () => {
      const settings = await getSettings();
      if (!settings.autoScan) {
        sendResponse({ ok: false, reason: 'auto-scan-disabled' });
        return;
      }
      const record = await recordError({
        email: message.email,
        filename: message.filename,
        mime: message.mime,
        size: message.size,
        error: message.error,
        settings
      });
      sendResponse({ ok: true, record });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'SCAN_FILES') {
    (async () => {
      const settings = await getSettings();
      if (!hasTerms(settings)) {
        sendResponse({ ok: false, reason: 'unconfigured' });
        return;
      }
      const records = [];
      for (const file of message.files || []) {
        records.push(
          await scanAndRecord({
            source: 'local',
            email: { subject: file.name, threadId: '' },
            filename: file.name,
            mime: file.mime,
            size: file.size,
            bufferB64: file.bufferB64,
            settings
          })
        );
      }
      sendResponse({ ok: true, records });
    })().catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === 'RESCAN') {
    (async () => {
      const tabs = await chrome.tabs.query({ url: 'https://mail.google.com/*' });
      for (const tab of tabs) {
        chrome.tabs.sendMessage(tab.id, { type: 'RESCAN' }).catch(() => {});
      }
      sendResponse({ ok: true, tabs: tabs.length });
    })();
    return true;
  }

  if (message.type === 'CHECK_CONTENT') {
    (async () => {
      const tabs = await chrome.tabs.query({ url: 'https://mail.google.com/*' });
      let responded = 0;
      await Promise.all(
        tabs.map(
          (tab) =>
            new Promise((resolve) => {
              try {
                chrome.tabs.sendMessage(tab.id, { type: 'CONTENT_PING' }, (response) => {
                  if (!chrome.runtime.lastError && response && response.ok) responded++;
                  resolve();
                });
              } catch (_) {
                resolve();
              }
            })
        )
      );
      sendResponse({ ok: true, tabs: tabs.length, responded });
    })();
    return true;
  }

  if (message.type === 'RELOAD_GMAIL_TABS') {
    (async () => {
      const tabs = await chrome.tabs.query({ url: 'https://mail.google.com/*' });
      let reloaded = 0;
      for (const tab of tabs) {
        try {
          await chrome.tabs.reload(tab.id);
          reloaded++;
        } catch (_) {
          /* Skip tabs we cannot reload. */
        }
      }
      sendResponse({ ok: true, reloaded });
    })();
    return true;
  }

  if (message.type === 'GMAIL_STATUS') {
    (async () => {
      try {
        sendResponse({ ok: true, ...(await gmailStatus()) });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }

  if (message.type === 'GMAIL_SAVE_CONFIG') {
    (async () => {
      try {
        const previous = await getGmailConfig();
        const config = {
          clientId: String(message.clientId || '').trim(),
          clientSecret: String(message.clientSecret || '').trim()
        };
        await chrome.storage.local.set({ gmailAuthConfig: config });
        if (
          previous.clientId !== config.clientId ||
          previous.clientSecret !== config.clientSecret
        ) {
          await chrome.storage.local.remove('gmailAuth');
        }
        sendResponse({ ok: true, ...(await gmailStatus()) });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }

  if (message.type === 'GMAIL_CONNECT') {
    (async () => {
      try {
        const status = await connectGmailOnce();
        sendResponse({ ok: true, ...status });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error),
          needsReconnect: Boolean(error && error.needsReconnect)
        });
      }
    })();
    return true;
  }

  if (message.type === 'GMAIL_DISCONNECT') {
    (async () => {
      try {
        await chrome.storage.local.remove('gmailAuth');
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }

  if (message.type === 'GMAIL_TOKEN') {
    (async () => {
      try {
        const token = await getGmailAccessToken(Boolean(message.force));
        sendResponse({ ok: true, token });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error),
          reason:
            error && error.needsReconnect
              ? 'needs-reconnect'
              : error && /not connected/i.test(String(error.message))
                ? 'not-connected'
                : ''
        });
      }
    })();
    return true;
  }

  if (message.type === 'BATCH_START') {
    (async () => {
      try {
        const settings = await getSettings();
        if (!hasTerms(settings)) {
          sendResponse({ ok: false, reason: 'unconfigured' });
          return;
        }
        const status = await gmailStatus();
        if (!status.configured) {
          sendResponse({ ok: false, reason: 'gmail-not-configured' });
          return;
        }
        if (!status.connected) {
          sendResponse({ ok: false, reason: 'gmail-not-connected' });
          return;
        }

        const { batch } = await chrome.storage.local.get({ batch: null });
        if (batch && (batch.status === 'running' || batch.status === 'cancelling')) {
          sendResponse({ ok: false, error: 'A batch scan is already running.' });
          return;
        }

        const limit = Math.max(1, Math.min(50, Number(message.limit) || 50));
        const query = String(message.query || '').trim() || 'has:attachment';
        const runId =
          (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random();

        const initial = {
          runId,
          status: 'running',
          query,
          limit,
          startedAt: Date.now(),
          finishedAt: null,
          updatedAt: Date.now(),
          current: null,
          notice: '',
          error: null,
          progress: {
            messagesDone: 0,
            messagesTotal: 0,
            attachmentsDone: 0
          },
          totals: {
            emails: 0,
            attachments: 0,
            matches: 0,
            clear: 0,
            errors: 0,
            skipped: 0
          },
          items: []
        };
        await chrome.storage.local.set({ batch: initial });
        await updateBadge();

        try {
          await ensureOffscreen();
        } catch (error) {
          await chrome.storage.local.set({
            batch: {
              ...initial,
              status: 'error',
              error: 'Could not start the local parser: ' + String(error),
              finishedAt: Date.now(),
              updatedAt: Date.now()
            }
          });
          sendResponse({ ok: false, error: 'Could not start the local parser.' });
          return;
        }

        chrome.runtime.sendMessage(
          {
            target: 'offscreen',
            type: 'BATCH_RUN',
            runId,
            query,
            limit,
            settings
          },
          (response) => {
            const backgroundError = chrome.runtime.lastError;
            if (!backgroundError && response && response.ok) return;
            const messageText =
              (response && response.error) ||
              (backgroundError && backgroundError.message) ||
              'Could not start the batch scan.';
            chrome.storage.local.get({ batch: null }).then(({ batch: current }) => {
              if (!current || current.runId !== runId) return;
              return chrome.storage.local.set({
                batch: {
                  ...current,
                  status: 'error',
                  error: messageText,
                  finishedAt: Date.now(),
                  updatedAt: Date.now(),
                  current: null
                }
              });
            });
          }
        );

        sendResponse({ ok: true, runId });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error && error.message ? error.message : String(error)
        });
      }
    })();
    return true;
  }

  if (message.type === 'BATCH_CANCEL') {
    (async () => {
      try {
        const { batch } = await chrome.storage.local.get({ batch: null });
        if (!batch || (batch.status !== 'running' && batch.status !== 'cancelling')) {
          sendResponse({ ok: false, error: 'No batch scan is running.' });
          return;
        }
        await chrome.storage.local.set({
          batch: { ...batch, status: 'cancelling', updatedAt: Date.now() }
        });
        chrome.runtime.sendMessage(
          { target: 'offscreen', type: 'BATCH_CANCEL' },
          () => void chrome.runtime.lastError
        );
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }

  if (message.type === 'BATCH_UPDATE') {
    (async () => {
      try {
        const { batch } = await chrome.storage.local.get({ batch: null });
        if (!batch || !message.batch || batch.runId !== message.batch.runId) {
          sendResponse({ ok: true, ignored: true });
          return;
        }
        const merged = { ...batch, ...message.batch };
        // Keep the "stopping" state visible until the offscreen runner finishes.
        if (batch.status === 'cancelling' && merged.status === 'running') {
          merged.status = 'cancelling';
        }
        await chrome.storage.local.set({ batch: merged });
        await updateBadge();
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();
    return true;
  }

  if (message.type === 'BATCH_DONE') {
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'BATCH_GET') {
    (async () => {
      const { batch } = await chrome.storage.local.get({ batch: null });
      sendResponse({ ok: true, batch });
    })();
    return true;
  }

  if (message.type === 'BATCH_CLEAR') {
    (async () => {
      await chrome.storage.local.remove('batch');
      await updateBadge();
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message.type === 'CLEAR_RESULTS') {
    chrome.storage.local.set({ results: [] }).then(() => {
      updateBadge();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'SETTINGS_CHANGED') {
    (async () => {
      const settings = (await chrome.storage.local.get({ settings: DEFAULT_SETTINGS })).settings;
      const signature = termsSignature(settings || DEFAULT_SETTINGS);
      const stored = await chrome.storage.local.get({ termsSignature: null });
      if (stored.termsSignature !== signature) {
        await chrome.storage.local.set({
          results: [],
          batch: null,
          termsSignature: signature
        });
        await updateBadge();
        sendResponse({ ok: true, cleared: true });
      } else {
        sendResponse({ ok: true, cleared: false });
      }
    })();
    return true;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get({ settings: null, termsSignature: null });
  if (!stored.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
  if (stored.termsSignature === null) {
    const settings = stored.settings || DEFAULT_SETTINGS;
    await chrome.storage.local.set({ termsSignature: termsSignature(settings) });
  }
  await markBatchInterrupted();
  await updateBadge();
});

chrome.runtime.onStartup.addListener(() => {
  markBatchInterrupted().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.results || changes.batch)) updateBadge();
});
