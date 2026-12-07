/* Batch page: controls and renders the read-only Gmail API scan. */

const $ = (id) => document.getElementById(id);
const DEFAULT_QUERY = 'has:attachment newer_than:30d';

const DEFAULT_SETTINGS = {
  id: '',
  name: '',
  extraTerms: [],
  alternateNameOrder: true,
  autoScan: true
};

let settings = DEFAULT_SETTINGS;
let gmail = { configured: false, connected: false };
let batch = null;
let toastTimer = null;
let queryInitialized = false;

/* ------------------------------ helpers -------------------------------- */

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

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function configuredTerms(saved) {
  return Boolean(
    (saved.id && saved.id.trim()) ||
    (saved.name && saved.name.trim()) ||
    (saved.extraTerms && saved.extraTerms.length)
  );
}

function escapeToken(token) {
  return String(token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function highlight(text, value) {
  const fragment = document.createDocumentFragment();
  const tokens = String(value || '').trim().split(/\s+/).filter(Boolean).map(escapeToken);
  if (!tokens.length) {
    fragment.appendChild(document.createTextNode(text));
    return fragment;
  }
  const re = new RegExp(tokens.join('\\s+'), 'i');
  const match = re.exec(text);
  if (!match) {
    fragment.appendChild(document.createTextNode(text));
    return fragment;
  }
  fragment.appendChild(document.createTextNode(text.slice(0, match.index)));
  const mark = document.createElement('mark');
  mark.textContent = match[0];
  fragment.appendChild(mark);
  fragment.appendChild(document.createTextNode(text.slice(match.index + match[0].length)));
  return fragment;
}

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).replace(/^"|"$/g, '');
  try {
    return date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  } catch (_) {
    return date.toLocaleString();
  }
}

const TYPE_LABELS = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  text: 'Text',
  'legacy-office': 'Old Office',
  image: 'Image',
  zip: 'Archive',
  unknown: 'Unknown'
};

function typeLabel(type) {
  return TYPE_LABELS[type] || type || 'File';
}

function gmailMessageLink(item) {
  const id = item.threadId || item.messageId || '';
  return 'https://mail.google.com/mail/u/0/#all/' + encodeURIComponent(id);
}

function hitBlock(hit) {
  const wrap = document.createElement('div');
  wrap.className = 'hit';

  const head = document.createElement('div');
  head.className = 'hit-head';

  const term = document.createElement('span');
  term.className = 'hit-term';
  term.textContent = hit.term || 'Match';
  head.appendChild(term);

  if (hit.value) {
    const value = document.createElement('span');
    value.textContent = '“' + hit.value + '”';
    head.appendChild(value);
  }

  if (hit.location) {
    const location = document.createElement('span');
    location.className = 'hit-location';
    location.textContent = hit.location;
    head.appendChild(location);
  }
  wrap.appendChild(head);

  if (hit.snippet) {
    const snippet = document.createElement('div');
    snippet.className = 'hit-snippet';
    snippet.appendChild(highlight(hit.snippet, hit.value));
    wrap.appendChild(snippet);
  }

  return wrap;
}

/* ----------------------------- rendering ------------------------------- */

function attachmentBlock(attachment) {
  const block = document.createElement('div');
  block.className = 'attachment-block';

  const head = document.createElement('div');
  head.className = 'attachment-head';

  const name = document.createElement('span');
  name.className = 'attachment-name';
  name.textContent = attachment.filename || '(unnamed)';
  name.title = attachment.filename || '';
  head.appendChild(name);

  const type = document.createElement('span');
  type.className = 'type-badge';
  type.textContent = typeLabel(attachment.type);
  head.appendChild(type);

  if (attachment.size) {
    const size = document.createElement('span');
    size.className = 'attachment-meta';
    size.textContent = formatSize(attachment.size);
    head.appendChild(size);
  }

  const status = document.createElement('span');
  status.className = 'attachment-status ' + (attachment.status || 'clear');
  status.textContent =
    attachment.status === 'match'
      ? 'Match'
      : attachment.status === 'error'
        ? 'Error'
        : attachment.status === 'skipped'
          ? 'Skipped'
          : 'Clear';
  head.appendChild(status);

  block.appendChild(head);

  for (const hit of attachment.hits || []) block.appendChild(hitBlock(hit));

  if ((attachment.hitsTotal || 0) > (attachment.hits || []).length) {
    const more = document.createElement('div');
    more.className = 'attachment-note';
    more.textContent =
      'Showing first ' +
      attachment.hits.length +
      ' of ' +
      attachment.hitsTotal +
      ' matches.';
    block.appendChild(more);
  }

  if (attachment.error) {
    const error = document.createElement('div');
    error.className = 'attachment-note error';
    error.textContent = attachment.error;
    block.appendChild(error);
  } else if (attachment.warning) {
    const warning = document.createElement('div');
    warning.className = 'attachment-note warning';
    warning.textContent = attachment.warning;
    block.appendChild(warning);
  } else if (attachment.status === 'clear') {
    const clear = document.createElement('div');
    clear.className = 'attachment-note';
    clear.textContent =
      'No match found' +
      (attachment.sections
        ? ' in ' + attachment.sections + ' section' + (attachment.sections > 1 ? 's' : '')
        : '') +
      '.';
    block.appendChild(clear);
  }

  return block;
}

