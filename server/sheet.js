// Reads an uploaded student list: Excel (.xlsx, first sheet) or CSV, into rows of cell strings.
// No library: an .xlsx file is a ZIP of XML files, and Node's zlib inflates its entries.
const zlib = require('zlib');
const { fail } = require('./security');

// ---------- ZIP (central directory) ----------
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) fail(400, 'This file is not a valid Excel (.xlsx) file. Save it as .xlsx or CSV and try again.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (!/^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(name)) continue;
    total += usize;
    if (usize > 60e6 || total > 120e6) fail(400, 'The Excel file is too large');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    files.set(name, method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: 60e6 }));
  }
  return files;
}

const unxml = (s) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, '&');
const colNo = (ref) => [...ref.replace(/\d+$/, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

function readXlsx(buf) {
  const f = unzip(buf);
  const wb = (f.get('xl/workbook.xml') || '').toString();
  const rels = (f.get('xl/_rels/workbook.xml.rels') || '').toString();
  const firstSheet = wb.match(/<sheet\b[^>]*\br:id="([^"]+)"/) || wb.match(/<sheet\b[^>]*\bid="([^"]+)"/);
  let path = 'xl/worksheets/sheet1.xml';
  if (firstSheet) {
    const rel = rels.match(new RegExp(`<Relationship\\b[^>]*Id="${firstSheet[1]}"[^>]*Target="([^"]+)"`)) || rels.match(new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${firstSheet[1]}"`));
    if (rel) path = rel[1].startsWith('/') ? rel[1].slice(1) : `xl/${rel[1].replace(/^\.\//, '')}`;
  }
  const sheet = f.get(path) || [...f.entries()].find(([k]) => k.startsWith('xl/worksheets/'))?.[1];
  if (!sheet) fail(400, 'No sheet found in the Excel file');
  const shared = [...String(f.get('xl/sharedStrings.xml') || '').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => unxml([...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const rows = [];
  for (const r of sheet.toString().matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1], inner = c[2] || '';
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1];
      const type = (attrs.match(/\bt="([^"]+)"/) || [])[1];
      const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      let val = '';
      if (type === 's') val = shared[+v] ?? '';
      else if (type === 'inlineStr') val = unxml((inner.match(/<is>([\s\S]*?)<\/is>/) || [])[1] || '');
      else if (v !== undefined) {
        val = unxml(v);
        // Whole numbers (application / mobile numbers) can come back as 2.70100001E8: write them out in full.
        if (/^-?\d+(\.\d+)?E\+?\d+$/i.test(val) && Number.isInteger(Number(val))) val = BigInt(Math.round(Number(val))).toString();
      }
      const i = ref ? colNo(ref) : cells.length;
      while (cells.length < i) cells.push('');
      cells[i] = String(val).trim();
    }
    if (cells.some((x) => x)) rows.push(cells);
  }
  return rows;
}

// ---------- CSV (quotes, commas inside quotes, ; or tab separators) ----------
function readCsv(text) {
  text = String(text).replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0];
  const sep = first.includes('\t') ? '\t' : (first.split(';').length > first.split(',').length ? ';' : ',');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"' && !cell.trim()) q = true;
    else if (ch === sep) { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim()); cell = '';
      if (row.some((x) => x)) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell.trim());
  if (row.some((x) => x)) rows.push(row);
  return rows;
}

/** { text } (pasted or CSV) or { file: base64, filename } -> array of rows (arrays of strings). */
function readStudentSheet(body) {
  if (body.file) {
    const name = String(body.filename || '').toLowerCase();
    const buf = Buffer.from(String(body.file), 'base64');
    if (name.endsWith('.xls')) fail(400, 'Old Excel (.xls) files are not supported. In Excel choose File → Save As → Excel Workbook (.xlsx) or CSV, then upload again.');
    if (buf[0] === 0x50 && buf[1] === 0x4b) return readXlsx(buf);
    return readCsv(buf.toString('utf8'));
  }
  return readCsv(body.text || '');
}

module.exports = { readStudentSheet, readXlsx, readCsv };
