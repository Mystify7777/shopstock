import { describe, it, expect } from 'vitest';
import { formatMoney, toPriceInputText } from './money.js';

describe('formatMoney', () => {
  it.each([
    [10.63, '₹10.63'],
    [8.5, '₹8.50'],
    [10, '₹10.00'],
    [0, '₹0.00'],
    [1234.5, '₹1,234.50'],
    [1234567.5, '₹12,34,567.50'],
    [0.005, '₹0.01'],
    [-5, '-₹5.00']
  ])('%s -> %s', (value, expected) => {
    expect(formatMoney(value)).toBe(expected);
  });

  it('is empty for anything that is not a finite number, rather than printing NaN or Infinity as money', () => {
    for (const bad of [NaN, Infinity, -Infinity, null, undefined, '10', {}, true]) expect(formatMoney(bad)).toBe('');
  });
});

describe('toPriceInputText', () => {
  it.each([
    [10.63, '10.63'],
    [10, '10'],
    [10.5, '10.5'],
    [10.625, '10.63'],
    [0, '0'],
    [64.5833333, '64.58']
  ])('%s -> %s', (value, expected) => {
    expect(toPriceInputText(value)).toBe(expected);
  });

  it('is empty for anything that is not a finite number', () => {
    for (const bad of [NaN, Infinity, null, undefined, '10']) expect(toPriceInputText(bad)).toBe('');
  });

  it('what it returns parses back to the same price the form would send', () => {
    for (const value of [10.63, 10, 64.58, 0.5]) expect(Number(toPriceInputText(value))).toBe(value);
  });
});
