// The product page's category, chips, unit and notes (#33A slice 4c), at the CSS level.
// Read-only content: nothing here is a control, so the rules are about wrapping long text,
// keeping to the design tokens, and not turning chips into things that look clickable.
// Each assertion is scoped to the selector whose invariant it protects.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const raw = readFileSync(new URL('./product-detail.css', import.meta.url), 'utf8');
const marker = raw.indexOf('#33A: where the product fits');
expect(marker, 'the 4c block exists').toBeGreaterThan(0);
// From the start of the block's own header comment, so that comment is stripped with the rest.
const start = raw.lastIndexOf('/*', marker);
const block = raw.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');

const rulesOf = (text) =>
  [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
    selectors: selector.split(',').map((s) => s.trim()),
    body
  }));

function rule(selector) {
  const found = rulesOf(block).find((r) => r.selectors.includes(selector));
  expect(found, `rule "${selector}"`).toBeDefined();
  return found.body;
}

describe('the chips', () => {
  it('are a wrapping row with no list bullets or indent', () => {
    const body = rule('.product-detail__chips');
    expect(body).toMatch(/display:\s*flex/);
    expect(body).toMatch(/flex-wrap:\s*wrap/);
    expect(body).toMatch(/list-style:\s*none/);
    expect(body).toMatch(/padding:\s*0/);
  });

  it('wrap a long name inside the chip instead of widening the page, and are drawn with tokens', () => {
    const body = rule('.product-detail__chip');
    expect(body).toMatch(/overflow-wrap:\s*anywhere/);
    expect(body).toMatch(/max-width:\s*100%/);
    expect(body).toMatch(/border:\s*1px solid var\(--color-border\)/);
    expect(body).toMatch(/border-radius:\s*var\(--radius-full\)/);
    expect(body).toMatch(/background:\s*var\(--color-surface-muted\)/);
  });

  it('do not look clickable: no pointer cursor, no hover or active state', () => {
    expect(rule('.product-detail__chip')).not.toMatch(/cursor/);
    expect(rulesOf(block).some((r) => r.selectors.some((s) => s.startsWith('.product-detail__chip:')))).toBe(false);
  });
});

describe('the unit and the labels', () => {
  it('the unit is secondary text that wraps', () => {
    const body = rule('.product-detail__unit');
    expect(body).toMatch(/color:\s*var\(--color-text-secondary\)/);
    expect(body).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it('a label above a group is secondary, helper-sized text', () => {
    const body = rule('.product-detail__meta-label');
    expect(body).toMatch(/color:\s*var\(--color-text-secondary\)/);
    expect(body).toMatch(/font-size:\s*var\(--font-size-helper\)/);
  });
});

describe('the notes', () => {
  it('keep the line breaks the user typed and wrap long words', () => {
    const body = rule('.product-detail__notes p');
    expect(body).toMatch(/white-space:\s*pre-wrap/);
    expect(body).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

describe('what the new rules must not do', () => {
  it('use tokens, not literal colors or pixel sizes (a 1px hairline is fine)', () => {
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(block).not.toMatch(/rgba?\(/);
    expect(block).not.toMatch(/(?<![\w.])(?!1px\b)\d+(?:\.\d+)?px\b/);
  });

  it('add no positioning: nothing here can interfere with the fixed action bar', () => {
    expect(block).not.toMatch(/position:/);
  });
});
