/*
 * Local-only document text extraction + matching.
 * Loaded inside offscreen.html, which provides DOMParser and Worker support.
 */
(function () {
  'use strict';

  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdf.worker.min.js');
  pdfjsLib.GlobalWorkerOptions.verbosity = 0;

  function fail(message, detectedType) {
    const error = new Error(message);
    error.detectedType = detectedType || 'unknown';
    throw error;
  }

  function parseXml(xml) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) {
      throw new Error('Malformed document XML');
    }
    return doc;
  }

  /** Collect text from an XML element, preserving tabs/breaks. */
  function textOf(el) {
    let out = '';
    for (const node of el.childNodes) {
      if (node.nodeType === 3) {
        out += node.nodeValue;
      } else if (node.nodeType === 1) {
        if (node.localName === 'tab') out += '\t';
        else if (node.localName === 'br') out += '\n';
        else out += textOf(node);
      }
    }
    return out;
  }

  function cleanText(text) {
    return String(text)
      .normalize('NFKC')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/\u00ad/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* ------------------------------- PDF ---------------------------------- */

  async function extractPdf(buffer) {
    const task = pdfjsLib.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: true
    });
    const pdf = await task.promise;
    const sections = [];
    try {
      for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
        const page = await pdf.getPage(pageNo);
        const content = await page.getTextContent();
        const text = content.items
          .map((item) => (typeof item.str === 'string' ? item.str : ''))
          .join(' ');
        sections.push({ label: 'Page ' + pageNo, text: cleanText(text) });
        page.cleanup();
      }
    } finally {
      await pdf.destroy();
    }
    return sections;
  }

  /* ---------------------------- DOCX / XLSX ------------------------------ */

  function docxPartLabel(path) {
    const file = path.split('/').pop().replace(/\.xml$/i, '');
    const match = file.match(/^(document|header|footer|footnotes|endnotes)(\d*)$/i);
    if (!match) return file;
    const names = {
      document: 'Document',
      header: 'Header',
      footer: 'Footer',
      footnotes: 'Footnotes',
      endnotes: 'Endnotes'
    };
    return names[match[1].toLowerCase()] + (match[2] ? ' ' + match[2] : '');
  }

  function xmlToParagraphText(xml) {
    const doc = parseXml(xml);
    let out = '';
    function walk(node) {
      if (node.nodeType === 3) {
        out += node.nodeValue;
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.localName;
      if (tag === 'p' || tag === 'tr') out += '\n';
      if (tag === 'tab') out += '\t';
      if (tag === 'br') out += '\n';
      for (const child of node.childNodes) walk(child);
      if (tag === 'p') out += '\n';
    }
    walk(doc.documentElement);
    return cleanText(out);
  }

  async function extractDocx(buffer) {
    let zip;
    try {
      zip = await JSZip.loadAsync(buffer);
    } catch (error) {
      fail(
        isProbablyEncryptedZip(error)
          ? 'This Word file is password-protected, so its text cannot be read.'
          : 'Could not read this .docx file. It may be corrupted, incomplete, or not a real Word document.',
        'docx'
      );
    }
    const paths = Object.keys(zip.files).filter((p) =>
      /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/i.test(p)
    );
    if (!paths.length) throw new Error('No Word document content found');
    const sections = [];
    for (const path of paths.sort()) {
      const xml = await zip.files[path].async('string');
      sections.push({ label: docxPartLabel(path), text: xmlToParagraphText(xml) });
    }
    return sections;
  }

  function naturalCompare(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  }

  async function extractXlsx(buffer) {
    let zip;
    try {
      zip = await JSZip.loadAsync(buffer);
    } catch (error) {
      fail(
        isProbablyEncryptedZip(error)
          ? 'This Excel file is password-protected, so its text cannot be read.'
          : 'Could not read this .xlsx file. It may be corrupted, incomplete, or not a real Excel workbook.',
        'xlsx'
      );
    }

    let shared = [];
    const sharedFile = zip.file('xl/sharedStrings.xml');
    if (sharedFile) {
      const doc = parseXml(await sharedFile.async('string'));
      shared = Array.from(doc.getElementsByTagName('si')).map(textOf);
    }

    const sheetNames = {};
    try {
      const workbook = parseXml(await zip.file('xl/workbook.xml').async('string'));
      const rels = parseXml(await zip.file('xl/_rels/workbook.xml.rels').async('string'));
      const relMap = {};
      for (const rel of rels.getElementsByTagName('Relationship')) {
        relMap[rel.getAttribute('Id')] = rel.getAttribute('Target');
      }
      for (const sheet of workbook.getElementsByTagName('sheet')) {
        const target = (relMap[sheet.getAttribute('r:id')] || '')
          .replace(/^\//, '')
          .replace(/^xl\//, '');
        if (target) sheetNames[target] = sheet.getAttribute('name') || target;
      }
    } catch (_) {
      /* Names are cosmetic; fall back to file names below. */
    }

    const paths = Object.keys(zip.files)
      .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
      .sort(naturalCompare);
    if (!paths.length) throw new Error('No worksheets found');

    const sections = [];
    for (const path of paths) {
      const relTarget = path.replace(/^xl\//, '');
      const label = sheetNames[relTarget] || path.split('/').pop().replace(/\.xml$/i, '');
      const doc = parseXml(await zip.files[path].async('string'));
      let text = '';
      for (const row of doc.getElementsByTagName('row')) {
        const cells = [];
        for (const cell of row.getElementsByTagName('c')) {
          const type = cell.getAttribute('t') || '';
          let value = '';
          if (type === 'inlineStr') {
            value = textOf(cell);
          } else {
            const v = cell.getElementsByTagName('v')[0];
            value = v ? v.textContent : '';
            if (type === 's') value = shared[parseInt(value, 10)] || '';
            else if (type === 'b') value = value === '1' ? 'TRUE' : 'FALSE';
          }
          cells.push(value);
        }
        text += cells.join('\t') + '\n';
      }
      sections.push({ label: 'Sheet: ' + label, text: cleanText(text) });
    }
    return sections;
  }

  /* ---------------------------- Plain text ------------------------------- */

  async function extractText(buffer) {
    const bytes = new Uint8Array(buffer);
    let encoding = 'utf-8';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
    let text = new TextDecoder(encoding).decode(bytes);
    if (/\u0000/.test(text.slice(0, 256))) {
      text = new TextDecoder('utf-16le').decode(bytes);
    }
    return [{ label: '', text: cleanText(text) }];
  }

  /* --------------------------- Type detection ---------------------------- */

  function sniffType(buffer, filename, mime) {
    const name = (filename || '').toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    const type = (mime || '').toLowerCase();

    const head = new Uint8Array(buffer, 0, Math.min(512, buffer.byteLength));

    // OLE2 compound file: legacy .doc/.xls/.ppt, even if renamed.
    const isOle =
      head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0 &&
      head[4] === 0xa1 && head[5] === 0xb1 && head[6] === 0x1a && head[7] === 0xe1;
    if (isOle) return 'legacy-office';

    if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) return 'pdf';

    // Some Gmail "downloads" are HTML login/interstitial pages. If the name or
    // MIME type claims a document but the bytes are HTML, treat it as HTML.
    const headText = String.fromCharCode.apply(null, head).toLowerCase();
    const looksHtml = headText.startsWith('<!doct') || headText.startsWith('<html');
    const wantsDocument =
      ['pdf', 'docx', 'doc', 'xlsx', 'xls'].includes(ext) ||
      /pdf|word|excel|spreadsheet|officedocument|ms-/.test(type);
    if (looksHtml && wantsDocument) return 'html';

    if (ext === 'pdf' || type.includes('pdf')) return 'pdf';
    if (['docx', 'docm'].includes(ext) || type.includes('wordprocessingml')) return 'docx';
    if (['xlsx', 'xlsm'].includes(ext) || type.includes('spreadsheetml')) return 'xlsx';
    if (['csv', 'txt', 'log', 'json', 'xml', 'md'].includes(ext) || type.startsWith('text/')) return 'text';

    if (head[0] === 0x50 && head[1] === 0x4b) return 'zip';
    return 'unknown';
  }

  function byteString(buffer, start, length) {
    const bytes = new Uint8Array(buffer, start, Math.min(length, buffer.byteLength - start));
    return String.fromCharCode.apply(null, bytes).toLowerCase();
  }

  function isProbablyEncryptedZip(error) {
    const message = String((error && error.message) || error || '').toLowerCase();
    return message.includes('encrypt') || message.includes('password');
  }

  async function resolveZipType(buffer) {
    let zip;
    try {
      zip = await JSZip.loadAsync(buffer);
    } catch (error) {
      if (isProbablyEncryptedZip(error)) {
        fail('This file is password-protected or encrypted, so its text cannot be read.', 'zip');
      }
      fail('Could not read this file as a ZIP/Office document. The download may be incomplete or corrupted.', 'zip');
    }
    if (zip.file('word/document.xml')) return 'docx';
    if (zip.file('xl/workbook.xml')) return 'xlsx';
    if (zip.file('ppt/presentation.xml')) fail('PowerPoint files are not supported yet.', 'pptx');
    if (zip.file('mimetype')) {
      try {
        const mime = await zip.file('mimetype').async('string');
        if (/spreadsheet/i.test(mime)) return 'ods-unsupported';
        if (/text/i.test(mime)) return 'odt-unsupported';
      } catch (_) {}
    }
    return 'unknown-zip';
  }

  async function extract(buffer, filename, mime) {
    const initialType = sniffType(buffer, filename, mime);
    let type = initialType;
    try {
      if (type === 'zip') type = await resolveZipType(buffer);

      if (type === 'pdf') return { type, sections: await extractPdf(buffer) };
      if (type === 'docx') return { type, sections: await extractDocx(buffer) };
      if (type === 'xlsx') return { type, sections: await extractXlsx(buffer) };
      if (type === 'text') return { type, sections: await extractText(buffer) };

      if (type === 'ods-unsupported' || type === 'odt-unsupported') {
        fail('OpenDocument files (.odt/.ods) are not supported yet. Please use .docx or .xlsx.', type);
      }

      if (type === 'legacy-office') {
        fail(
          'This is an old-format Office file (.doc/.xls/.ppt). Ask for a .docx or .xlsx version, or re-save it in Excel/Word as the newer format.',
          'legacy-office'
        );
      }

      if (type === 'html') {
        fail(
          'Received an HTML page instead of the file. Open or download this attachment once in Gmail, then click Re-scan.',
          'html'
        );
      }

      const legacy = /\.(doc|xls|ppt)$/i.test(filename || '');
      if (legacy) {
        fail('Legacy Office format is not supported. Ask for a .docx or .xlsx version.', 'legacy-office');
      }

      const head = byteString(buffer, 0, 512);
      if (head.includes('<!doctype html') || head.includes('<html') || head.includes('<head')) {
        fail(
          'Received an HTML page instead of the file. Gmail may require you to open/download the attachment manually once, or the session needs refreshing.',
          'html'
        );
      }

      if (type === 'unknown-zip') {
        fail('This ZIP file does not look like a supported Word/Excel document.', 'zip');
      }

      fail('Unsupported file type. Supported: PDF, DOCX, XLSX, CSV/TXT.', 'unknown');
    } catch (error) {
      if (error && !error.detectedType) {
        const fallback = type && type !== 'zip' ? type : initialType;
        error.detectedType = fallback || 'unknown';
      }
      throw error;
    }
  }

  /* ------------------------------ Matching ------------------------------- */

  function escapeToken(token) {
    return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function matcher(needle) {
    const tokens = String(needle || '').trim().split(/\s+/).filter(Boolean).map(escapeToken);
    if (!tokens.length) return null;
    return new RegExp(tokens.join('\\s+'), 'i');
  }

  function makeSnippet(text, index, length) {
    const from = Math.max(0, index - 70);
    const to = Math.min(text.length, index + length + 70);
    let out = text.slice(from, to).replace(/\s+/g, ' ').trim();
    if (from > 0) out = '…' + out;
    if (to < text.length) out += '…';
    return out;
  }

  function buildTerms(settings) {
    const terms = [];
    if (settings.id) terms.push({ label: 'ID', value: settings.id });
    if (settings.name) {
      terms.push({ label: 'Name', value: settings.name });
      if (settings.alternateNameOrder !== false) {
        const parts = settings.name.trim().split(/\s+/).filter(Boolean);
        if (parts.length > 1) {
          terms.push({
            label: 'Name (reversed)',
            value: parts[parts.length - 1] + ', ' + parts.slice(0, -1).join(' ')
          });
        }
      }
    }
    (settings.extraTerms || []).forEach((term, i) => {
      terms.push({ label: 'Extra ' + (i + 1), value: term });
    });
    return terms;
  }

  function matchSections(sections, settings) {
    const terms = buildTerms(settings);
    const hits = [];
    const seen = new Set();
    for (const section of sections) {
      for (const term of terms) {
        const re = matcher(term.value);
        if (!re) continue;
        const found = re.exec(section.text || '');
        if (!found) continue;
        const key = term.label + '|' + term.value + '|' + section.label;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          term: term.label,
          value: String(term.value).trim(),
          location: section.label || '',
          snippet: makeSnippet(section.text, found.index, found[0].length)
        });
      }
    }
    return hits;
  }

  async function scan(buffer, filename, mime, settings) {
    const result = await extract(buffer, filename, mime);
    const hits = matchSections(result.sections, settings);
    return {
      type: result.type,
      hits,
      sections: result.sections.length,
      textLength: result.sections.reduce((sum, s) => sum + (s.text || '').length, 0)
    };
  }

  window.MailDocParser = { scan, extract, matchSections };
})();
