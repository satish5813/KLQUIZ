// Offline question papers and answer keys as Word (.docx) files, laid out like the KL printed papers
// (KL MAT 2027 SET 4C): a three-column header (KL logos | exam, programmes, duration and marks | SET NO box), one
// centred, underlined heading per section, numbered questions "Q1." with options (A)–(D) in a 2 × 2 grid (one per
// line when long), Calibri 10 pt on Letter paper, and "Page X of Y" with the set number in the footer.
// Formulas become real Word equations (see omml.js); diagrams and chemical structures are pictures.
const fs = require('fs');
const path = require('path');
const { zip } = require('./xlsx');
const { latexToOmml, xmlEsc } = require('./omml');

const NAVY = '1A365D';
const TEXT_W = 10080; // Letter 12240 − left 1440 − right 720 (twentieths of a point)
const EMU_PER_PX = 9525; // at 96 px per inch
const LETTERS = 'ABCD';

// ---------- images ----------
function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}
const IMG_DIR = path.join(__dirname, '..', 'public', 'img');
function logo(file) {
  const p = path.join(IMG_DIR, file);
  if (!fs.existsSync(p)) return null;
  const png = fs.readFileSync(p);
  const sz = pngSize(png);
  return sz ? { png, ...sz } : null;
}

class Doc {
  constructor() { this.media = []; this.nextId = 1; }

