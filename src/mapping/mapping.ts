import type { HubSpotProperty, MappingDoc, MappingProblem, StripeCustomer, StripeCustomerChange, Transform } from '../core/types.ts';
import { same } from './reconcile.ts';
import type { Owner } from './reconcile.ts';

/** Reads a dot path. undefined when any step is missing. */
function read(source: unknown, path: string): unknown {
  let value = source;
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** False only when a key is really absent. A null parent ("address": null) may still hold the path, so it counts. */
function hasPath(sample: unknown, path: string): boolean {
  let value = sample;
  for (const [i, key] of path.split('.').entries()) {
    if (value === null && i > 0) return true;
    if (value === null || typeof value !== 'object' || !(key in value)) return false;
    value = (value as Record<string, unknown>)[key];
  }
  return true;
}

// ponytail: Stripe's lists as documented; a currency Stripe adds later is treated as two-decimal until it is listed here.
const ZERO_DECIMAL = ['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'];
const THREE_DECIMAL = ['BHD', 'JOD', 'KWD', 'OMR', 'TND'];

/** Gives '' when there is nothing to write: no last name, or a number transform on something that is not a number. */
function transform(value: unknown, t: Transform, currency: unknown): string {
  const code = String(currency).toUpperCase();
  const decimals = ZERO_DECIMAL.includes(code) ? 0 : THREE_DECIMAL.includes(code) ? 3 : 2;
  const text = String(value).trim();
  const space = text.indexOf(' ');
  const num = Number(value);
  switch (t) {
    case 'identity':
      return String(value);
    case 'upper':
      return text.toUpperCase();
    case 'lower':
      return text.toLowerCase();
    case 'first_name':
      return space < 0 ? text : text.slice(0, space);
    case 'last_name':
      return space < 0 ? '' : text.slice(space + 1).trim();
    // Stripe amounts are in the currency's smallest unit; two decimals when the source names no currency.
    case 'cents_to_units':
      return Number.isFinite(num) ? (num / 10 ** decimals).toFixed(decimals) : '';
    case 'unix_to_ms':
      return Number.isFinite(num) ? String(num * 1000) : '';
  }
}

export function applyMapping(doc: MappingDoc, source: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of doc.fields) {
    const value = read(source, field.from);
    // An object here means the path stops short ("address"); writing "[object Object]" helps nobody.
    if (value == null || value === '' || typeof value === 'object') continue;
    const result = transform(value, field.transform ?? 'identity', read(source, 'currency'));
    if (result !== '') out[field.to] = result;
  }
  return { ...out, ...doc.constants };
}

/** What Slipway can change in Stripe: these fields of a customer, and nothing of a payment. */
const CHANGEABLE = ['name', 'email', 'phone', 'address.city', 'address.country'];
const changeable = (doc: MappingDoc) => (doc.flow === 'customer_to_contact' ? CHANGEABLE : []);

/**
 * The other way round: what to change on `customer` so that the mapping gives the values of its contact. `contact` holds
 * all of them or only the changed ones; a field that is not in it stays as it is. A value that the mapping gives already is
 * no change. First and last name are joined into one. What cannot be turned back is left out: `validateMapping` reports it.
 */
export function turnBack(doc: MappingDoc, contact: Record<string, string>, customer: StripeCustomer): StripeCustomerChange {
  const change: StripeCustomerChange = {};
  const mapped = applyMapping(doc, customer);
  const now = (name: string) => (Object.hasOwn(mapped, name) ? mapped[name]! : '');
  const wanted = (name: string) => (Object.hasOwn(contact, name) ? contact[name]! : now(name));
  for (const path of changeable(doc)) {
    const fields = doc.fields.filter((f) => f.from === path);
    const changed = fields.filter((f) => !same(f.to, wanted(f.to), now(f.to)));
    const whole = changed.find((f) => (f.transform ?? 'identity') === 'identity');
    const first = fields.find((f) => f.transform === 'first_name');
    const last = fields.find((f) => f.transform === 'last_name');
    const held = String(read(customer, path) ?? '');
    let value: string;
    if (whole) value = wanted(whole.to);
    else if (first && last && (changed.includes(first) || changed.includes(last))) {
      value = [first, last].map((f) => wanted(f.to).trim()).filter(Boolean).join(' ');
      // The mapping takes the second word of a first name for the last name. Without this, "Mary Ann" would be added again
      // at every sync, and the name would never stop growing.
      if (!changed.includes(last) && `${held.trim()} `.startsWith(`${wanted(first.to).trim().toWellFormed()} `)) continue;
    } else continue;
    value = value.toWellFormed(); // half an emoji cannot be sent
    if (value === held) continue;
    const part = path.split('.')[1] as 'city' | 'country' | undefined;
    if (part) change.address = { ...change.address, [part]: value };
    else change[path as 'name' | 'email' | 'phone'] = value;
  }
  return change;
}

