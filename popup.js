/* Popup: renders stored scan results and offers manual re-scan / file drop. */

const DEFAULT_SETTINGS = {
  id: '',
  name: '',
  extraTerms: [],
  alternateNameOrder: true,
  autoScan: true
};

const MAX_BYTES = 25 * 1024 * 1024;
const $ = (id) => document.getElementById(id);

let settings = DEFAULT_SETTINGS;
let toastTimer = null;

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
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

const TYPE_LABELS = {
  pdf: 'PDF',
  docx: 'Word',
  xlsx: 'Excel',
  text: 'Text',
  html: 'Web page',
  'legacy-office': 'Old Office',
  zip: 'Archive',
  unknown: 'Unknown'
};

function typeLabel(type) {
  if (!type) return 'File';
  return TYPE_LABELS[type] || type;
}

function escapeToken(token) {
  return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sameTerms(a, b) {
  if (!a || !b) return true;
  return (
    (a.id || '') === (b.id || '') &&
    (a.name || '') === (b.name || '') &&
    JSON.stringify(a.extraTerms || []) === JSON.stringify(b.extraTerms || [])
  );
}

function configured(saved) {
  return Boolean(
    (saved.id && saved.id.trim()) ||
    (saved.name && saved.name.trim()) ||
    (saved.extraTerms && saved.extraTerms.length)
  );
}

/* ----------------------------- rendering ------------------------------- */

function termsSummary(saved) {
  const parts = [];
  if (saved.id) parts.push('ID “' + saved.id + '”');
  if (saved.name) parts.push('name “' + saved.name + '”');
  if (saved.extraTerms && saved.extraTerms.length) {
    parts.push(saved.extraTerms.length + ' extra term' + (saved.extraTerms.length > 1 ? 's' : ''));
  }
  if (!parts.length) return 'No ID or name configured yet';
  if (saved.autoScan === false) return 'Looking for ' + parts.join(', ') + ' · auto-scan off';
  return 'Looking for ' + parts.join(', ');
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

function hitBlock(hit) {
  const wrap = document.createElement('div');
  wrap.className = 'hit';

  const head = document.createElement('div');
  head.className = 'hit-head';

  const term = document.createElement('span');
  term.className = 'hit-term';
  term.textContent = hit.term;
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

function resultCard(record) {
  const card = document.createElement('article');
  card.className = 'result-card ' + record.status;

  const top = document.createElement('div');
  top.className = 'card-top';

  const pill = document.createElement('span');
  pill.className = 'status-pill ' + record.status;
  pill.textContent =
    record.status === 'match' ? 'Match' : record.status === 'error' ? 'Error' : 'Clear';
  top.appendChild(pill);

  const time = document.createElement('span');
  time.className = 'timestamp';
  time.textContent = new Date(record.createdAt).toLocaleString();
  top.appendChild(time);

  card.appendChild(top);

  const nameRow = document.createElement('div');
  nameRow.className = 'filename-row';

  const name = document.createElement('span');
  name.className = 'filename';
  name.title = record.filename;
  name.textContent = record.filename;
  nameRow.appendChild(name);

  const type = document.createElement('span');
  type.className = 'type-badge';
  type.textContent = typeLabel(record.type);
  type.title = record.type ? 'Detected type: ' + record.type : '';
  nameRow.appendChild(type);

  if (record.size) {
    const size = document.createElement('span');
    size.className = 'timestamp';
    size.textContent = formatSize(record.size);
    nameRow.appendChild(size);
  }
  card.appendChild(nameRow);

  if (record.subject) {
    const subject = document.createElement('div');
    subject.className = 'subject';
    subject.title = record.subject;
    subject.textContent = record.source === 'local' ? 'Local file' : record.subject;
    card.appendChild(subject);
  }

  if (record.status === 'match') {
    for (const hit of record.hits || []) card.appendChild(hitBlock(hit));
  } else if (record.status === 'clear') {
    const clear = document.createElement('div');
    clear.className = 'subject';
    const where = [];
    if (record.sections) where.push(record.sections + ' section' + (record.sections > 1 ? 's' : ''));
    clear.textContent =
      'No match found' + (where.length ? ' in ' + where.join(', ') : '') + '.';
    card.appendChild(clear);
  } else if (record.error) {
    const error = document.createElement('div');
    error.className = 'error-text';
    error.textContent = record.error;
    card.appendChild(error);
  }

  if (record.warning) {
    const warning = document.createElement('div');
    warning.className = 'warning-text';
    warning.textContent = record.warning;
    card.appendChild(warning);
  }

  if (!sameTerms(record.terms, settings)) {
    const stale = document.createElement('div');
    stale.className = 'stale-terms';
    stale.textContent = 'Scanned with different search terms. Re-scan for current terms.';
    card.appendChild(stale);
  }

  return card;
}

function render(results) {
  const list = $('results');
  list.textContent = '';

  if (!results.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = configured(settings)
      ? 'No attachments scanned yet. Open an email in Gmail that has a PDF, Word or Excel attachment, or drop a file above.'
      : 'Set your ID or name, then open an email with an attachment.';
    list.appendChild(empty);
    return;
  }

  for (const record of results) list.appendChild(resultCard(record));
}

function updateSetupCallout() {
  const needsSetup = !configured(settings);
  $('setupCallout').hidden = !needsSetup;
  $('toolbar').hidden = needsSetup;
  $('termsSummary').textContent = termsSummary(settings);
}

/* ------------------------------- data ---------------------------------- */

async function loadResults() {
  const { results } = await chrome.storage.local.get({ results: [] });
  render(results);
}

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  const usable = files.filter((file) => file.size <= MAX_BYTES);
  if (!usable.length) {
    toast(files.length ? 'File is larger than 25 MB' : 'No files selected');
    return;
  }

  let scanned = 0;
  let lastError = '';
  let needsSetup = false;

  // Send one file at a time so a batch of large files cannot exceed message limits.
  for (let index = 0; index < usable.length; index++) {
    const file = usable[index];
    toast('Scanning ' + (index + 1) + ' of ' + usable.length + '…');
    const response = await send({
      type: 'SCAN_FILES',
      files: [
        {
          name: file.name,
          mime: file.type,
          size: file.size,
          bufferB64: MailDocCodec.bufToBase64(await file.arrayBuffer())
        }
      ]
    });
    if (response.ok) {
      scanned += response.records.length;
    } else if (response.reason === 'unconfigured') {
      needsSetup = true;
      break;
    } else {
      lastError = response.error || 'unknown error';
    }
  }

  if (needsSetup) {
    toast('Add your ID or name in settings first');
  } else if (scanned) {
    toast('Scanned ' + scanned + ' file' + (scanned > 1 ? 's' : ''));
  } else {
    toast('Scan failed: ' + lastError);
  }
}

/* ------------------------------ events --------------------------------- */

$('openSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('setupBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('openBatch').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('batch.html') });
});

