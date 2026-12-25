import type { HubSpotProperty, MappingDoc, MappingProblem, Transform } from '../core/types.ts';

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

/** Gives '' when there is nothing to write: no last name, or a number transform on something that is not a number. */
function transform(value: unknown, t: Transform): string {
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
    // ponytail: assumes a two-decimal currency; zero-decimal ones (JPY) need a per-currency table.
    case 'cents_to_units':
      return Number.isFinite(num) ? (num / 100).toFixed(2) : '';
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
    const result = transform(value, field.transform ?? 'identity');
    if (result !== '') out[field.to] = result;
  }
  return { ...out, ...doc.constants };
}

const TEXT_ONLY: Transform[] = ['first_name', 'last_name', 'upper', 'lower'];

export function validateMapping(doc: MappingDoc, properties: HubSpotProperty[], samples: unknown[]): MappingProblem[] {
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
