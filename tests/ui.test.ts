import { describe, it, expect } from 'vitest';
import fs from 'node:fs';

const css = fs.readFileSync('public/style.css', 'utf8');
const js = fs.readFileSync('public/app.js', 'utf8');
const html = fs.readFileSync('public/index.html', 'utf8');
const theme = fs.readFileSync('public/theme.js', 'utf8');

const block = (sel: string) => { const i = css.indexOf(sel); const j = css.indexOf('}', i); return css.slice(i + sel.length, j); };
const vars = (b: string) => Object.fromEntries([...b.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
const light = vars(block(':root{')), dark = { ...light, ...vars(block(':root[data-theme=dark]{')) };

const lum = (hex: string) => { const n = hex.replace('#', ''); const f = n.length === 3 ? n.split('').map((c) => c + c).join('') : n; const [r, g, b] = [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

describe('U. UI: theming, accessibility, no hardcoded colours', () => {
  it('the theme is applied before first paint by an external script (CSP forbids inline script), no FOUC', () => {
    expect(html).toMatch(/<script src="\/theme\.js"><\/script>[\s\S]*<link rel="stylesheet"/);   // blocking, before the stylesheet
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);                                    // no inline script
    expect(theme).toMatch(/prefers-color-scheme: dark/); expect(theme).toMatch(/localStorage/); expect(theme).toMatch(/data-theme/);
    expect(theme).not.toMatch(/innerHTML|eval\(/);
    expect(html).toMatch(/name="color-scheme" content="light dark"/);
  });

  it('the header has an accessible toggle that is labelled and updates its label', () => {
    expect(js).toMatch(/themeToggle\(\)/); expect(js).toMatch(/aria-label/); expect(js).toMatch(/Switch to (light|dark) mode/);
    expect(js).toMatch(/vestedTheme\.toggle\(\)/);
  });

  it('every colour token has a dark-mode value, and no raw hex colour is used outside the token blocks (except white)', () => {
    const colourTokens = Object.entries(light).filter(([k, v]) => /^#|rgba?\(/.test(v) && !['t'].includes(k)).map(([k]) => k);
    const darkOwn = vars(block(':root[data-theme=dark]{'));
    const sameOnPurpose = new Set(['st-meter', 'st-inv', 'st-pause', 'st-pause-ink', 'st-rev', 'st-excl-a', 'st-excl-b', 'st-credit', 'on-amber', 'demo-ink', 'demo-chip', 'code-hl']);
    expect(colourTokens.filter((k) => !(k in darkOwn) && !sameOnPurpose.has(k))).toEqual([]);
    const outside = css.replace(/:root\{[^}]*\}/, '').replace(/:root\[data-theme=dark\]\{[^}]*\}/, '');
    const hexes = [...outside.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0].toLowerCase()).filter((h) => !['#fff', '#ffffff'].includes(h));
    expect(hexes).toEqual([]);
  });

  it('app.js sets no inline hex/rgb colours (they would not follow the theme)', () => {
    expect(js).not.toMatch(/style:\s*'[^']*(#[0-9a-fA-F]{3,6}|rgb)/);
    expect(js).not.toMatch(/style:\s*`[^`]*#[0-9a-fA-F]{3,6}/);
  });

  for (const [name, t] of [['light', light], ['dark', dark]] as const) {
    it(`${name} theme: text / background pairs meet WCAG contrast (4.5 body text, 3.0 large numbers and badges)`, () => {
      const W = '#ffffff';
      const body: [string, string, string][] = [['ink', t.ink!, t.paper!], ['ink', t.ink!, t.card!], ['mut', t.mut!, t.paper!], ['mut', t.mut!, t.card!], ['link', t.green!, t.paper!], ['btn', t['on-green']!, t.green!], ['btn hover', t['on-green']!, t['btn-hover']!],
        ['ink on field', t.ink!, t.field!], ['chip ok', t['ok-ink']!, t['ok-bg']!], ['chip bad', t['bad-ink']!, t['bad-bg']!], ['chip warn', t['warn-ink']!, t['warn-bg']!], ['demo banner', t['demo-ink']!, t['demo-bg']!], ['demo chip', t['demo-chip']!, t['demo-bg']!],
        ['toast', t['toast-ink']!, t['toast-bg']!], ['toast bad', W, t['toast-bad']!], ['danger btn', W, t.danger!], ['warn btn', t['on-amber']!, t.amber!], ['code', t['code-ink']!, t['code-bg']!], ['code hl', W, t['code-hl']!], ['note', t.ink!, t['note-bg']!],
        ['hero p', t['hero-p']!, t.paper!], ['final paid', W, t['final-paid']!], ['final fail', W, t['final-fail']!]];
      const large: [string, string, string][] = [['earn', t.earn!, t.card!], ['red', t.red!, t.card!], ['paused tile', t['amber-ink']!, t.card!],
        ['day provisional', t['st-prov-ink']!, t['st-prov']!], ['day billable', t['st-bill-ink']!, t['st-bill']!], ['day metered', W, t['st-meter']!], ['day invoiced', W, t['st-inv']!], ['day paid', W, t['st-paid']!], ['day paused', t['st-pause-ink']!, t['st-pause']!],
        ['day review', W, t['st-rev']!], ['day excluded', W, t['st-excl-b']!], ['day credited', W, t['st-credit']!], ['day pending', t['st-pend-ink']!, t['st-pend-a']!]];
      const fails = [...body.filter(([, f, b]) => contrast(f, b) < 4.5).map(([n, f, b]) => `${n} ${f}/${b} ${contrast(f, b).toFixed(2)}`), ...large.filter(([, f, b]) => contrast(f, b) < 3).map(([n, f, b]) => `${n} ${f}/${b} ${contrast(f, b).toFixed(2)}`)];
      expect(fails).toEqual([]);
    });
  }

  it('feedback and flow affordances exist: busy state, skeleton, Esc/Enter, scroll kept on refresh, reduced motion', () => {
    expect(js).toMatch(/setBusy/); expect(js).toMatch(/skeleton\(\)/); expect(js).toMatch(/key === 'Escape'/); expect(js).toMatch(/key === 'Enter'/);
    expect(js).toMatch(/window\.scrollTo\(0, atTop \? 0 : y\)/);
    expect(css).toMatch(/\.btn:active/); expect(css).toMatch(/\.btn\.busy/); expect(css).toMatch(/prefers-reduced-motion/); expect(css).toMatch(/:focus-visible/);
    expect(css).toMatch(/--t:\.15s ease-out/);
  });
});
