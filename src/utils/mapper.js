'use strict';

/** DB row -> API JSON: camelCase keys, money as Number, ISO UTC dates, undefined -> null. */

const toCamel = (key) => key.replace(/_+([a-z0-9])/g, (_, c) => c.toUpperCase());

function toMoney(value) {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function toIso(value) {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
}

const keySet = (keys) => new Set((keys || []).flatMap((k) => [k, toCamel(k)]));

/**
 * Convert one row, nested JSON included.
 * @param {{ money?: string[], dates?: string[], omit?: string[] }} [opts]
 *   dates: timestamps stored as strings (json_agg); JS Dates convert anyway.
 *   omit:  keys to drop, e.g. password_hash.
 */
function mapRow(row, opts = {}) {
  if (row === null || row === undefined) return null;
  const money = keySet(opts.money);
  const dates = keySet(opts.dates);
  const omit = keySet(opts.omit);

  const convert = (value, key) => {
    if (value === undefined || value === null) return null;
    if (key !== null && money.has(key)) return toMoney(value);
    if ((key !== null && dates.has(key)) || value instanceof Date) return toIso(value);
    if (Array.isArray(value)) return value.map((v) => convert(v, null));
    if (isPlainObject(value)) return mapObject(value);
    return value;
  };

  const mapObject = (obj) => {
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
      if (omit.has(key)) continue;
      out[toCamel(key)] = convert(value, key);
    }
    return out;
  };

  return mapObject(row);
}

function mapRows(rows, opts) {
  return (rows || []).map((row) => mapRow(row, opts));
}

module.exports = { toCamel, toMoney, toIso, mapRow, mapRows };