  // Inline picture of width × height px (96 dpi), scaled down to fit maxW px.
  picture(img, widthPx, heightPx, maxW = 640) {
    if (!img || !img.png) return '';
    let w = widthPx || img.w, h = heightPx || img.h;
    if (w > maxW) { h = Math.round((h * maxW) / w); w = maxW; }
    const n = this.media.length + 1;
    this.media.push(img.png);
    const id = this.nextId++;
    const cx = Math.round(w * EMU_PER_PX), cy = Math.round(h * EMU_PER_PX);
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>`
      + `<wp:docPr id="${id}" name="Picture ${id}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>`
      + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>'
      + `<pic:nvPicPr><pic:cNvPr id="${id}" name="image${n}.png"/><pic:cNvPicPr/></pic:nvPicPr>`
      + `<pic:blipFill><a:blip r:embed="rIdImg${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
      + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
      + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  }
}

// ---------- text ----------
const rpr = ({ b, i, sz = 20, color } = {}) => `<w:rPr>${b ? '<w:b/><w:bCs/>' : ''}${i ? '<w:i/><w:iCs/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>`;
function textRuns(s, fmt = {}) {
  return String(s).split('\n').map((line, k) => {
    const t = line ? `<w:t xml:space="preserve">${xmlEsc(line)}</w:t>` : '';
    return `<w:r>${rpr(fmt)}${k ? '<w:br/>' : ''}${t}</w:r>`;
  }).join('');
}
// *phrase* italic, **phrase** bold (as in the question bank).
const EMPH_RE = /\*\*(\S(?:[^*\n]*?\S)?)\*\*|\*(\S(?:[^*\n]*?\S)?)\*/g;
function emphRuns(s, fmt) {
  let out = '', last = 0, m;
  EMPH_RE.lastIndex = 0;
  while ((m = EMPH_RE.exec(s))) {
    if (m.index > last) out += textRuns(s.slice(last, m.index), fmt);
    out += m[1] !== undefined ? textRuns(m[1], { ...fmt, b: true }) : textRuns(m[2], { ...fmt, i: true });
    last = EMPH_RE.lastIndex;
  }
  return out + (last < s.length ? textRuns(s.slice(last), fmt) : '');
}
// Question text with $…$ / $$…$$ formulas → Word runs and equations. A formula Word cannot take stays as text.
const MATH_RE = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
function rich(s, fmt = {}) {
  s = String(s ?? '');
  let out = '', last = 0, m;
  MATH_RE.lastIndex = 0;
  while ((m = MATH_RE.exec(s))) {
    if (m.index > last) out += emphRuns(s.slice(last, m.index), fmt);
    const display = m[1] !== undefined;
    out += latexToOmml(display ? m[1] : m[2], display) || textRuns(m[0], fmt);
    last = MATH_RE.lastIndex;
  }
  return out + (last < s.length ? emphRuns(s.slice(last), fmt) : '');
}
// Word squeezes fractions, integrals and limits inside a line of text. A formula that is a whole option, or that ends
// the question ("Evaluate: $…$"), is set as a display equation (full size) instead.
const BIG_MATH = /\\(d?frac|int|iint|oint|sum|prod|lim|sqrt|begin|binom|dbinom)/;
const SOLE_MATH = /^\s*\$\$?([^$]+?)\$?\$\s*$/;
function displayMath(tex, jc = 'left') {
  const o = latexToOmml(tex, true);
  return o ? o.replace('<m:jc m:val="center"/>', `<m:jc m:val="${jc}"/>`) : null;
}
// Question text: [body xml, trailing display formula paragraph content or null].
function questionParts(text) {
  const s = String(text ?? '');
  const m = /\$\$?([^$]+?)\$?\$\s*[.:]?\s*$/.exec(s);
  if (!m || !BIG_MATH.test(m[1])) return [rich(s), null];
  const before = s.slice(0, m.index).trim();
  const disp = displayMath(m[1], 'center');
  if (!disp || !before) return [rich(s), null];
  return [rich(before), disp];
}
// Rough printed length of a text (formulas count less than their LaTeX).
const plainLen = (s) => String(s ?? '').replace(MATH_RE, (x, a, b) => (a || b || '').replace(/\\[a-zA-Z]+|[{}^_\\]/g, '')).length;

function para(inner, { jc, keepNext, before = 0, after = 0, line = 276, border, ind, keepLines, newPage } = {}) {
  const ppr = `${keepNext ? '<w:keepNext/>' : ''}${keepLines ? '<w:keepLines/>' : ''}${newPage ? '<w:pageBreakBefore/>' : ''}`
    + (border ? `<w:pBdr><w:bottom w:val="single" w:sz="10" w:space="4" w:color="${NAVY}"/></w:pBdr>` : '')
    + `<w:spacing w:before="${before}" w:after="${after}" w:line="${line}" w:lineRule="auto"/>`
    + (ind ? `<w:ind w:left="${ind.left || 0}" w:hanging="${ind.hanging || 0}"/>` : '')
    + (jc ? `<w:jc w:val="${jc}"/>` : '');
  return `<w:p><w:pPr>${ppr}</w:pPr>${inner}</w:p>`;
}
const cellMar = (t, l, b, r) => `<w:tcMar><w:top w:w="${t}" w:type="dxa"/><w:left w:w="${l}" w:type="dxa"/><w:bottom w:w="${b}" w:type="dxa"/><w:right w:w="${r}" w:type="dxa"/></w:tcMar>`;
const box = (sz = 8, color = NAVY) => `<w:tcBorders>${['top', 'left', 'bottom', 'right'].map((s) => `<w:${s} w:val="single" w:sz="${sz}" w:space="0" w:color="${color}"/>`).join('')}</w:tcBorders>`;
function cell(w, inner, { borders = '', fill, vAlign = 'center', mar = cellMar(0, 10, 0, 10), span } = {}) {
  return `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${span ? `<w:gridSpan w:val="${span}"/>` : ''}${borders}`
    + `${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''}${mar}<w:vAlign w:val="${vAlign}"/></w:tcPr>${inner}</w:tc>`;
}
function table(widths, rows, { jc = 'center', borders = false } = {}) {
  const tb = borders ? `<w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((s) => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="8A99AD"/>`).join('')}</w:tblBorders>` : '';
  return `<w:tbl><w:tblPr><w:tblW w:w="${widths.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:jc w:val="${jc}"/>${tb}<w:tblLayout w:type="fixed"/>`
    + '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>'
    + `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows.join('')}</w:tbl>`;
}
const row = (cells, { height, cantSplit = true } = {}) => `<w:tr><w:trPr>${cantSplit ? '<w:cantSplit/>' : ''}${height ? `<w:trHeight w:val="${height}"/>` : ''}<w:jc w:val="center"/></w:trPr>${cells.join('')}</w:tr>`;

// ---------- header band ----------
function header(d, s, setNo, { subtitle } = {}) {
  // KL University, Vijayawada (KLEF) logo only.
  const klu = logo('klu-logo.png');
  const logos = klu ? para(d.picture(klu, 96, Math.round((96 * klu.h) / klu.w)), { jc: 'center' }) : para('');
  const code = String(s.exam_code_display || s.exam_code);
  const marks = (s.total_questions * s.marks_correct);
  const lines = [
    textRuns('KL ADMISSIONS ENTRANCE EXAMINATIONS', { b: true, sz: 16, color: NAVY }),
    `<w:r><w:br/></w:r>${textRuns(`${code} – ${s.year}`, { b: true, sz: 32 })}`,
    s.departments ? `<w:r><w:br/></w:r>${textRuns(`For Admission into (${s.departments})`)}` : '',
    `<w:r><w:br/></w:r>${textRuns(`Duration: ${s.duration_min} Minutes   |   Total Questions: ${s.total_questions}   |   Maximum Marks: ${Number.isInteger(marks) ? marks : marks.toFixed(2)}`)}`,
    subtitle ? `<w:r><w:br/></w:r>${textRuns(subtitle, { b: true, color: 'A6192E' })}` : '',
  ].join('');
  const setBox = para(textRuns('SET NO:', { b: true, sz: 18 }) + `<w:r><w:br/></w:r>${textRuns(setNo, { b: true, sz: 40 })}`, { jc: 'center' });
  return table([1448, 7242, 1448], [row([
    cell(1448, logos, { mar: cellMar(0, 0, 0, 0) }),
    cell(7242, para(lines, { jc: 'center' })),
    cell(1448, setBox, { borders: box(12), fill: 'F8FAFC', mar: cellMar(10, 15, 10, 15) }),
  ], { height: 891 })]);
}

function candidateLine() {
  return para(textRuns('Hall Ticket No.: ___________________________      Name of the Candidate: ________________________________'), { before: 200, after: 60 })
    + para(textRuns('Signature of the Candidate: ____________________      Signature of the Invigilator: ________________________'), { before: 120, after: 120 });
}

// Cover summary: one row per section with its question numbers and marks, and the number of pages.
function coverSummary(s, paper) {
  const W = [1400, 4280, 2600, 1800];
  const headRow = row(['Section', 'Subject', 'Question Nos.', 'Marks'].map((h, k) => cell(W[k], para(textRuns(h, { b: true, color: 'FFFFFF' }), { jc: 'center' }), { fill: NAVY })));
  const rows = [headRow];
  s.sections.forEach((sec, si) => {
    const qs = paper.questions.filter((q) => q.section === sec.name);
    if (!qs.length) return;
    rows.push(row([sectionLetter(si), sec.name, `${qs[0].no} – ${qs[qs.length - 1].no}`, String(qs.length * s.marks_correct)]
      .map((t, k) => cell(W[k], para(textRuns(t), { jc: k === 1 ? 'left' : 'center' }), { mar: cellMar(30, 80, 30, 80) }))));
  });
  const total = paper.questions.length * s.marks_correct;
  rows.push(row(['', 'Total', `${paper.questions.length} questions`, String(Number.isInteger(total) ? total : total.toFixed(2))]
    .map((t, k) => cell(W[k], para(textRuns(t, { b: true }), { jc: k === 1 ? 'left' : 'center' }), { fill: 'F2F5F9', mar: cellMar(30, 80, 30, 80) }))));
  return table(W, rows, { borders: true })
    + para(textRuns('This question booklet contains ', { b: true }) + fieldRuns('NUMPAGES', { b: true, sz: 20 })
      + textRuns(' printed pages, including this cover page. Each subject begins on a new page.', { b: true }), { jc: 'center', before: 160, after: 40 })
    + para(textRuns('DO NOT OPEN THIS BOOKLET UNTIL YOU ARE TOLD TO DO SO.', { b: true, color: 'A6192E' }), { jc: 'center', after: 80 });
}

function instructions(s) {
  const marking = `+${s.marks_correct} for each correct answer${s.marks_wrong ? `, ${s.marks_wrong} for each wrong answer` : ', no negative marking'}`;
  const items = String(s.instructions || '').split('\n').map((x) => x.trim()).filter(Boolean)
    .map((x) => x.replace('{total}', s.total_questions).replace('{marks}', marking));
  if (!items.length) return '';
  return para(textRuns('INSTRUCTIONS TO THE CANDIDATE', { b: true }), { jc: 'center', before: 120, after: 60, border: true, keepNext: true })
    + items.map((x, i) => para(textRuns(`${i + 1}.\t${x}`), { ind: { left: 360, hanging: 360 }, after: 20 })).join('');
}

const sectionLetter = (i) => String.fromCharCode(65 + i);
function sectionHead(i, name, from, to, marks, { newPage = false } = {}) {
  return para(textRuns(`SECTION - ${sectionLetter(i)}: ${name.toUpperCase()}`, { b: true })
    + `<w:r>${rpr({ b: true })}<w:br/><w:t xml:space="preserve">(Questions ${from} to ${to} | ${marks} Marks)</w:t></w:r>`,
  { jc: 'center', keepNext: true, border: true, before: newPage ? 0 : 320, after: 120, line: 360, newPage });
}

function optionsBlock(d, q, images) {
  const label = (k) => textRuns(`(${LETTERS[k]}) `);
  // 2 × 2 grid: label cell + content cell, so a formula alone in its cell is set at full (display) size.
  const LW = 460, CW = 5040 - LW;
  // keepNext on the first row's paragraphs keeps rows (A)(B) and (C)(D) on the same page.
  const grid = (content) => {
    const pair = (k) => [cell(LW, para(label(k), { keepNext: k < 2 }), { mar: cellMar(0, 10, 25, 0) }), cell(CW, content(k, k < 2), { mar: cellMar(0, 0, 25, 10) })];
    return table([LW, CW, LW, CW], [row([...pair(0), ...pair(1)]), row([...pair(2), ...pair(3)])]);
  };
  const optContent = (o, keepNext) => {
    // A formula alone in its cell is a display equation in Word either way; set it left-aligned like text.
    const sole = SOLE_MATH.exec(o);
    const disp = sole ? displayMath(sole[1]) : null;
    return para(disp || rich(o), { keepNext });
  };
  if (q.options_format === 'smiles') {
    return grid((k, keepNext) => para(d.picture(images.get(`${q.question_id}:opt${q.option_src[k]}`), 200, 140, 300), { keepNext }));
  }
  const short = q.options.every((o) => plainLen(o) <= 40 && !/\$\$/.test(o));
  if (short) return grid((k, keepNext) => optContent(q.options[k], keepNext));
  return q.options.map((o, k) => para(label(k) + rich(o), { ind: { left: 360, hanging: 360 }, after: 20, keepNext: k < 3, keepLines: true })).join('');
}

function questionBlock(d, q, images) {
  const [body, disp] = questionParts(q.text);
  // A question, its picture and its options always stay together on one page (never split across pages).
  let out = para(textRuns(`Q${q.no}. `) + body, { keepNext: true, keepLines: true, before: 140, after: disp ? 0 : 40, line: 300 });
  if (disp) out += para(disp, { keepNext: true, keepLines: true, after: 60 });
  if (q.diagram) {
    const img = images.get(`${q.question_id}:diagram`);
    if (img) out += para(d.picture(img, img.dw, img.dh, 420), { jc: 'center', keepNext: true, before: 40, after: 20 });
    if (q.diagram.caption) out += para(rich(q.diagram.caption, { i: true, sz: 18 }), { jc: 'center', keepNext: true, after: 40 });
  }
  return out + optionsBlock(d, q, images);
}

// ---------- package ----------
const NS = 'xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" '
  + 'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function fieldRuns(instr, fmt = { sz: 16 }) {
  return `<w:r>${rpr(fmt)}<w:fldChar w:fldCharType="begin"/></w:r><w:r>${rpr(fmt)}<w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r>`
    + `<w:r>${rpr(fmt)}<w:fldChar w:fldCharType="separate"/></w:r><w:r>${rpr(fmt)}<w:t>1</w:t></w:r><w:r>${rpr(fmt)}<w:fldChar w:fldCharType="end"/></w:r>`;
}
// Running header on pages 2 onwards: exam and phase on the left, SET NO on the right.
function headerXml(left, setNo) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:hdr ${NS}><w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="${NAVY}"/></w:pBdr>`
    + `<w:tabs><w:tab w:val="right" w:pos="${TEXT_W}"/></w:tabs><w:spacing w:after="120"/></w:pPr>`
    + `${textRuns(left, { b: true, sz: 16, color: NAVY })}<w:r>${rpr({ sz: 16 })}<w:tab/></w:r>${textRuns(`SET NO: ${setNo}`, { b: true, sz: 16 })}</w:p></w:hdr>`;
}
const EMPTY_HDR = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:hdr ${NS}><w:p/></w:hdr>`;
function footerXml(left, setNo) {
  const fld = (instr) => fieldRuns(instr);
  const tab = `<w:r>${rpr({ sz: 16 })}<w:tab/></w:r>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:ftr ${NS}><w:p><w:pPr><w:pBdr><w:top w:val="single" w:sz="4" w:space="4" w:color="${NAVY}"/></w:pBdr>`
    + `<w:tabs><w:tab w:val="center" w:pos="${TEXT_W / 2}"/><w:tab w:val="right" w:pos="${TEXT_W}"/></w:tabs><w:spacing w:after="0"/></w:pPr>`
    + `${textRuns(left, { sz: 16 })}${tab}<w:r>${rpr({ sz: 16 })}<w:t xml:space="preserve">Page </w:t></w:r>${fld('PAGE')}<w:r>${rpr({ sz: 16 })}<w:t xml:space="preserve"> of </w:t></w:r>${fld('NUMPAGES')}`
    + `${tab}${textRuns(`SET NO: ${setNo}`, { b: true, sz: 16 })}</w:p></w:ftr>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="20"/><w:szCs w:val="20"/><w:lang w:val="en-IN" w:eastAsia="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>`;
const SETTINGS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat><m:mathPr><m:mathFont m:val="Cambria Math"/><m:brkBin m:val="before"/><m:brkBinSub m:val="--"/><m:smallFrac m:val="0"/><m:dispDef/><m:lMargin m:val="0"/><m:rMargin m:val="0"/><m:defJc m:val="centerGroup"/><m:wrapIndent m:val="1440"/><m:intLim m:val="subSup"/><m:naryLim m:val="undOvr"/></m:mathPr></w:settings>`;

function pack(d, bodyXml, footer, title, runningHeader = null) {
  const media = d.media.map((png, i) => [`word/media/image${i + 1}.png`, png]);
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/><Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>${runningHeader ? '<Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/><Relationship Id="rIdHeaderFirst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header2.xml"/>' : ''}${media.map((m, i) => `<Relationship Id="rIdImg${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.png"/>`).join('')}</Relationships>`;
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${NS}><w:body>${bodyXml}`
    + `<w:sectPr>${runningHeader ? '<w:headerReference w:type="default" r:id="rIdHeader"/><w:headerReference w:type="first" r:id="rIdHeaderFirst"/>' : ''}`
    + `<w:footerReference w:type="default" r:id="rIdFooter"/>${runningHeader ? '<w:footerReference w:type="first" r:id="rIdFooter"/>' : ''}<w:pgSz w:w="12240" w:h="15840"/>`
    + '<w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="1440" w:header="432" w:footer="432" w:gutter="0"/><w:cols w:space="720"/>'
    + `${runningHeader ? '<w:titlePg/>' : ''}</w:sectPr></w:body></w:document>`;
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return zip([
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>${runningHeader ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/header2.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' : ''}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`],
    ['docProps/core.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEsc(title)}</dc:title><dc:creator>KL Admissions</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`],
    ['docProps/app.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>KL Entrance Exam Portal</Application></Properties>`],
    ['word/document.xml', document],
    ['word/styles.xml', STYLES],
    ['word/settings.xml', SETTINGS],
    ['word/footer1.xml', footer],
    ...(runningHeader ? [['word/header1.xml', runningHeader], ['word/header2.xml', EMPTY_HDR]] : []),
    ['word/_rels/document.xml.rels', rels],
    ...media,
  ]);
}

