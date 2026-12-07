# Mail Attachment ID Finder

A **read-only** Brave/Chromium extension that checks PDF, Word (`.docx`) and Excel
(`.xlsx`) attachments in Gmail for your ID or name. It tells you exactly where a
match was found: the email subject, attachment name, page or sheet, and a short
text snippet.

There are two ways to scan:

1. **Open-email scan** — automatic when you open an email in Gmail. No Google Cloud
   setup required.
2. **Batch scan** — check up to **50 Gmail emails with attachments** in one run,
   using Google's read-only Gmail API. This is optional and needs a one-time OAuth
   setup.

Everything is parsed locally in your browser. Attachment text is never uploaded.

---

## Read-only guarantee

The extension is deliberately limited to read-only operations:

| Permission | Why |
| --- | --- |
| `storage` | Save your ID/name, local scan results, and optional Gmail OAuth settings |
| `offscreen` | Run PDF.js / ZIP parsing and the batch job in a hidden extension page |
| `identity` | Open Google's OAuth consent window for the optional batch mode |
| `https://mail.google.com/*` | Read the Gmail page and fetch attachment bytes for open emails |
| `https://mail-attachment.googleusercontent.com/*` | Retry an attachment download when Gmail redirects it there |
| `https://gmail.googleapis.com/*` | Optional batch scan: list messages and download attachment bytes with GET |
| `https://oauth2.googleapis.com/*` | Optional batch scan: exchange/refresh the OAuth token |

It does **not** use:

- any Gmail write, send, delete, label, archive, or modify API
- any Gmail write OAuth scope — the only Gmail scope is `gmail.readonly`
- `downloads`, `webRequest`, or `<all_urls>`
- any POST/PUT/DELETE request to the Gmail API

The only non-GET requests ever made are OAuth token exchanges to
`https://oauth2.googleapis.com/token`, which are part of signing in to the optional
Gmail API mode. All Gmail data requests are **GET only**. All results stay in
`chrome.storage.local`.

The batch scanner lists messages with Gmail search, reads their metadata and
attachment bytes, and parses them locally. It does not open emails in the Gmail
UI, mark them read/unread, or change them in any way.

---

## Install in Brave

1. Open `brave://extensions`.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked**.
4. Select this folder: `/home/lucifer/brave-mail-scanner`.
5. Pin **Mail Attachment ID Finder** to the toolbar.

The folder must stay where it is after loading (Brave reads it from disk).
If you update the files later, click the **Reload** ↻ button on the extension card
in `brave://extensions`, then reload any open Gmail tab.

---

## Configure your search terms

1. Click the extension icon, then the ⚙ button (or right-click → **Options**).
2. Enter:
   - **Your ID** — searched as an exact piece of text (e.g. `EMP-102938`).
   - **Your full name** — case and spacing differences are ignored.
   - **Extra terms** — optional, comma separated.
3. Click **Save settings**.

If a Gmail tab was already open before you saved, reload it or click
**Re-scan Gmail** in the popup so the content script picks up the new terms.

Changing the search terms clears old scan results, including batch results, so you
never see matches from a previous search.

---

## Open-email scan (no setup)

1. Open an email in Gmail that has attachments.
2. Wait a moment for the badge to update (the badge counts attachments with matches).
3. Click the extension icon to see each result:
   - **Match** — lists every hit with its term, page/sheet location, and snippet.
   - **Clear** — the file was read and the terms were not found.
   - **Error** — the file could not be read (reason shown).
4. If an attachment was missed, click **Re-scan Gmail**.

You can also **drag a file onto the popup** (or click the drop area) to scan a local
PDF/DOCX/XLSX/CSV/TXT without Gmail.

---

## Batch scan up to 50 emails

Batch mode does not depend on the Gmail page. It uses the Gmail API with the
`gmail.readonly` scope, so it can find and scan emails you have not opened.

### One-time Google Cloud setup

