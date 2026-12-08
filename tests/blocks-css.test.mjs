import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const name = '@diehauswirtschaft/app-kit';
const root = new URL('../', import.meta.url);
const blocksAsset = 'src/app_kit/assets/blocks.css';
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

test('the JS blocks CSS export is the shared Python asset and ships in npm pack', () => {
  const url = import.meta.resolve(`${name}/blocks.css`);
  assert.equal(url, new URL(blocksAsset, root).href);
  const css = readFileSync(new URL(url), 'utf8');
  for (const block of ['.dhw-card', '.dhw-panel', '.dhw-columns', '.dhw-field', '.dhw-alert', '.dhw-dialog']) {
    assert.ok(css.includes(`${block} {`), block);
  }

  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: fileURLToPath(root), encoding: 'utf8',
  }));
  assert.ok(pack.files.some(({ path }) => path === blocksAsset));
});

test('blocks use tokens only and opt in by class, never by element', () => {
  const css = stripComments(read(blocksAsset));
  // No fixed colours: every colour comes from tokens.css (Strang D).
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i);
  // Named colours: colour properties may hold only tokens and these keywords.
  const allowed = new Set(['transparent', 'currentcolor', 'none', 'inherit', 'initial', 'unset',
    'revert', 'solid', 'dashed', 'dotted', 'double', 'inset', 'in', 'srgb']);
  const colourProperty = /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke|accent-color|caret-color|text-decoration(?:-color)?|column-rule(?:-color)?)$/;
  for (const [, property, value] of css.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)/g)) {
    if (!colourProperty.test(property)) continue;
    let rest = value;
    while (/var\([^()]*\)/.test(rest)) rest = rest.replace(/var\([^()]*\)/g, ' ');
    rest = rest.replace(/color-mix\(|[(),\/]/g, ' ').replace(/-?[\d.]+[a-z%]*/gi, ' ');
    for (const word of rest.match(/[a-z-]+/gi) ?? []) {
      assert.ok(allowed.has(word.toLowerCase()), `${property}: ${value.trim()} uses "${word}"`);
    }
  }
  assert.doesNotMatch(css, /url\(|@import|@font-face/);
  // Every rule selects a .dhw- class first, so loading the file leaves
  // existing apps unchanged until their markup opts in.
  const selectors = css.replace(/@media[^{]*\{/g, '').match(/[^{}]+(?=\{)/g) ?? [];
  for (const group of selectors) {
    for (const selector of group.split(/,(?![^(]*\))/)) {
      assert.match(selector.trim(), /^(?:a)?\.dhw-/, selector.trim());
    }
  }
  const tokens = read('src/app_kit/assets/tokens.css');
  for (const [, token] of css.matchAll(/var\((--dhw-[a-z0-9-]+)/g)) {
    if (token === '--dhw-columns') continue; // internal to .dhw-columns
    assert.ok(tokens.includes(`${token}:`), `${token} is defined in tokens.css`);
  }
});

test('standalone alert actions keep a 44px target', () => {
  assert.match(read(blocksAsset), /\.dhw-alert-action\s*\{[^}]*min-height:\s*44px/);
});

test('print restores the light value of every token the dark scheme overrides', () => {
  // Printing from dark mode must not put white headings on white paper.
  const { light, dark, print } = tokenBlocks();
  assert.ok(dark.has('--dhw-heading'));
  for (const key of dark.keys()) {
    assert.equal(print.get(key), light.get(key), `${key} in @media print`);
  }
});

test('visual order follows the DOM and tab order', () => {
  // WCAG 1.3.2 / 2.4.3: no reversed flex direction and no order property.
  assert.doesNotMatch(stripComments(read(blocksAsset)), /-reverse\b|(?:^|[\s;{])order\s*:/);
});

test('the blocks keep three fixed breakpoints', () => {
  const widths = new Set([...read(blocksAsset).matchAll(/max-width:\s*([\d.]+rem)/g)].map(([, w]) => w));
  assert.deepEqual([...widths].sort(), ['38rem', '50rem', '72rem']);
});

// Resolve tokens.css for one scheme: hex values, var() and the
// color-mix(in srgb, A p%, B) form tokens.css uses.
// tokens.css split into the top-level :root block and each @media block.
function tokenBlocks() {
  const css = stripComments(read('src/app_kit/assets/tokens.css'));
  const blocks = [];
  let depth = 0; let start = 0; let query = null;
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] === '{') {
      if (depth === 0) { query = css.slice(start, i).trim(); start = i + 1; }
      depth += 1;
    } else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) { blocks.push({ query, body: css.slice(start, i) }); start = i + 1; }
    }
  }
  const declarations = (body) => new Map(
    [...body.matchAll(/(--dhw-[a-z0-9-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value.trim()]),
  );
  const pick = (q) => {
    const found = blocks.filter((b) => b.query === q);
    assert.equal(found.length, 1, `exactly one "${q}" block`);
    return declarations(found[0].body);
  };
  return { light: pick(':root'), dark: pick('@media (prefers-color-scheme: dark)'), print: pick('@media print') };
}

function scheme(dark) {
  const blocks = tokenBlocks();
  const values = new Map(blocks.light);
  if (dark) for (const [key, value] of blocks.dark) values.set(key, value);
  const hex = (v) => {
    const h = v.slice(1);
    const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  };
  const resolve = (value) => {
    const v = value.trim();
    if (v.startsWith('#')) return hex(v);
    const ref = v.match(/^var\((--dhw-[a-z0-9-]+)\)$/);
    if (ref) return resolve(values.get(ref[1]));
    const mix = v.match(/^color-mix\(in srgb, (var\([^)]+\)|#[0-9a-f]+) (\d+)%, (var\([^)]+\)|#[0-9a-f]+)\)$/i);
    if (mix) {
      const [a, b, p] = [resolve(mix[1]), resolve(mix[3]), Number(mix[2]) / 100];
      // Unrounded: browsers mix in floating point, rounding could flip a limit.
      return a.map((c, i) => c * p + b[i] * (1 - p));
    }
    throw new Error(`unresolved colour: ${v}`);
  };
  return (token) => resolve(`var(${token})`);
}

function contrast(a, b) {
  const lum = (rgb) => rgb
    .map((c) => c / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Pairs the blocks render, in both schemes. Text needs 4.5:1, icons, control
// borders and focus rings 3:1 (WCAG 2.2: 1.4.3, 1.4.11, 2.4.13). Card and
// panel outlines (--dhw-border*, the Aqua outline of compact cards) are
// decorative and deliberately not listed: text identifies those blocks.
const TEXT = [
  ['--dhw-fg', '--dhw-bg'], ['--dhw-fg', '--dhw-surface'],
  ['--dhw-muted', '--dhw-bg'], ['--dhw-muted', '--dhw-surface'], ['--dhw-muted', '--dhw-soft'],
  ['--dhw-heading', '--dhw-bg'], ['--dhw-heading', '--dhw-surface'],
  ['--dhw-kicker', '--dhw-bg'], ['--dhw-link', '--dhw-bg'],
  ['--dhw-danger', '--dhw-bg'], ['--dhw-danger', '--dhw-surface'],
  ['--dhw-success', '--dhw-bg'], ['--dhw-success', '--dhw-surface'],
  ['--dhw-action-fg', '--dhw-action-bg'], ['--dhw-action-fg', '--dhw-action-hover'],
  ['--dhw-status-available-fg', '--dhw-status-available-bg'],
  ['--dhw-status-planned-fg', '--dhw-status-planned-bg'],
  ['--dhw-alert-fg', '--dhw-aqua'], ['--dhw-alert-fg', '--dhw-amber'], ['--dhw-alert-fg', '--dhw-blush'],
  ['--dhw-heading', '--dhw-surface-selection'],
];
const NON_TEXT = [
  ['--dhw-line', '--dhw-bg'], ['--dhw-focus', '--dhw-bg'], ['--dhw-focus', '--dhw-surface'],
  ['--dhw-icon-ink', '--dhw-surface-icon'], ['--dhw-icon-ink', '--dhw-bg'],
  ['--dhw-icon-ink', '--dhw-tint-aqua'], ['--dhw-icon-ink', '--dhw-tint-azure'],
  ['--dhw-icon-ink', '--dhw-tint-amber'], ['--dhw-icon-ink', '--dhw-tint-blush'],
  ['--dhw-band-ink', '--dhw-band-aqua'], ['--dhw-band-ink-azure', '--dhw-band-azure'],
  ['--dhw-band-ink', '--dhw-band-amber'], ['--dhw-band-ink', '--dhw-band-blush'],
  ['--dhw-action-bg', '--dhw-bg'],
  // Focus ring inside alerts (.dhw-alert sets --dhw-focus to Navy).
  ['--dhw-navy', '--dhw-aqua'], ['--dhw-navy', '--dhw-amber'], ['--dhw-navy', '--dhw-blush'],
];

for (const [label, dark] of [['light', false], ['dark', true]]) {
  test(`token pairs meet WCAG 2.2 AA contrast (${label})`, () => {
    const color = scheme(dark);
    for (const [min, pairs] of [[4.5, TEXT], [3, NON_TEXT]]) {
      for (const [fg, bg] of pairs) {
        const ratio = contrast(color(fg), color(bg));
        assert.ok(ratio >= min, `${fg} on ${bg}: ${ratio.toFixed(2)} < ${min}`);
      }
    }
  });
}
