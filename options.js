const DEFAULTS = {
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

const $ = (id) => document.getElementById(id);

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
        resolve(response || { ok: false, error: 'No response from the extension' });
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

async function send(message) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await sendOnce(message);
    if (!result.retry) return result;
    await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
  }
  return { ok: false, error: 'Could not reach the extension background.' };
}

/* ------------------------------ settings ------------------------------- */

async function load() {
  const stored = await chrome.storage.local.get({
    settings: DEFAULTS,
    gmailAuthConfig: DEFAULT_GMAIL_CONFIG
  });
  const settings = { ...DEFAULTS, ...(stored.settings || {}) };
  const config = { ...DEFAULT_GMAIL_CONFIG, ...(stored.gmailAuthConfig || {}) };

  $('id').value = settings.id || '';
  $('name').value = settings.name || '';
  $('extra').value = (settings.extraTerms || []).join(', ');
  $('alternateNameOrder').checked = settings.alternateNameOrder !== false;
  $('autoScan').checked = settings.autoScan !== false;

  $('gmailClientId').value = config.clientId || '';
  $('gmailClientSecret').value = config.clientSecret || '';
  $('redirectUri').textContent = chrome.identity.getRedirectURL();

  await refreshGmailStatus();
}

async function save() {
  const settings = {
    id: $('id').value.trim(),
    name: $('name').value.trim(),
    extraTerms: $('extra').value.split(',').map((s) => s.trim()).filter(Boolean),
    alternateNameOrder: $('alternateNameOrder').checked,
    autoScan: $('autoScan').checked
  };
  await chrome.storage.local.set({ settings });
  chrome.runtime.sendMessage({ type: 'SETTINGS_CHANGED', settings }).catch(() => {});
  $('status').textContent = 'Saved';
  setTimeout(() => {
    $('status').textContent = '';
  }, 2500);
}

/* ----------------------------- Gmail API ------------------------------- */

function setGmailStatus(status) {
  const el = $('gmailStatus');
  el.className = 'gmail-status';

  if (!status) {
    el.textContent = 'Unknown status.';
    return;
  }
  if (status.error) {
    el.textContent = status.error;
    el.classList.add('error');
    return;
  }
  if (!status.configured) {
    el.textContent = 'Not set up yet.';
    return;
  }
  if (!status.connected) {
    el.textContent = 'Saved, but not connected. Click Connect Gmail.';
    return;
  }
  el.textContent =
    'Connected' + (status.emailAddress ? ' as ' + status.emailAddress : '') + '.';
  el.classList.add('ok');
}

async function refreshGmailStatus() {
  const response = await send({ type: 'GMAIL_STATUS' });
  if (!response.ok) {
    setGmailStatus({ error: response.error || 'Could not read the Gmail status.' });
    return response;
  }
  setGmailStatus(response);
  return response;
}

async function saveGmailConfig() {
  const clientId = $('gmailClientId').value.trim();
  const clientSecret = $('gmailClientSecret').value.trim();
  if (!clientId || !clientSecret) {
    setGmailStatus({
      error: 'Enter both the OAuth Client ID and Client secret.'
    });
    return null;
  }

  const response = await send({ type: 'GMAIL_SAVE_CONFIG', clientId, clientSecret });
  if (!response.ok) {
    setGmailStatus({ error: response.error || 'Could not save the Gmail setup.' });
    return null;
  }
  setGmailStatus(response);
  return response;
}

async function saveGmailSetup() {
  const response = await saveGmailConfig();
  if (response) {
    $('gmailStatus').textContent = 'Gmail setup saved. Now click Connect Gmail.';
  }
}

async function connectGmail() {
  const saved = await saveGmailConfig();
  if (!saved) return;

  $('connectGmail').disabled = true;
  $('gmailStatus').className = 'gmail-status';
  $('gmailStatus').textContent = 'Opening Google sign-in…';

  const response = await send({ type: 'GMAIL_CONNECT' });
  $('connectGmail').disabled = false;

  if (!response.ok) {
    setGmailStatus({ error: response.error || 'Gmail connection failed.' });
    return;
  }
  setGmailStatus(response);
}

async function disconnectGmail() {
  const response = await send({ type: 'GMAIL_DISCONNECT' });
  if (!response.ok) {
    setGmailStatus({ error: response.error || 'Could not disconnect Gmail.' });
    return;
  }
  await refreshGmailStatus();
}

async function copyRedirectUri() {
  const text = $('redirectUri').textContent;
  try {
    await navigator.clipboard.writeText(text);
    $('copyRedirect').textContent = 'Copied';
  } catch (_) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
    $('copyRedirect').textContent = 'Copied';
  }
  setTimeout(() => {
    $('copyRedirect').textContent = 'Copy';
  }, 1800);
}

/* ------------------------------ events --------------------------------- */

$('save').addEventListener('click', save);
$('saveGmail').addEventListener('click', saveGmailSetup);
$('connectGmail').addEventListener('click', connectGmail);
$('disconnectGmail').addEventListener('click', disconnectGmail);
$('copyRedirect').addEventListener('click', copyRedirectUri);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.tagName === 'INPUT') save();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.gmailAuth || changes.gmailAuthConfig) refreshGmailStatus();
});

load();