1. Open the
   [Gmail API page](https://console.cloud.google.com/apis/library/gmail.googleapis.com)
   and enable the Gmail API for a project.
2. Open the
   [OAuth consent screen](https://console.cloud.google.com/apis/credentials/consent).
   Choose **External**, fill in the required app details, and add **your Gmail
   address as a test user**.
3. Open
   [Credentials](https://console.cloud.google.com/apis/credentials) →
   **Create credentials** → **OAuth client ID** → **Web application**.
4. In the extension's **Settings** page, copy the **Authorized redirect URI**
   shown under *Batch scan*. Paste it into the OAuth client's
   **Authorized redirect URIs**, then save the client.
5. Copy the **Client ID** and **Client secret** into the extension Settings page.
6. Click **Save Gmail setup**, then **Connect Gmail**.
7. Google shows an “unverified app” warning for personal/test apps. Click
   **Advanced** → **Go to …** to continue. Approve the read-only Gmail access.

The redirect URI looks like:

```
https://<extension-id>.chromiumapp.org/
```

It must match exactly. Use **Copy** in Settings rather than retyping it.

### Run a batch scan

1. Click the extension icon → **Batch scan → Open** (or open the batch page from
   Settings).
2. Enter a Gmail search query. Examples:
   - `has:attachment newer_than:30d`
   - `filename:pdf newer_than:90d`
   - `from:hr@company.com has:attachment`
   - `subject:"offer letter" has:attachment`
3. Choose how many emails to scan (1–50). The default is 50.
4. Click **Start scan**.
5. Watch progress, then review:
   - **Matches** — emails and attachments containing your ID/name, with location
     and snippet.
   - **All scanned emails** — expandable list showing match/clear/error/skipped
     status for every email.
6. Click **Open in Gmail** on any result to jump to that message.

`has:attachment` is added automatically if your query does not already include it.
The batch page can be closed while a scan is running; the offscreen worker keeps
going. Reopen the page to see the latest stored progress.

### Batch mode limits

- Maximum **50 emails per run**.
- Maximum **25 attachments per email**; extra attachments are noted and skipped.
- Files larger than **25 MB** are skipped.
- PDF, DOCX, XLSX, CSV, TXT, JSON, XML and MD are scanned. Images, ZIPs and legacy
  `.doc`/`.xls`/`.ppt` files are listed as skipped/unsupported.
- Gmail search decides which emails are selected. If you need only PDFs, add
  `filename:pdf` to the query.
- While the OAuth app is in **Testing**, Google expires refresh tokens after
  **7 days**. If the batch page says Gmail access expired, open Settings and click
  **Connect Gmail** again.
- Publishing an app with the restricted `gmail.readonly` scope to general users
  requires Google verification. For personal use, keep the app in Testing and add
  only your own account as a test user.

---

## Supported formats

| Format | Support |
| --- | --- |
| PDF (text-based) | Yes, page by page |
| DOCX (Word 2007+) | Yes, body / headers / footers / notes |
| XLSX (Excel 2007+) | Yes, every sheet, sheet names reported |
| CSV / TXT / JSON / XML / MD | Yes |
| Legacy `.doc`, `.xls`, `.ppt` | No — shows a clear error/skip reason |
| Scanned / image-only PDF | No extractable text — shows a warning |
| Password-protected PDF | Error with the reason |

---

## How matching works

- **ID** is matched as a case-insensitive substring, so `EMP-102938` is found inside
  a longer line of text.
- **Name** is matched ignoring case and extra spaces/newlines. If enabled, the
  reversed form `Last, First` is also searched.
- PDF results are reported per page (`Page 3`), spreadsheets per sheet
  (`Sheet: Employees`), and Word documents per part (`Document`, `Header 1`, ...).
- A snippet of up to ~140 characters around the first hit is shown.
- Batch mode keeps up to 10 hits per attachment in storage and tells you when more
  hits were found.

---

## Limitations

- The open-email scanner only sees emails you open. Gmail does not expose unopened
  thread attachments to a content script; batch mode exists for that case.
- Batch mode requires the optional Google Cloud OAuth setup described above.
- Gmail's HTML changes from time to time. If open-email attachments stop being
  detected, the drag-and-drop scanner still works, and the selector can be updated
  in `content.js`.
- Image-only PDFs and legacy Office formats cannot be text-searched.
- Only the first hit per term per page/sheet is kept for the snippet (the match
  itself is still reported).
- Gmail API rate limits can slow a batch run. The scanner retries 429/5xx responses
  with backoff automatically.

---

## Troubleshooting

**Batch page says “Gmail API setup is not saved yet”**
Open Settings and add the OAuth Client ID and Client secret, then click **Save Gmail
setup**.

**“Gmail is not connected” / “Connect Gmail”**
Click **Connect Gmail** in Settings and finish the Google consent window. Make sure
your Gmail address is listed as a test user while the OAuth app is in Testing.

**“Gmail access expired or was revoked”**
In Testing mode, refresh tokens expire after 7 days. Click **Connect Gmail** in
Settings again. If you changed the OAuth client ID/secret, saving the new values
clears the old token automatically.

**“The redirect URI does not match Google Cloud”**
Copy the exact URI from Settings into the OAuth client's **Authorized redirect
URIs**. It must include the trailing slash and use the extension's actual ID.

**“Google hasn’t verified this app”**
This is expected for a personal OAuth app. Click **Advanced** → **Go to …** and
approve the read-only scope.

**“Could not download this attachment from Gmail” / “Failed to fetch” (open-email
scan)**
This usually means Gmail redirected the download to another Google host, or the
request was blocked. Office files are fetched through the extension's background
worker first (which has permission for the redirect), with the page fetch as a
fallback. If you still see this:

1. On `brave://extensions`, open **Details** for the extension and make sure
   **Site access** is **On all sites** (or at least includes both
   `mail.google.com` and `mail-attachment.googleusercontent.com`).
2. Reload the Gmail tab, then click **Re-scan Gmail**.
3. If you use Brave Shields, lower them for `mail.google.com` and try again.
   Corporate/school networks can also block `mail-attachment.googleusercontent.com`.
4. The popup footer shows the running version (should be **v1.1.0** or newer).
   If it shows an older version, click the **Reload ↻** button on the extension
   card and reload Gmail.

As a guaranteed fallback, drag the file from your Downloads folder onto the
extension popup — that path does not depend on Gmail's download URL.

**“Gmail returned HTTP 404”**
Gmail can reject a modified attachment URL. The extension uses Gmail's original
attachment link first (usually `disp=safe`) and then retries the download/preview
variants. If it still appears, open the attachment once in Gmail, then click
**Re-scan Gmail**, or drag the `.xlsx` from Downloads onto the popup.

**XLSX/DOCX shows “Error”**
The card's type badge tells you which kind of problem it is:

- **html** — Gmail served a web page, not the file. Open or download the attachment
  once in Gmail, then click **Re-scan Gmail**.
- **legacy-office** — it is an old `.xls`/`.doc` file (even if it was renamed to
  `.xlsx`). Ask for or re-save it as `.xlsx`/`.docx`.
- **xlsx / docx** with “corrupted, incomplete, or password-protected” — the file
  itself cannot be read. If it is password-protected, remove the password first.
- **unknown** — the download's filename/extension was missing or unrecognised.
  Drag the file onto the popup to scan it directly and see the precise error.

**“Gmail returned a web page instead of the file bytes”**
Open the attachment once (preview it), then click **Re-scan Gmail**.

**No attachment detected**
Scroll the email so Gmail renders the attachment chip, then re-scan. Some emails
show attachments only after expanding the message.

**Popup says “Add your ID or name”**
Open Settings and save at least one term.

**Badge is empty**
No scanned attachment contains a match. The badge counts matches from open-email,
local, and batch scans.

**Batch scan seems stuck**
If the batch page shows “No progress has been reported for 2 minutes”, the
offscreen worker was probably interrupted (for example by reloading the extension).
Click **Clear results** and start again.

**Multiple Gmail accounts**
The open-email scanner supports `mail.google.com/mail/u/0`, `/u/1`, etc. Batch mode
uses the Google account that approved the OAuth consent window. Gmail links in batch
results use `/mail/u/0/`; if your matching account is a different index, Gmail may
ask you to switch accounts.

---

## Project layout

```
brave-mail-scanner/
├── manifest.json        Manifest V3
├── background.js        Service worker: routing, storage, badge, OAuth tokens
├── content.js           Gmail DOM watcher + read-only attachment fetch
├── offscreen.html/.js   Hidden page that hosts the parsers + batch runner
├── parser.js            PDF/DOCX/XLSX text extraction + matching
├── gmail-batch.js       Gmail API listing/downloading + batch orchestration
├── batch.html/.js/.css  Full-page batch scan UI and report
├── base64.js            ArrayBuffer <-> base64 for message passing
├── popup.html/.js/.css  Results UI + drag-and-drop scanner + batch shortcut
├── options.html/.js     ID/name settings + optional Gmail OAuth setup
├── lib/                 pdf.js, its worker, and JSZip (bundled locally)
└── icons/               Toolbar icons
```

The libraries are bundled locally (no CDN at runtime), so the extension works
offline and is not affected by remote code policies.