function emailCard(item, onlyMatches) {
  const card = document.createElement('article');
  card.className = 'email-card';

  const head = document.createElement('div');
  head.className = 'email-head';

  if (onlyMatches) {
    const pill = document.createElement('span');
    pill.className = 'status-pill match';
    pill.textContent = 'Match';
    head.appendChild(pill);
  }

  const subject = document.createElement('a');
  subject.className = 'email-subject';
  subject.href = gmailMessageLink(item);
  subject.target = '_blank';
  subject.rel = 'noopener noreferrer';
  subject.textContent = item.subject || '(no subject)';
  subject.title = item.subject || '';
  head.appendChild(subject);

  const link = document.createElement('a');
  link.className = 'email-link';
  link.href = gmailMessageLink(item);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'Open in Gmail';
  head.appendChild(link);

  card.appendChild(head);

  const meta = document.createElement('div');
  meta.className = 'email-meta';
  meta.textContent = [item.from, formatDate(item.date)].filter(Boolean).join(' · ');
  meta.title = meta.textContent;
  card.appendChild(meta);

  if (item.error) {
    const error = document.createElement('div');
    error.className = 'email-error';
    error.textContent = item.error;
    card.appendChild(error);
  }

  if (item.note) {
    const note = document.createElement('div');
    note.className = 'email-note';
    note.textContent = item.note;
    card.appendChild(note);
  }

  const attachments = (item.attachments || []).filter(
    (attachment) => !onlyMatches || attachment.status === 'match'
  );
  for (const attachment of attachments) card.appendChild(attachmentBlock(attachment));

  return card;
}

function itemStatus(item) {
  if ((item.attachments || []).some((attachment) => attachment.status === 'match')) {
    return { key: 'match', label: 'Match' };
  }
  if (item.error || (item.attachments || []).some((a) => a.status === 'error')) {
    return { key: 'error', label: 'Error' };
  }
  if (
    (item.attachments || []).length &&
    (item.attachments || []).every((a) => a.status === 'skipped')
  ) {
    return { key: 'skipped', label: 'Skipped' };
  }
  return { key: 'clear', label: 'Clear' };
}

function renderReport() {
  const items = (batch && batch.items) || [];
  const matches = items.filter((item) =>
    (item.attachments || []).some((attachment) => attachment.status === 'match')
  );
  const matchAttachmentCount = matches.reduce(
    (sum, item) =>
      sum + (item.attachments || []).filter((attachment) => attachment.status === 'match').length,
    0
  );

  const report = $('report');
  const matchList = $('matchList');
  const allList = $('allList');

  if (!items.length) {
    report.hidden = true;
    return;
  }

  report.hidden = false;
  matchList.textContent = '';
  allList.textContent = '';

  $('matchCount').textContent =
    matchAttachmentCount +
    ' matching attachment' +
    (matchAttachmentCount === 1 ? '' : 's') +
    ' in ' +
    matches.length +
    ' email' +
    (matches.length === 1 ? '' : 's');

  if (!matches.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-report';
    empty.textContent =
      'No matches found in ' +
      items.length +
      ' scanned email' +
      (items.length === 1 ? '' : 's') +
      '.';
    matchList.appendChild(empty);
  } else {
    for (const item of matches) matchList.appendChild(emailCard(item, true));
  }

  $('allDetails').hidden = false;
  $('allCount').textContent = '(' + items.length + ')';

  for (const item of items) {
    const status = itemStatus(item);
    const row = document.createElement('div');
    row.className = 'all-row';

    const main = document.createElement('div');
    main.className = 'all-row-main';

    const subject = document.createElement('a');
    subject.className = 'all-row-subject';
    subject.href = gmailMessageLink(item);
    subject.target = '_blank';
    subject.rel = 'noopener noreferrer';
    subject.textContent = item.subject || '(no subject)';
    subject.title = item.subject || '';
    main.appendChild(subject);

    const meta = document.createElement('div');
    meta.className = 'all-row-meta';
    const attachmentCount = (item.attachments || []).length;
    meta.textContent =
      [item.from, formatDate(item.date), attachmentCount + ' attachment' + (attachmentCount === 1 ? '' : 's')]
        .filter(Boolean)
        .join(' · ');
    main.appendChild(meta);

    const statusEl = document.createElement('span');
    statusEl.className = 'all-row-status ' + status.key;
    statusEl.textContent = status.label;

    const link = document.createElement('a');
    link.className = 'email-link';
    link.href = gmailMessageLink(item);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Open';

    row.appendChild(main);
    row.appendChild(statusEl);
    row.appendChild(link);
    allList.appendChild(row);
  }
}

