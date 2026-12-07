// LaTeX (as written in the question bank, $…$ / $$…$$, with mhchem \ce{…}) to Word equations (OMML), so printed
// papers carry real, editable Word equations rather than pictures or raw LaTeX. KaTeX parses the LaTeX and writes
// MathML; the MathML tree is then mapped onto the matching OMML structures (fraction, radical, scripts, accents,
// limits, matrices, stretchy brackets).
const katex = require('katex');
require('katex/contrib/mhchem');

const xmlEsc = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------- a small XML reader for KaTeX's MathML ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unEnt = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENT[e] ?? m;
});
function parseXml(xml) {
  const root = { tag: '#root', attrs: {}, children: [] };
  const stack = [root];
  const re = /<(\/?)([\w:-]+)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) { top.children.push({ tag: '#text', text: unEnt(m[5]) }); continue; }
    if (m[1]) { if (stack.length > 1) stack.pop(); continue; }
    const attrs = {};
    m[3].replace(/([\w:-]+)="([^"]*)"/g, (x, k, val) => { attrs[k] = unEnt(val); });
    const node = { tag: m[2], attrs, children: [] };
    top.children.push(node);
    if (!m[4]) stack.push(node);
  }
  return root;
}
const textOf = (n) => (n.tag === '#text' ? n.text : n.children.map(textOf).join(''));
const kids = (n) => n.children.filter((c) => c.tag !== '#text' || c.text.trim() !== '');

// ---------- OMML writers ----------
const RPR = '<w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr>';
function run(text, { plain = false, bold = false, nor = false } = {}) {
  text = String(text || '').replace(/[⁡-⁤​]/g, ''); // invisible function-application / times / zero-width
  if (!text) return '';
  const sty = bold ? (plain ? 'b' : 'bi') : plain ? 'p' : '';
  const mrpr = nor ? '<m:rPr><m:nor/></m:rPr>' : sty ? `<m:rPr><m:sty m:val="${sty}"/></m:rPr>` : '';
  return `<m:r>${mrpr}${RPR}<m:t xml:space="preserve">${xmlEsc(text)}</m:t></m:r>`;
}
const wrap = (tag, inner) => `<m:${tag}>${inner || ''}</m:${tag}>`;
const ctrl = '<m:ctrlPr>' + RPR + '</m:ctrlPr>';

const NARY = new Set(['∫', '∬', '∭', '∮', '∑', '∏', '∐', '⋃', '⋂']);
// A large operator, alone or carrying limits: { chr, sub, sup } (limits as MathML nodes), else null.
function naryOf(n) {
  const isOp = (x) => x && x.tag === 'mo' && NARY.has(textOf(x).trim());
  if (isOp(n)) return { chr: textOf(n).trim() };
  const k = kids(n);
  if (!isOp(k[0])) return null;
  const chr = textOf(k[0]).trim();
  if (n.tag === 'msub' || n.tag === 'munder') return { chr, sub: k[1] };
  if (n.tag === 'msup' || n.tag === 'mover') return { chr, sup: k[1] };
  if (n.tag === 'msubsup' || n.tag === 'munderover') return { chr, sub: k[1], sup: k[2] };
  return null;
}
const ACCENTS = { '→': '⃗', '⃗': '⃗', '^': '̂', 'ˆ': '̂', '~': '̃', '˜': '̃', '˙': '̇', '¨': '̈', 'ˇ': '̌', '´': '́', '`': '̀', '˘': '̆' };
const BARS = new Set(['¯', '‾', '_', '―', '−', '─']);

