// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { TERMS } from '../../src/legal/terms';
import { PRIVACY } from '../../src/legal/privacy';
import { parseLegal } from '../../tools/build-legal.mjs';

const plain = (s: string) => s.replace(/\*\*/g, '').replace(/^(#{1,3}\s+|[-*]\s+|\d+\.\s+)/, '').trim();
const sourceLines = (f: string) =>
  readFileSync(f, 'utf8').split(/\r\n|\r|\n/).map((l: string) => l.trim()).filter(Boolean).map(plain);

describe('generated legal text', () => {
  it('Terms contain the section 6 heading and the last item of section 20', () => {
    expect(TERMS.blocks.some((b) => b.type === 'h2' && b.text === '6. Limitation of Liability')).toBe(true);
    const last = TERMS.blocks.filter((b) => b.type === 'oli').pop()!;
    expect(last.text).toBe('You confirm that you have read and understood these Terms and agree to be bound by them.');
  });
  it('Terms v1.1 contain section 21 and its 21.x headings', () => {
    expect(TERMS.blocks).toContainEqual({
      type: 'h2',
      text: '21. Intellectual Property, Software Licensing, Reverse Engineering and Anti-Copying Protection',
      runs: [{ text: '21. Intellectual Property, Software Licensing, Reverse Engineering and Anti-Copying Protection', bold: false }],
    });
    const h3 = TERMS.blocks.filter((b) => b.type === 'h3').map((b) => b.text);
    expect(h3).toHaveLength(9);
    expect(h3[0]).toBe('21.1 Ownership of Intellectual Property');
    expect(h3[8]).toBe('21.9 Reservation of Rights');
    expect(TERMS.blocks.some((b) => b.text.indexOf('# ') === 0 || b.text.indexOf('###') >= 0)).toBe(false);
  });
  it('Privacy contains the no-sharing sentence', () => {
    expect(PRIVACY.blocks.some((b) => b.text === 'The App does not send any information to the developer or to anyone else. It contains no analytics, advertising, tracking or crash reporting.')).toBe(true);
    expect(PRIVACY.blocks.some((b) => b.text.indexOf('The App does not send any information to the developer or to anyone else.') === 0)).toBe(true);
  });
  it('keeps every bold span of the source, in order, and nothing else bold', () => {
    for (const [doc, file] of [[TERMS, 'docs/legal/terms-v1.1.md'], [PRIVACY, 'docs/legal/privacy-v1.0.md']] as const) {
      const src = readFileSync(file, 'utf8').split(/\r\n|\r|\n/).filter((l: string) => l.trim());
      const want = src.map((l: string) => (l.match(/\*\*(.+?)\*\*/g) || []).map((x: string) => x.slice(2, -2)));
      const got = doc.blocks.map((b) => b.runs.filter((r) => r.bold).map((r) => r.text));
      expect(got).toEqual(want);
      for (const b of doc.blocks) expect(b.runs.map((r) => r.text).join('')).toBe(b.text);
    }
  });
  it('the AS IS phrase is bold, mid-line', () => {
    const b = TERMS.blocks.find((x) => x.text.indexOf('"AS AVAILABLE"') >= 0)!;
    expect(b.runs.some((r) => r.bold && r.text === '"AS IS" and "AS AVAILABLE"')).toBe(true);
    expect(b.runs[0].bold).toBe(false);
  });
  it('carries version and effective date', () => {
    expect(TERMS.version).toBe('1.1');
    expect(PRIVACY.version).toBe('1.0');
    for (const d of [TERMS, PRIVACY]) expect(d.effective).toBe('23 October 2026');
  });
  it('reproduces every source line, in order, word for word', () => {
    for (const [doc, file] of [[TERMS, 'docs/legal/terms-v1.1.md'], [PRIVACY, 'docs/legal/privacy-v1.0.md']] as const) {
      expect(doc.blocks.map((b) => b.text)).toEqual(sourceLines(file));
    }
  });
  it('the generator treats CRLF and LF alike', () => {
    const md = '# T\n\n**Effective Date:** 1 May\n\n- **Bold.** rest\n1. one\n';
    const a = parseLegal(md);
    expect(parseLegal(md.replace(/\n/g, '\r\n'))).toEqual(a);
    expect(a.effective).toBe('1 May');
    expect(a.blocks[2]).toEqual({ type: 'li', text: 'Bold. rest', runs: [{ text: 'Bold.', bold: true }, { text: ' rest', bold: false }] });
    expect(a.blocks[3]).toEqual({ type: 'oli', text: 'one', runs: [{ text: 'one', bold: false }] });
  });
});