function renderSummary() {
  const summary = $('summaryBox');
  const notice = $('noticeBox');
  const error = $('errorBox');

  summary.hidden = true;
  notice.hidden = true;
  error.hidden = true;

  if (!batch) return;

  if (batch.error) {
    error.hidden = false;
    error.textContent = batch.error;
    if (batch.status === 'needs-reconnect') {
      const link = document.createElement('a');
      link.href = '#';
      link.textContent = ' Open Settings';
      link.style.color = 'inherit';
      link.style.fontWeight = '700';
      link.addEventListener('click', (event) => {
        event.preventDefault();
        chrome.runtime.openOptionsPage();
      });
      error.appendChild(link);
    }
  }

  if (batch.notice) {
    notice.hidden = false;
    notice.textContent = batch.notice;
  }

  if (batch.status === 'running' && batch.updatedAt && Date.now() - batch.updatedAt > 120000) {
    notice.hidden = false;
    notice.textContent =
      'No progress has been reported for 2 minutes. The scan may have been interrupted. Click Clear results and start again.';
  }

  if (batch.totals) {
    summary.hidden = false;
    summary.textContent = '';

    const parts = [
      ['emails', 'email'],
      ['attachments', 'attachment'],
      ['matches', 'match'],
      ['clear', 'clear'],
      ['skipped', 'skipped'],
      ['errors', 'error']
    ];
    const totals = batch.totals;
    const line = document.createElement('div');
    const values = parts
      .filter(([key]) => key === 'emails' || key === 'attachments' || key === 'matches' || key === 'errors' || totals[key])
      .map(([key, label]) => {
        const strong = document.createElement('strong');
        strong.textContent = String(totals[key] || 0);
        return { strong, label, key };
      });

    values.forEach((entry, index) => {
      line.appendChild(entry.strong);
      line.appendChild(
        document.createTextNode(
          ' ' + entry.label + (Number(totals[entry.key]) === 1 ? '' : 's') +
            (index < values.length - 1 ? ' · ' : '')
        )
      );
    });
    summary.appendChild(line);
  }
}

function renderControls() {
  const running = batch && (batch.status === 'running' || batch.status === 'cancelling');
  const canStart = gmail.configured && gmail.connected && configuredTerms(settings);

  $('startBatch').hidden = Boolean(running);
  $('startBatch').disabled = !canStart;
  $('stopBatch').hidden = !running;
  $('stopBatch').disabled = Boolean(batch && batch.status === 'cancelling');
  $('stopBatch').textContent = batch && batch.status === 'cancelling' ? 'Stopping…' : 'Stop';
  $('clearBatch').hidden = !batch || running;

  $('batchQuery').disabled = Boolean(running);
  $('batchLimit').disabled = Boolean(running);
}

function renderProgress() {
  const wrap = $('progressWrap');
  if (!batch) {
    wrap.hidden = true;
    $('runStatus').textContent = '';
    return;
  }

  const progress = batch.progress || {};
  const total = Number(progress.messagesTotal) || 0;
  const done = Number(progress.messagesDone) || 0;
  const running = batch.status === 'running' || batch.status === 'cancelling';
  const finished = batch.status === 'done';
  const percent = finished ? 100 : total ? Math.min(100, Math.round((done / total) * 100)) : running ? 3 : 0;

  $('progressFill').style.width = percent + '%';
  wrap.hidden = !running && !done && !batch.error && !batch.notice;

  const statusLabels = {
    running: 'Scanning…',
    cancelling: 'Stopping…',
    done: 'Scan complete',
    cancelled: 'Scan stopped',
    error: 'Scan failed',
    'needs-reconnect': 'Gmail needs to be reconnected',
    interrupted: 'Scan interrupted'
  };
  $('runStatus').textContent = statusLabels[batch.status] || '';

  if (batch.current && running) {
    $('progressText').textContent =
      'Email ' + batch.current.index + ' of ' + (batch.current.total || total || '…') + '…';
  } else if (running) {
    $('progressText').textContent = 'Finding emails with attachments…';
  } else if (batch.status === 'done') {
    $('progressText').textContent = 'Finished ' + (batch.finishedAt ? new Date(batch.finishedAt).toLocaleString() : '');
  } else if (batch.status === 'cancelled') {
    $('progressText').textContent = 'Stopped after ' + done + ' email' + (done === 1 ? '' : 's') + '.';
  } else {
    $('progressText').textContent = '';
  }

  $('progressCount').textContent =
    (total ? done + ' / ' + total + ' emails' : '') +
    (progress.attachmentsDone ? ' · ' + progress.attachmentsDone + ' attachments' : '');
}

