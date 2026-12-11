// Money for display. The shop trades in rupees, so amounts are shown as rupees with
// two decimals and Indian digit grouping (₹12,34,567.50). Pure: no React, no database.

const rupees = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

/**
 * @param {unknown} value
 * @returns {string} e.g. "₹10.63", or '' when the value is not a finite number (a screen
 *   should not print "NaN" or "Infinity" as money).
 */
export function formatMoney(value) {
  return typeof value === 'number' && Number.isFinite(value) ? rupees.format(value) : '';
}

/**
 * A number as the plain text to put in a price box: no symbol, no grouping, at most two
 * decimals ("10.63", "10", "10.5").
 *
 * @param {number} value
 * @returns {string}
 */
export function toPriceInputText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(Math.round((value + Number.EPSILON) * 100) / 100) : '';
}