/** Why a field that HubSpot may change cannot be turned back into its Stripe field, or null when it can. */
function cannotTurnBack(doc: MappingDoc, name: string, settings: Record<string, Owner>): string | null {
  const field = doc.fields.find((f) => f.to === name);
  if (!field) return `"${name}" cannot be turned back: no Stripe field is mapped to it`;
  if (!changeable(doc).includes(field.from)) return `"${name}" cannot be turned back: Slipway does not change "${field.from}" in Stripe`;
  // The fields that flow back into the same Stripe field: one unchanged value, or the two halves of a name.
  const owner = (to: string) => (Object.hasOwn(settings, to) ? settings[to] : 'stripe');
  const into = doc.fields.filter((f) => f.from === field.from && owner(f.to) !== 'stripe');
  const how = into.map((f) => f.transform ?? 'identity').sort().join();
  if (how === 'identity' || (how === 'first_name,last_name' && into.every((f) => owner(f.to) === owner(name)))) return null;
  return `"${name}" cannot be turned back into "${field.from}": that takes one field with the value as it is, or a first and a last name with the same setting`;
}

const TEXT_ONLY: Transform[] = ['first_name', 'last_name', 'upper', 'lower'];

/** `settings` says who may change each HubSpot field, as in `reconcile`; a field without one is Stripe's. */
export function validateMapping(
  doc: MappingDoc,
  properties: HubSpotProperty[],
  samples: unknown[],
  settings: Record<string, Owner> = {},
): MappingProblem[] {
  const problems: MappingProblem[] = [];
  const byName = new Map(properties.map((p) => [p.name, p]));
  const written = new Set<string>();

  /** Checks one target, for a field or a constant. Returns the property only when it can be written. */
  const target = (name: string): HubSpotProperty | undefined => {
    if (written.has(name)) {
      problems.push({ field: name, problem: `more than one entry writes to "${name}"` });
      return undefined;
    }
    written.add(name);
    const prop = byName.get(name);
    if (!prop) problems.push({ field: name, problem: `HubSpot has no property "${name}"` });
    else if (prop.modificationMetadata?.readOnlyValue) problems.push({ field: name, problem: `"${name}" is read-only in HubSpot` });
    else return prop;
    return undefined;
  };

  for (const field of doc.fields) {
    const t = field.transform ?? 'identity';
    const prop = target(field.to);
    if (prop) {
      const isNumber = prop.type === 'number';
      const sampleIsText = samples.some((s) => {
        const v = read(s, field.from);
        return v != null && v !== '' && !Number.isFinite(Number(v));
      });
      if (t === 'cents_to_units' && !isNumber) {
        problems.push({ field: field.to, problem: `cents_to_units gives a number but "${field.to}" is a ${prop.type} property` });
      } else if (t === 'unix_to_ms' && !['number', 'date', 'datetime'].includes(prop.type)) {
        problems.push({ field: field.to, problem: `unix_to_ms gives a timestamp but "${field.to}" is a ${prop.type} property` });
      } else if (isNumber && (TEXT_ONLY.includes(t) || (t === 'identity' && sampleIsText))) {
        problems.push({ field: field.to, problem: `"${field.to}" is a number property but "${field.from}" gives text` });
      }
    }
    if (samples.length > 0 && !samples.some((s) => hasPath(s, field.from))) {
      problems.push({ field: field.from, problem: `no sample record has "${field.from}"` });
    }
  }
  for (const name of Object.keys(doc.constants ?? {})) target(name);
  for (const [name, owner] of Object.entries(settings)) {
    const problem = owner === 'stripe' ? null : cannotTurnBack(doc, name, settings);
    if (problem) problems.push({ field: name, problem });
  }
  return problems;
}

export function defaultMappings(): { customer_to_contact: MappingDoc; payment_to_deal: MappingDoc } {
  return {
    customer_to_contact: {
      flow: 'customer_to_contact',
      version: 1,
      matchBy: 'email',
      fields: [
        { from: 'id', to: 'stripe_customer_id' },
        { from: 'email', to: 'email' },
        { from: 'name', to: 'firstname', transform: 'first_name' },
        { from: 'name', to: 'lastname', transform: 'last_name' },
        { from: 'phone', to: 'phone' },
        { from: 'address.city', to: 'city' },
        { from: 'address.country', to: 'country' },
      ],
    },
    payment_to_deal: {
      flow: 'payment_to_deal',
      version: 1,
      fields: [
        { from: 'id', to: 'stripe_payment_intent_id' },
        { from: 'amount', to: 'amount', transform: 'cents_to_units' },
        { from: 'currency', to: 'deal_currency_code', transform: 'upper' },
        { from: 'description', to: 'dealname' },
        { from: 'created', to: 'closedate', transform: 'unix_to_ms' },
      ],
      constants: { dealstage: 'closedwon', pipeline: 'default' },
    },
  };
}
