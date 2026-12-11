// The product form's fuller layout (#33A slice 4b), at the CSS level: one column on a
// phone and two from 48rem, optional sections with 44px rows, removable chips and checkbox
// rows with 44px targets, no fixed action bar. Each assertion is scoped to the selector
// whose invariant it protects. The existing "unboxed group" and field rules are pinned by
// productFormLayout.test.js and are not repeated here.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const raw = readFileSync(new URL('./product-form.css', import.meta.url), 'utf8');
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

const rulesOf = (text) =>
  [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
    selectors: selector.split(',').map((s) => s.trim()),
    body
  }));

/** The text inside the first block that starts with `opener` (balanced braces). */
function blockAfter(text, opener) {
  const start = text.indexOf(opener);
  expect(start, `block "${opener}"`).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = text.indexOf('{', start); i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(text.indexOf('{', start) + 1, i);
    }
  }
  throw new Error(`unclosed block "${opener}"`);
}

const media = blockAfter(css, '@media (min-width: 48rem)');
const outsideMedia = css.replace(media, '');

function rule(text, selector) {
  const found = rulesOf(text).find((r) => r.selectors.includes(selector));
  expect(found, `rule "${selector}"`).toBeDefined();
  return found.body;
}

describe('one column on a phone, two from 48rem', () => {
  it('the columns stack by default', () => {
    const body = rule(outsideMedia, '.product-form__columns');
    expect(body).toMatch(/display:\s*flex/);
    expect(body).toMatch(/flex-direction:\s*column/);
  });

  it('from 48rem they are two equal columns that can shrink, and the form gets the wider layout width', () => {
    const columns = rule(media, '.product-form__columns');
    expect(columns).toMatch(/display:\s*grid/);
    expect(columns).toMatch(/grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
    expect(rule(media, '.product-form')).toMatch(/max-width:\s*var\(--layout-width-content\)/);
  });

  it('a column can shrink below its content, so a long name cannot widen the page', () => {
    expect(rule(outsideMedia, '.product-form__column')).toMatch(/min-width:\s*0/);
  });
});

describe('the optional sections', () => {
  it('are bordered with the control radius, and their summary row is a full-height touch target', () => {
    expect(rule(css, '.product-form__section')).toMatch(/border:\s*1px solid var\(--color-border\)/);
    expect(rule(css, '.product-form__section')).toMatch(/border-radius:\s*var\(--radius-control\)/);
    expect(rule(css, '.product-form__section > summary')).toMatch(/min-height:\s*var\(--control-height\)/);
  });

  it('the state beside the title is secondary text, not an amount in a heading', () => {
    expect(rule(css, '.product-form__section-state')).toMatch(/color:\s*var\(--color-text-secondary\)/);
  });
});

describe('chips and checkbox rows are 44px targets', () => {
  it('a removable chip is a control-height button that wraps a long name', () => {
    const body = rule(css, '.product-form__chip');
    expect(body).toMatch(/min-height:\s*var\(--control-height\)/);
    expect(body).toMatch(/overflow-wrap:\s*anywhere/);
    expect(body).toMatch(/max-width:\s*100%/);
  });

  it('a checkbox row is a control-height label, and the box inside it does not stretch', () => {
    expect(rule(css, '.product-form__check')).toMatch(/min-height:\s*var\(--control-height\)/);
    const box = rule(css, '.product-form__check input');
    expect(box).toMatch(/width:\s*1\.25rem/);
    expect(box).toMatch(/flex:\s*none/);
  });

  it('the checkbox override outranks the field rule that makes inputs full width', () => {
    const body = rule(css, '.product-form__field .product-form__check input');
    expect(body).toMatch(/width:\s*1\.25rem/);
  });

  it('the chips do not reuse the product list\'s .chip class', () => {
    expect(rulesOf(css).some((r) => r.selectors.includes('.chip'))).toBe(false);
  });
});

describe('what the new rules must not do', () => {
  it('there is no fixed or sticky positioning, so no fixed action bar', () => {
    expect(css).not.toMatch(/position:\s*(fixed|sticky)/);
  });

  it('a field-level problem uses the danger color token', () => {
    expect(rule(css, '.product-form__error')).toMatch(/color:\s*var\(--color-danger-fg\)/);
  });

  it('the new rules use design tokens for color and size, not literals', () => {
    const added = css.slice(css.indexOf('.product-form__columns'));
    expect(added).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(added).not.toMatch(/rgba?\(/);
    // A 1px hairline border is fine; any other pixel size should be a token or a rem.
    expect(added).not.toMatch(/(?<![\w.])(?!1px\b)\d+(?:\.\d+)?px\b/);
  });
});
