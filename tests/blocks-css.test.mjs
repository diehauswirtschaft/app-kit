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

test('the featured-card arrow is a quiet circle: Alabaster light, Navy dark', () => {
  // Owner decision 2026-12-08: 2.25rem, Alabaster with a Navy arrow in light
  // mode, Navy with a white arrow in dark mode, slightly darker on hover. Own
  // tokens keep --dhw-action-* for buttons.
  const css = stripComments(read(blocksAsset));
  const rule = css.match(/\.dhw-card-arrow\s*\{([^}]*)\}/)[1];
  assert.match(rule, /width:\s*2\.25rem;\s*height:\s*2\.25rem/);
  assert.match(rule, /background:\s*var\(--dhw-card-arrow-bg\);\s*color:\s*var\(--dhw-card-arrow-fg\)/);
  assert.match(css, /a\.dhw-card:is\(:hover, :focus-visible\) > \.dhw-card-arrow\s*\{\s*background:\s*var\(--dhw-card-arrow-hover\);\s*\}/);
  const { light, dark } = tokenBlocks();
  assert.equal(light.get('--dhw-card-arrow-bg'), 'var(--dhw-alabaster)');
  assert.equal(light.get('--dhw-card-arrow-fg'), 'var(--dhw-navy)');
  assert.equal(dark.get('--dhw-card-arrow-bg'), 'var(--dhw-navy)');
  assert.equal(dark.get('--dhw-card-arrow-fg'), 'var(--dhw-white)');
  // Hover never reaches full Navy in light mode and stays Navy in dark mode.
  const [lightColor, darkColor] = [scheme(false), scheme(true)];
  assert.ok(contrast(lightColor('--dhw-card-arrow-hover'), lightColor('--dhw-navy')) > 3);
  assert.deepEqual(darkColor('--dhw-card-arrow-hover'), darkColor('--dhw-navy'));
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
  // Arrow on the featured-card circle, at rest and on hover. The circle
  // against the card is not listed: it is decorative (aria-hidden, the whole
  // card is the link), so WCAG 1.4.11 does not apply; by owner decision it is
  // about 1.3:1 on the light card and 1.2:1 on the dark card.
  ['--dhw-card-arrow-fg', '--dhw-card-arrow-bg'], ['--dhw-card-arrow-fg', '--dhw-card-arrow-hover'],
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

// Type scale (AP-02). Every font-size in app-kit, in file order, resolved
// through tokens.css. Pinning the rendered values keeps the token refactor
// honest; a new declaration has to be added here on purpose.
const STYLESHEETS = ['app-kit.css', 'header.css', 'blocks.css'].map((f) => `src/app_kit/assets/${f}`);
const RENDERED_FONT_SIZES = [
  ['app-kit.css', 'h1', 'clamp(2rem, 4vw, 3rem)'],
  ['app-kit.css', '.dhw-badge', '.875rem'],
  ['header.css', '.dhw-app-name', '1.25rem'],
  // Was 1.5rem; its only child hides text with font-size: 0, so nothing renders differently.
  ['header.css', '.dhw-header .dhw-back', '1.25rem'],
  ['header.css', '.dhw-back > span', '0'],
  ['header.css', '.dhw-header .dhw-header-search > input', '.875rem'],
  ['header.css', '.dhw-header .dhw-header-search > .dhw-header-search-clear', '1.25rem'],
  // Was 1.3rem (20.8px), snapped to the scale.
  ['header.css', '.dhw-header .dhw-module-nav .dhw-more-toggle:not(:disabled)', '1.25rem'],
  // Was .9rem (14.4px), snapped to the scale.
  ['header.css', '.dhw-profile > summary', '.875rem'],
  ['header.css', '.dhw-app-name', '1rem'],
  // Was .75rem (12px); nothing renders below 13px.
  ['blocks.css', '.dhw-kicker', '.8125rem'],
  // Was 1.08rem (17.28px), snapped to the scale.
  ['blocks.css', '.dhw-card-title', '1.125rem'],
  ['blocks.css', '.dhw-card-text', '.875rem'],
  // Was .75rem (12px); nothing renders below 13px.
  ['blocks.css', '.dhw-card-meta', '.8125rem'],
  ['blocks.css', '.dhw-status', '.8125rem'],
  ['blocks.css', '.dhw-field-hint', '.875rem'],
  ['blocks.css', '.dhw-field-error', '.875rem'],
];

function fontSizes(path) {
  const css = stripComments(read(path));
  const found = [];
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const [, value] of body.matchAll(/(?:^|[\s;])font-size\s*:\s*([^;]+)/g)) {
      found.push([selector.trim(), value.trim()]);
    }
  }
  return found;
}

test('font sizes render the pinned values through the type scale', () => {
  const { light } = tokenBlocks();
  const resolve = (v) => v.replace(/^var\((--dhw-text-[a-z0-9]+)\)$/, (_, t) => light.get(t) ?? t);
  const actual = STYLESHEETS.flatMap((path) => {
    const file = path.split('/').pop();
    return fontSizes(path).map(([selector, value]) => [file, selector, resolve(value)]);
  });
  assert.deepEqual(actual, RENDERED_FONT_SIZES);
});