const setNoOf = (phase, setCode) => `${phase}${setCode}`;

/** Question paper of one set. images: Map `${qid}:diagram` / `${qid}:opt${k}` → { png, w, h, dw, dh }. */
function questionPaper(series, phase, paper, images = new Map()) {
  const d = new Doc();
  const setNo = setNoOf(phase, paper.set_code);
  // Page 1 is the cover (header, candidate details, sections, instructions); every subject starts on a new page.
  let body = header(d, series, setNo) + candidateLine() + coverSummary(series, paper) + instructions(series);
  let i = 0;
  series.sections.forEach((sec, si) => {
    const qs = paper.questions.filter((q) => q.section === sec.name);
    if (!qs.length) return;
    body += sectionHead(si, sec.name, qs[0].no, qs[qs.length - 1].no, qs.length * series.marks_correct, { newPage: true });
    for (const q of qs) { body += questionBlock(d, q, images); i++; }
  });
  body += para(textRuns('*** END OF THE QUESTION PAPER ***', { b: true }), { jc: 'center', before: 360 });
  // Instruction 6 says rough work goes only in the space provided: a last page kept blank for it.
  body += para(textRuns('SPACE FOR ROUGH WORK', { b: true }), { jc: 'center', border: true, after: 120, line: 360, newPage: true });
  const code = series.exam_code_display || series.exam_code;
  return pack(d, body, footerXml(`${code} – ${series.year} · Phase ${phase}`, setNo), `${code} ${series.year} Phase ${phase} Set ${setNo}`,
    headerXml(`${code} – ${series.year} · Phase ${phase} · Question Paper`, setNo));
}

