/** Who may change a field: Stripe only, HubSpot only, or both. */
export type Owner = 'stripe' | 'hubspot' | 'both';
/** What decides when both sides changed a shared field to different values. */
export type Policy = 'stripe_wins' | 'hubspot_wins' | 'ask';

export interface Reconciled {
  /** Field to value to write. '' empties the field. */
  toStripe: Record<string, string>;
  toHubspot: Record<string, string>;
  /** The values to remember as "both sides held this at the last sync". A field with nothing to remember is absent. */
  remember: Record<string, string>;
  /** Fields that wait for a person, with what each side holds. Neither side is written for them. */
  ask: { field: string; stripe: string; hubspot: string }[];
}

/** The value of a field, or undefined when it was not read. A field may be called "constructor", which every object seems to have. */
const held = (values: Record<string, string>, field: string): string | undefined =>
  Object.hasOwn(values, field) ? values[field] : undefined;

/** One value to both sides: HubSpot keeps emails in small letters, and half an emoji is sent to Stripe as a replacement sign. */
export function same(field: string, a: string, b: string): boolean {
  const form = (v: string) => (field === 'email' ? v.toLowerCase() : v).toWellFormed();
  return form(a) === form(b);
}

/**
 * Decides what to write after a change on Stripe, HubSpot or both. No network, no database.
 * `base` is what both sides held at the last sync (a missing key means nothing is remembered). In `stripe` and `hubspot`
 * '' is an empty value, and a missing key a field that was not read: it is written to neither side.
 * A side that still holds the remembered value counts as unchanged, so our own write coming back is no change.
 */
export function reconcile(
  settings: Record<string, Owner>,
  base: Record<string, string>,
  stripe: Record<string, string>,
  hubspot: Record<string, string>,
  policy: Policy,
): Reconciled {
  const out: Reconciled = { toStripe: {}, toHubspot: {}, remember: {}, ask: [] };
  for (const [field, owner] of Object.entries(settings)) {
    const s = held(stripe, field);
    const h = held(hubspot, field);
    const b = held(base, field);
    const keep = () => {
      if (b !== undefined) out.remember[field] = b;
    };
    if (s === undefined || h === undefined) {
      keep();
      continue;
    }
    const settle = (winner: 'stripe' | 'hubspot') => {
      if (!same(field, s, h)) {
        if (winner === 'stripe') out.toHubspot[field] = s;
        else out.toStripe[field] = h;
      }
      out.remember[field] = winner === 'stripe' ? s : h;
    };

    if (b === undefined && (s === '') !== (h === '')) {
      // First sync, one side empty: the filled side fills it if it may, and an empty value wipes nothing.
      const filled = s === '' ? 'hubspot' : 'stripe';
      if (owner === 'both' || owner === filled) settle(filled);
    } else if (owner !== 'both') {
      settle(owner);
    } else if (same(field, s, h)) {
      settle('stripe'); // nothing changed, or both changed alike
    } else if (b !== undefined && same(field, s, b)) {
      settle('hubspot');
    } else if (b !== undefined && same(field, h, b)) {
      settle('stripe');
    } else if (policy === 'ask') {
      keep();
      out.ask.push({ field, stripe: s, hubspot: h });
    } else {
      settle(policy === 'stripe_wins' ? 'stripe' : 'hubspot');
    }
  }
  return out;
}
