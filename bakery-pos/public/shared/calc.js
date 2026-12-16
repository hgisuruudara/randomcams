// Shared money and tax maths. Used by the browser app and by the server,
// so both always agree on totals. All amounts are integer cents.
// Prices include tax (GST/VAT inclusive), as on most cafe receipts.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PosCalc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function lineTotal(line) {
    if (line.free) return 0;
    return Math.round((Number(line.qty) || 0) * (Number(line.unit_price) || 0));
  }

  // discount: { type: 'amount' (value in cents) | 'percent' (value 0-100) | null, value, note }
  // fee: a fixed amount added after the discount, the card payment fee (cents). The tax
  // figures share it across the tax rates of the order in proportion to each rate's
  // amount, the same way as the discount.
  function computeTotals(lines, discount, fee) {
    const subtotal = lines.reduce((s, l) => s + lineTotal(l), 0);
    let discountAmount = 0;
    if (discount && discount.type === 'amount') {
      discountAmount = Math.round(Number(discount.value) || 0);
    } else if (discount && discount.type === 'percent') {
      const pct = Math.min(100, Math.max(0, Number(discount.value) || 0));
      discountAmount = Math.round((subtotal * pct) / 100);
    }
    discountAmount = Math.max(0, Math.min(discountAmount, subtotal));
    const cardFee = Math.max(0, Math.round(Number(fee) || 0));
    const itemsTotal = subtotal - discountAmount;
    const total = itemsTotal + cardFee;

    // Gross per tax rate, then share the order discount across rates
    // in proportion to their gross, so the tax figures stay correct.
    const byRate = new Map();
    for (const l of lines) {
      const r = Number(l.tax_rate) || 0;
      byRate.set(r, (byRate.get(r) || 0) + lineTotal(l));
    }
    const rates = [...byRate.keys()].sort((a, b) => b - a);
    const taxes = [];
    let allocated = 0;
    let feeAllocated = 0;
    const last = rates.length - 1;
    const afterDiscount = rates.map((rate, i) => {
      const gross0 = byRate.get(rate);
      let share = 0;
      if (subtotal > 0) {
        share = i === last ? discountAmount - allocated : Math.round((discountAmount * gross0) / subtotal);
      }
      allocated += share;
      return gross0 - share;
    });
    rates.forEach((rate, i) => {
      let feeShare = 0;
      if (cardFee) {
        feeShare = i === last ? cardFee - feeAllocated : itemsTotal > 0 ? Math.round((cardFee * afterDiscount[i]) / itemsTotal) : 0;
      }
      feeAllocated += feeShare;
      const gross = afterDiscount[i] + feeShare;
      const tax = Math.round((gross * rate) / (100 + rate));
      taxes.push({ rate, gross, tax, net: gross - tax });
    });
    const taxTotal = taxes.reduce((s, t) => s + t.tax, 0);
    return { subtotal, discountAmount, fee: cardFee, total, taxes, taxTotal };
  }

  function formatMoney(cents, symbol) {
    const neg = cents < 0;
    const v = Math.abs(Math.round(cents || 0));
    const s = Math.floor(v / 100) + '.' + String(v % 100).padStart(2, '0');
    return (neg ? '-' : '') + (symbol || '') + s;
  }

  // "12,5" or "12.5" -> 12.5. Phones set to Finnish type a comma for the decimal point.
  // When there is a dot as well, commas group thousands ("1,250.50"). Spaces and a
  // currency sign are ignored. Returns NaN for bad input.
  function parseNumber(text) {
    if (typeof text === 'number') return text;
    let t = String(text == null ? '' : text).replace(/[\s\u00a0\u202f]/g, '');
    t = t.includes('.') ? t.replace(/,/g, '') : t.replace(/,/g, '.');
    t = t.replace(/[^0-9.\-]/g, '');
    if (!/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return NaN;
    return parseFloat(t);
  }

  // "12.50" or "12,50" -> 1250. Returns NaN for bad input.
  function parseMoney(text) {
    if (typeof text === 'number') return Math.round(text * 100);
    const n = parseNumber(text);
    return Number.isFinite(n) ? Math.round(n * 100) : NaN;
  }

  return { lineTotal, computeTotals, formatMoney, parseMoney, parseNumber };
});
