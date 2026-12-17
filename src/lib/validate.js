'use strict';
const { badRequest } = require('./util');

/**
 * Tiny schema validator. Schema: { field: { type, required, min, max, pattern, enum, trim } }
 * Returns a clean object containing only declared fields.
 */
function validate(input, schema) {
  const out = {};
  const errors = {};
  const src = input && typeof input === 'object' ? input : {};
  for (const [key, rule] of Object.entries(schema)) {
    let v = src[key];
    if (typeof v === 'string' && rule.trim !== false) v = v.trim();
    const empty = v === undefined || v === null || v === '';
    if (empty) {
      if (rule.required) errors[key] = `${rule.label || key} is required`;
      else if (rule.default !== undefined) out[key] = rule.default;
      continue;
    }
    switch (rule.type) {
      case 'string':
        if (typeof v !== 'string') { errors[key] = `${rule.label || key} must be text`; continue; }
        if (rule.min && v.length < rule.min) { errors[key] = `${rule.label || key} must be at least ${rule.min} characters`; continue; }
        if (rule.max && v.length > rule.max) { errors[key] = `${rule.label || key} must be at most ${rule.max} characters`; continue; }
        if (rule.pattern && !rule.pattern.test(v)) { errors[key] = rule.message || `${rule.label || key} is invalid`; continue; }
        break;
      case 'int': {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isInteger(n)) { errors[key] = `${rule.label || key} must be a whole number`; continue; }
        if (rule.min !== undefined && n < rule.min) { errors[key] = `${rule.label || key} must be ≥ ${rule.min}`; continue; }
        if (rule.max !== undefined && n > rule.max) { errors[key] = `${rule.label || key} must be ≤ ${rule.max}`; continue; }
        v = n; break;
      }
      case 'number': {
        const n = typeof v === 'number' ? v : Number(v);
        if (!Number.isFinite(n)) { errors[key] = `${rule.label || key} must be a number`; continue; }
        if (rule.min !== undefined && n < rule.min) { errors[key] = `${rule.label || key} out of range`; continue; }
        if (rule.max !== undefined && n > rule.max) { errors[key] = `${rule.label || key} out of range`; continue; }
        v = n; break;
      }
      case 'bool':
        v = v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
        break;
      case 'enum':
        if (!rule.enum.includes(v)) { errors[key] = `${rule.label || key} must be one of ${rule.enum.join(', ')}`; continue; }
        break;
      case 'date':
        if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) { errors[key] = `${rule.label || key} must be a date (YYYY-MM-DD)`; continue; }
        break;
      case 'array':
        if (!Array.isArray(v)) { errors[key] = `${rule.label || key} must be a list`; continue; }
        if (rule.max && v.length > rule.max) { errors[key] = `${rule.label || key} has too many entries`; continue; }
        if (rule.min && v.length < rule.min) { errors[key] = `${rule.label || key} needs at least ${rule.min} entr${rule.min === 1 ? 'y' : 'ies'}`; continue; }
        break;
      default: break;
    }
    out[key] = v;
  }
  if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields', errors);
  return out;
}

const patterns = {
  phone: /^[6-9]\d{9}$/,
  pincode: /^[1-9]\d{5}$/,
  email: /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i,
  name: /^[\p{L} .'-]{2,120}$/u,
};

module.exports = { validate, patterns };
