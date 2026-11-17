'use strict';

// Scanned-value normalization shared by barcode lookups. Mirrors the app's
// lib/core/scanning/barcode_normalizer.dart so a value typed, scanned by a
// camera, or sent by a keyboard-wedge scanner resolves the same way.
//   - trims whitespace
//   - drops a leading AIM symbology identifier (e.g. "]C1", "]E0", "]Q3", "]d2")
//   - removes control characters, incl. the GS1 FNC1/GS separator (0x1D)
function normalizeBarcode(raw) {
  let s = String(raw ?? '').trim();
  s = s.replace(/^\][A-Za-z][0-9A-Za-z]/, '');
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001F\u007F]/g, '');
  return s.trim();
}

// UPC-A (12 digits) and EAN-13 with a leading 0 are the same item; scanners
// and labels report either form. Returns every equivalent spelling to match.
function barcodeVariants(code) {
  const out = new Set([code]);
  if (/^\d{12}$/.test(code)) out.add(`0${code}`);
  if (/^0\d{12}$/.test(code)) out.add(code.slice(1));
  return [...out];
}

module.exports = { normalizeBarcode, barcodeVariants };