test('font sizes come from tokens.css only, and the scale stays at 13px or above', () => {
  // Allowed besides tokens: inherit, 1em, and 0 (hides text, not a size).
  const fixed = /^(?:var\(--dhw-text-[a-z0-9]+\)|inherit|1em|0)$/;
  const sources = [...STYLESHEETS, 'svelte/AppHeader.svelte', 'svelte/HeaderSearch.svelte', 'vue/AppHeader.vue',
    'src/app_kit/templates/header.html', 'src/app_kit/templates/header_search.html'];
  for (const path of sources) {
    const text = stripComments(read(path));
    for (const [, value] of text.matchAll(/(?:^|[\s;{"'])font-size\s*:\s*([^;}"']+)/g)) {
      assert.match(value.trim(), fixed, `${path}: font-size: ${value.trim()}`);
    }
    for (const [, value] of text.matchAll(/(?:^|[\s;{"'])font\s*:\s*([^;}"']+)/g)) {
      assert.equal(value.trim(), 'inherit', `${path}: font: ${value.trim()}`);
    }
  }
  const { light } = tokenBlocks();
  const scale = [...light].filter(([key]) => key.startsWith('--dhw-text-'));
  assert.ok(scale.length >= 5 && scale.length <= 7, 'a small scale');
  for (const [key, value] of scale) {
    const min = value.match(/^([\d.]+)rem$/) ?? value.match(/^clamp\(([\d.]+)rem,/);
    assert.ok(min, `${key} is in rem`);
    assert.ok(Number(min[1]) >= 0.8125, `${key} is at least 13px`);
  }
});

// Print is always light (AP-02, Stefan): no solid coloured surfaces or shadows.
// Links, thin borders and legible ink may retain colour.
function rules(path) {
  const css = stripComments(read(path));
  const out = [];
  const stack = [];
  let start = 0;
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] === '{') {
      const head = css.slice(start, i).trim();
      stack.push(head);
      start = i + 1;
    } else if (css[i] === '}') {
      const head = stack.pop();
      const body = css.slice(start, i);
      if (head && !head.startsWith('@')) {
        const declarations = new Map(body.split(';').map((d) => d.split(/:(.*)/s).map((x) => x?.trim()))
          .filter(([key, value]) => key && value));
        out.push({ media: stack.filter((h) => h.startsWith('@media')).join(' '), selectors: head.split(/,(?![^(]*\))/).map((x) => x.trim()), declarations });
      }
      start = i + 1;
    }
  }
  return out;
}

test('print leaves surfaces white and keeps sparse, legible accents without shadows', () => {
  const sheets = ['src/app_kit/assets/app-kit.css', 'src/app_kit/assets/blocks.css'];
  const all = sheets.flatMap(rules);
  const print = all.filter((r) => r.media.includes('print'));
  const screen = all.filter((r) => !r.media.includes('print'));
  const printRule = (selector, check) => print.some((r) => r.selectors.includes(selector) && check(r.declarations));
  const hidden = (d) => d.get('display') === 'none';
  // White in print: app-kit.css resets these tokens to #fff.
  const whiteFill = /^(?:none|transparent|#fff(?:fff)?|var\(--dhw-(?:white|bg|surface)\))$/;
  const white = [255, 255, 255];
  const light = scheme(false); // see the print token test
  const hasReadableInk = (value) => {
    if (/^(inherit|currentColor)$/.test(value ?? '')) return true;
    const token = value?.match(/^var\((--dhw-[a-z0-9-]+)\)$/)?.[1];
    return token !== undefined && contrast(light(token), white) >= 4.5;
  };

  for (const { selectors, declarations } of print) {
    if (hidden(declarations)) continue;
    for (const property of ['background', 'background-color', 'background-image']) {
      const fill = declarations.get(property);
      if (fill) assert.match(fill, whiteFill, `${selectors}: print ${property}`);
    }
    for (const property of ['box-shadow', 'text-shadow']) {
      const shadow = declarations.get(property);
      if (shadow) assert.equal(shadow, 'none', `${selectors}: print ${property}`);
    }
    if (declarations.has('color')) {
      assert.ok(hasReadableInk(declarations.get('color')), `${selectors}: print ink needs 4.5:1 on white`);
    }
  }
  for (const { selectors, declarations } of screen) {
    for (const selector of selectors) {
      const fill = declarations.get('background') ?? declarations.get('background-color') ?? declarations.get('background-image');
      if (fill && !whiteFill.test(fill)) {
        assert.ok(printRule(selector, (d) => hidden(d) || /^(?:none|transparent)$/.test(d.get('background') ?? '')),
          `${selector} { background: ${fill} } needs background: none in print`);
      }
      const shadow = declarations.get('box-shadow');
      if (shadow && shadow !== 'none') {
        assert.ok(printRule(selector, (d) => hidden(d) || d.get('box-shadow') === 'none'),
          `${selector} { box-shadow } needs box-shadow: none in print`);
      }
      const ink = declarations.get('color');
      if (ink && !hasReadableInk(ink)) {
        assert.ok(printRule(selector, (d) => hidden(d) || hasReadableInk(d.get('color'))),
          `${selector} { color: ${ink} } is too light for paper`);
      }
    }
  }
  assert.ok(printRule('.dhw-card-band', (d) => d.get('height') === '0' && /^2px solid var\(/.test(d.get('border-top') ?? '')));
  assert.ok(printRule('.dhw-alert', (d) => /^2px solid var\(/.test(d.get('border-inline-start') ?? '')));
  assert.ok(printRule('a', (d) => hasReadableInk(d.get('color')) && d.get('text-decoration') === 'underline'));
  // The page itself and the header.
  const base = stripComments(read('src/app_kit/assets/app-kit.css'));
  assert.match(base, /@media print\s*\{\s*:root\s*\{[^}]*--dhw-bg:\s*#fff;[^}]*--dhw-surface:\s*#fff;/);
  assert.match(stripComments(read('src/app_kit/assets/header.css')), /@media print\s*\{\s*\.dhw-header\s*\{\s*display:\s*none;/);
});
