import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const asset = name => readFileSync(new URL(`../src/app_kit/assets/${name}`, import.meta.url), 'utf8');
const rule = (css, selector) => {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `${selector} missing`);
  return css.slice(start, css.indexOf('}', start));
};

// AP-02: header row, tab row and page content used three different insets, so the
// first tab and (below 75rem) the content did not start under the logo.
test('header row, tab row and page content share one inset', () => {
  const tokens = asset('tokens.css');
  assert.match(tokens, /--dhw-page-inset:\s*max\(3rem, clamp\(1rem, 4vw, 4\.5rem\)\)/);
  assert.match(tokens, /@media \(max-width: 44rem\) \{ :root \{ --dhw-page-inset: 1rem; \} \}/);

  const header = asset('header.css');
  assert.match(rule(header, '.dhw-header-inner'), /padding: \.85rem var\(--dhw-page-inset\)/);
  assert.match(header, /\.dhw-header-inner \{[^}]*padding: \.75rem var\(--dhw-page-inset\)/);
  // The tab's own .65rem padding is taken off, so the tab text lines up, not its box.
  assert.match(rule(header, '.dhw-header .dhw-module-nav'), /padding: 0 calc\(var\(--dhw-page-inset\) - \.65rem\)/);
  assert.match(rule(header, '.dhw-nav-lock'), /padding: \.25rem var\(--dhw-page-inset\)/);
  assert.match(rule(asset('app-kit.css'), '.dhw-main'), /padding: clamp\(2rem, 4vw, 3\.75rem\) var\(--dhw-page-inset\) 4rem/);

  for (const name of ['header.css', 'app-kit.css']) {
    assert.doesNotMatch(asset(name), /clamp\(1rem, 4vw, 4\.5rem\)/, `${name} repeats the inset instead of the token`);
  }
});
