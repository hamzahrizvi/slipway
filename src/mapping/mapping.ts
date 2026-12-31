import type { HubSpotProperty, MappingDoc, MappingProblem, Transform } from '../core/types.ts';
import type { Owner, Remembered } from './reconcile.ts';

/** Reads a dot path. undefined when it is really missing; null when it, or a parent ("address": null), is empty. */
export function read(source: unknown, path: string): unknown {
  let value = source;
  for (const key of path.split('.')) {
    if (value === null) return null;
    if (typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Whether the source says anything about this field. Metadata has no key left for a value that was emptied. */
export const wasRead = (source: unknown, path: string): boolean =>
  read(source, path) !== undefined || (path.startsWith('metadata.') && read(source, 'metadata') !== undefined);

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
    if (value == null || typeof value === 'object' || !String(value).trim()) continue;
    const result = transform(value, field.transform ?? 'identity', read(source, 'currency'));
    if (result !== '') out[field.to] = result;
  }
  return { ...out, ...doc.constants };
}

/**
 * What the one-way sync writes to HubSpot: the values that Stripe has, and '' for a field that Stripe had a value for and has
 * no more. It had one when that is remembered from the last sync, or when an earlier try may have written one (`sent`, by
 * HubSpot field). A field that Stripe is not known to have had is left out, so what someone typed there in HubSpot stays.
 * `reconcile` decides the same for a field that is Stripe's.
 */
export function oneWay(doc: MappingDoc, source: unknown, remembered: Remembered | null, sent: string[] = []): Record<string, string> {
  const had = (to: string) => sent.includes(to) || (!!remembered && Object.hasOwn(remembered.stripe, to) && !!remembered.stripe[to]);
  const emptied = doc.fields.filter((f) => had(f.to) && wasRead(source, f.from)).map((f) => [f.to, '']);
  return { ...Object.fromEntries(emptied), ...applyMapping(doc, source) };
}

/** What Slipway can change in Stripe: these fields of a customer, and nothing of a payment. */
export const CHANGEABLE = ['name', 'email', 'phone', 'address.city', 'address.country'];
const changeable = (doc: MappingDoc) => (doc.flow === 'customer_to_contact' ? CHANGEABLE : []);

/** Why a field that HubSpot may change cannot be turned back into its Stripe field, or null when it can. */
export function cannotTurnBack(doc: MappingDoc, name: string, settings: Record<string, Owner>): string | null {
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
    if (samples.length > 0 && samples.every((s) => read(s, field.from) === undefined)) {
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