/** Answer key of one set: Q.No → correct option, per section, five questions to a row. */
function answerKey(series, phase, paper) {
  const d = new Doc();
  const setNo = setNoOf(phase, paper.set_code);
  let body = header(d, series, setNo, { subtitle: 'ANSWER KEY — CONFIDENTIAL' });
  body += para(textRuns(`Answer key for Question Paper SET NO: ${setNo} (Phase ${phase}, Set ${paper.set_code}). Use only with this set.`, { i: true }), { jc: 'center', before: 160, after: 80 });
  const PER_ROW = 5;
  const w = Math.floor(TEXT_W / (PER_ROW * 2));
  series.sections.forEach((sec, si) => {
    const qs = paper.questions.filter((q) => q.section === sec.name);
    if (!qs.length) return;
    body += sectionHead(si, sec.name, qs[0].no, qs[qs.length - 1].no, qs.length * series.marks_correct);
    const rows = [row(Array.from({ length: PER_ROW }, () => [
      cell(w, para(textRuns('Q.No', { b: true, color: 'FFFFFF' }), { jc: 'center' }), { fill: NAVY }),
      cell(w, para(textRuns('Key', { b: true, color: 'FFFFFF' }), { jc: 'center' }), { fill: NAVY }),
    ]).flat())];
    for (let k = 0; k < qs.length; k += PER_ROW) {
      rows.push(row(Array.from({ length: PER_ROW }, (x, j) => {
        const q = qs[k + j];
        return [cell(w, para(textRuns(q ? String(q.no) : ''), { jc: 'center' }), { fill: 'F8FAFC' }),
          cell(w, para(textRuns(q ? q.answer : '', { b: true, sz: 22 }), { jc: 'center' }))];
      }).flat()));
    }
    body += table(Array(PER_ROW * 2).fill(w), rows, { borders: true });
  });
  const counts = LETTERS.split('').map((L) => `${L}: ${paper.questions.filter((q) => q.answer === L).length}`).join('   ');
  body += para(textRuns(`Answers per option — ${counts}   (total ${paper.questions.length})`, { sz: 18, color: '555555' }), { jc: 'center', before: 240 });
  body += para(textRuns('*** END OF ANSWER KEY ***', { b: true }), { jc: 'center', before: 240 });
  const code = series.exam_code_display || series.exam_code;
  return pack(d, body, footerXml(`${code} – ${series.year} · Phase ${phase} · Answer key`, setNo), `${code} ${series.year} Phase ${phase} Set ${setNo} Answer Key`);
}

module.exports = { questionPaper, answerKey, pngSize, setNoOf };