function conv(n) {
  if (n.tag === '#text') return run(n.text);
  const c = kids(n);
  const a = n.attrs;
  switch (n.tag) {
    case 'annotation': case 'annotation-xml': case 'mphantom': return '';
    case 'mi': {
      const t = textOf(n);
      const variant = a.mathvariant || (t.length > 1 ? 'normal' : 'italic');
      return run(t, { plain: variant === 'normal' || variant === 'bold', bold: /bold/.test(variant) });
    }
    case 'mn': return run(textOf(n), { plain: true, bold: /bold/.test(a.mathvariant || '') });
    case 'mo': return run(textOf(n), { plain: true });
    case 'mtext': case 'ms': return run(textOf(n), { nor: true });
    case 'mspace': {
      const w = parseFloat(a.width || '0');
      return w >= 0.15 ? run(w >= 0.9 ? ' ' : ' ', { plain: true }) : '';
    }
    case 'msup': return wrap('sSup', wrap('sSupPr', ctrl) + wrap('e', conv(c[0])) + wrap('sup', conv(c[1])));
    case 'msub': return wrap('sSub', wrap('sSubPr', ctrl) + wrap('e', conv(c[0])) + wrap('sub', conv(c[1])));
    case 'msubsup': return wrap('sSubSup', wrap('sSubSupPr', ctrl) + wrap('e', conv(c[0])) + wrap('sub', conv(c[1])) + wrap('sup', conv(c[2])));
    case 'mfrac': {
      const noBar = /^0(\.0*)?(px|em|pt)?$/.test(a.linethickness || '');
      return wrap('f', wrap('fPr', (noBar ? '<m:type m:val="noBar"/>' : '') + ctrl) + wrap('num', conv(c[0])) + wrap('den', conv(c[1])));
    }
    case 'msqrt': return wrap('rad', wrap('radPr', '<m:degHide m:val="1"/>' + ctrl) + '<m:deg/>' + wrap('e', c.map(conv).join('')));
    case 'mroot': return wrap('rad', wrap('radPr', ctrl) + wrap('deg', conv(c[1])) + wrap('e', conv(c[0])));
    case 'mover': {
      if (!textOf(c[1]).trim()) return conv(c[0]);
      const over = textOf(c[1]).trim();
      if (c[1].tag === 'mo' && BARS.has(over)) return wrap('bar', wrap('barPr', '<m:pos m:val="top"/>' + ctrl) + wrap('e', conv(c[0])));
      if (c[1].tag === 'mo' && ACCENTS[over] && a.accent !== 'false') {
        return wrap('acc', wrap('accPr', `<m:chr m:val="${ACCENTS[over]}"/>` + ctrl) + wrap('e', conv(c[0])));
      }
      return wrap('limUpp', wrap('limUppPr', ctrl) + wrap('e', conv(c[0])) + wrap('lim', conv(c[1])));
    }
    case 'munder': {
      if (!textOf(c[1]).trim()) return conv(c[0]);
      const under = textOf(c[1]).trim();
      if (c[1].tag === 'mo' && BARS.has(under)) return wrap('bar', wrap('barPr', '<m:pos m:val="bot"/>' + ctrl) + wrap('e', conv(c[0])));
      return wrap('limLow', wrap('limLowPr', ctrl) + wrap('e', conv(c[0])) + wrap('lim', conv(c[1])));
    }
    case 'munderover': {
      const low = wrap('limLow', wrap('limLowPr', ctrl) + wrap('e', conv(c[0])) + wrap('lim', conv(c[1])));
      return wrap('limUpp', wrap('limUppPr', ctrl) + wrap('e', low) + wrap('lim', conv(c[2])));
    }
    case 'mtable': {
      const rows = c.filter((r) => r.tag === 'mtr' || r.tag === 'mlabeledtr');
      const cols = Math.max(1, ...rows.map((r) => kids(r).length));
      const mPr = wrap('mPr', `<m:mcs><m:mc><m:mcPr><m:count m:val="${cols}"/><m:mcJc m:val="center"/></m:mcPr></m:mc></m:mcs>` + ctrl);
      return wrap('m', mPr + rows.map((r) => wrap('mr', kids(r).map((cell) => wrap('e', conv(cell))).join(''))).join(''));
    }
    case 'mrow': case 'mstyle': case 'mpadded': case 'menclose': case 'semantics': case 'math': case '#root': case 'mtd':
    default: {
      // \left( … \right) and matrix brackets: KaTeX writes fence="true" on the outer operators → a stretchy delimiter.
      const first = c[0], last = c[c.length - 1];
      if (c.length >= 2 && first.tag === 'mo' && last.tag === 'mo' && first.attrs.fence === 'true' && last.attrs.fence === 'true') {
        const beg = textOf(first), end = textOf(last);
        return wrap('d', wrap('dPr', `<m:begChr m:val="${xmlEsc(beg)}"/><m:endChr m:val="${xmlEsc(end)}"/>` + ctrl)
          + wrap('e', c.slice(1, -1).map(conv).join('')));
      }
      // mhchem writes H₂ as <mi>H</mi><msub><mrow/><mn>2</mn></msub>: a script with an empty base belongs to the
      // item before it (no empty placeholder box in Word).
      const out = [];
      for (let i = 0; i < c.length; i++) {
        const k = c[i];
        // ∫, ∑, ∏ … (with or without limits) become a Word n-ary operator at full size; the rest of the row is its operand.
        const nary = naryOf(k);
        if (nary) {
          const operand = c.slice(i + 1).map(conv).join('');
          const loc = nary.chr === '∫' || nary.chr === '∮' || nary.chr === '∬' || nary.chr === '∭' ? 'subSup' : 'undOvr';
          out.push(wrap('nary', wrap('naryPr', `<m:chr m:val="${nary.chr}"/><m:limLoc m:val="${loc}"/>`
            + (nary.sub ? '' : '<m:subHide m:val="1"/>') + (nary.sup ? '' : '<m:supHide m:val="1"/>') + ctrl)
            + wrap('sub', nary.sub ? conv(nary.sub) : '') + wrap('sup', nary.sup ? conv(nary.sup) : '') + wrap('e', operand)));
          break;
        }
        const scr = ['msub', 'msup', 'msubsup'].includes(k.tag) && kids(k).length >= 2 && conv(kids(k)[0]) === '' && out.length;
        if (scr) {
          const base = out.pop();
          const [, s1, s2] = kids(k).map(conv);
          if (k.tag === 'msub') out.push(wrap('sSub', wrap('sSubPr', ctrl) + wrap('e', base) + wrap('sub', s1)));
          else if (k.tag === 'msup') out.push(wrap('sSup', wrap('sSupPr', ctrl) + wrap('e', base) + wrap('sup', s1)));
          else out.push(wrap('sSubSup', wrap('sSubSupPr', ctrl) + wrap('e', base) + wrap('sub', s1) + wrap('sup', s2)));
        } else out.push(conv(k));
      }
      return out.join('');
    }
  }
}

/** LaTeX → OMML <m:oMath> (or <m:oMathPara> when display). Returns null when the LaTeX cannot be parsed. */
function latexToOmml(tex, display = false) {
  let mml;
  try {
    mml = katex.renderToString(tex, { output: 'mathml', throwOnError: true, strict: 'ignore', trust: false, displayMode: display });
  } catch {
    return null;
  }
  const tree = parseXml(mml.replace(/<annotation[\s\S]*?<\/annotation>/g, ''));
  const body = conv(tree);
  const omath = `<m:oMath>${body}</m:oMath>`;
  return display ? `<m:oMathPara><m:oMathParaPr><m:jc m:val="center"/></m:oMathParaPr>${omath}</m:oMathPara>` : omath;
}

module.exports = { latexToOmml, xmlEsc };