function renderBatch(state) {
  batch = state || null;
  renderControls();
  renderProgress();
  renderSummary();
  renderReport();
}

/* ------------------------------- data ---------------------------------- */

async function refreshGmailStatus() {
  const response = await send({ type: 'GMAIL_STATUS' });
  if (response.ok) {
    gmail = {
      configured: Boolean(response.configured),
      connected: Boolean(response.connected),
      emailAddress: response.emailAddress || ''
    };
  } else {
    gmail = { configured: false, connected: false };
  }
  applyAuthState();
  return response;
}

function applyAuthState() {
  const hasTerms = configuredTerms(settings);
  const ready = hasTerms && gmail.configured && gmail.connected;

  $('setupPanel').hidden = ready;
  $('runnerPanel').hidden = !ready;

  if (!ready) {
    $('setupNote').hidden = false;
    if (!hasTerms) {
      $('setupNote').textContent = 'Add your ID or name in Settings first.';
    } else if (!gmail.configured) {
      $('setupNote').textContent =
        'Gmail API setup is not saved yet. Open Settings to add your OAuth Client ID and secret.';
    } else {
      $('setupNote').textContent =
        'Gmail is not connected yet. Open Settings and click Connect Gmail.';
    }
  }

  renderControls();
}

async function loadSettings() {
  const stored = await chrome.storage.local.get({ settings: DEFAULT_SETTINGS, batchQuery: '' });
  settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  if (!queryInitialized) {
    $('batchQuery').value = stored.batchQuery || DEFAULT_QUERY;
    queryInitialized = true;
  }
}

async function loadBatch() {
  const response = await send({ type: 'BATCH_GET' });
  if (response.ok) {
    if (response.batch) $('batchQuery').value = response.batch.query || $('batchQuery').value;
    renderBatch(response.batch || null);
  }
}

/* ------------------------------ actions -------------------------------- */

async function startBatch() {
  const query = $('batchQuery').value.trim() || DEFAULT_QUERY;
  const limit = Math.max(1, Math.min(50, Number($('batchLimit').value) || 50));
  $('batchLimit').value = String(limit);

  $('errorBox').hidden = true;
  $('noticeBox').hidden = true;
  $('startBatch').disabled = true;
  $('runStatus').textContent = 'Starting…';

  await chrome.storage.local.set({ batchQuery: query });

  const response = await send({ type: 'BATCH_START', query, limit });
  if (!response.ok) {
    $('startBatch').disabled = false;
    $('runStatus').textContent = '';
    if (response.reason === 'unconfigured') {
      toast('Add your ID or name in Settings first.');
      applyAuthState();
      return;
    }
    if (response.reason === 'gmail-not-configured' || response.reason === 'gmail-not-connected') {
      await refreshGmailStatus();
      toast(
        response.reason === 'gmail-not-connected'
          ? 'Connect Gmail in Settings first.'
          : 'Gmail API setup is incomplete.'
      );
      return;
    }
    $('errorBox').hidden = false;
    $('errorBox').textContent = response.error || 'Could not start the batch scan.';
    return;
  }

  toast('Batch scan started. You can leave this page open or close it.');
  await loadBatch();
}

async function stopBatch() {
  const response = await send({ type: 'BATCH_CANCEL' });
  if (response.ok) {
    toast('Stopping after the current email…');
    $('stopBatch').disabled = true;
    $('stopBatch').textContent = 'Stopping…';
  } else {
    toast(response.error || 'Could not stop the scan.');
  }
}

async function clearBatch() {
  await send({ type: 'BATCH_CLEAR' });
  renderBatch(null);
}

/* ------------------------------ events --------------------------------- */

$('openSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('setupSettingsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('openGmail').addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://mail.google.com/mail/u/0/#inbox' });
});

$('startBatch').addEventListener('click', startBatch);
$('stopBatch').addEventListener('click', stopBatch);
$('clearBatch').addEventListener('click', clearBatch);

$('batchQuery').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !$('startBatch').hidden) startBatch();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.batch) renderBatch(changes.batch.newValue || null);
  if (changes.settings) {
    settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    applyAuthState();
  }
  if (changes.gmailAuth || changes.gmailAuthConfig) refreshGmailStatus();
});

/* ------------------------------- init ---------------------------------- */

(async () => {
  $('version').textContent = 'v' + chrome.runtime.getManifest().version;
  await loadSettings();
  await refreshGmailStatus();
  await loadBatch();
  applyAuthState();
})();