$('reloadTabs').addEventListener('click', async () => {
  const response = await send({ type: 'RELOAD_GMAIL_TABS' });
  $('staleNotice').hidden = true;
  toast(
    response.ok
      ? 'Reloading ' + response.reloaded + ' Gmail tab' + (response.reloaded === 1 ? '' : 's') + '…'
      : 'Could not reload the Gmail tab'
  );
});

async function checkContentVersion() {
  const response = await send({ type: 'CHECK_CONTENT' });
  const stale = response.ok && response.tabs > 0 && response.responded < response.tabs;
  $('staleNotice').hidden = !stale;
}

$('rescan').addEventListener('click', async () => {
  const response = await send({ type: 'RESCAN' });
  if (response.ok) {
    toast('Re-scanning ' + response.tabs + ' Gmail tab' + (response.tabs === 1 ? '' : 's') + '…');
  } else {
    toast('Could not reach a Gmail tab');
  }
});

$('clear').addEventListener('click', async () => {
  await send({ type: 'CLEAR_RESULTS' });
  toast('Cleared');
});

const dropzone = $('dropzone');
const picker = $('filePicker');

dropzone.addEventListener('click', () => picker.click());
dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    picker.click();
  }
});

picker.addEventListener('change', () => {
  handleFiles(picker.files);
  picker.value = '';
});

for (const type of ['dragenter', 'dragover']) {
  dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    dropzone.classList.add('dragover');
  });
}
for (const type of ['dragleave', 'drop']) {
  dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    dropzone.classList.remove('dragover');
  });
}
dropzone.addEventListener('drop', (event) => {
  if (event.dataTransfer && event.dataTransfer.files) handleFiles(event.dataTransfer.files);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) {
    settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
    updateSetupCallout();
    loadResults();
  }
  if (changes.results) render(changes.results.newValue || []);
});

/* ------------------------------- init ---------------------------------- */

(async () => {
  const stored = await chrome.storage.local.get({ settings: null });
  settings = { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  $('version').textContent = 'v' + chrome.runtime.getManifest().version;
  updateSetupCallout();
  await loadResults();
  await checkContentVersion();
})();
