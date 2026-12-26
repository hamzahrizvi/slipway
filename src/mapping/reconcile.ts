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

/**
 * Decides what to write after a change on Stripe, HubSpot or both. No network, no database.
 * `base` is what both sides held at the last sync (a missing key means nothing is remembered); '' is an empty value.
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
    const s = stripe[field] ?? '';
    const h = hubspot[field] ?? '';
    const b = base[field];
    const settle = (winner: 'stripe' | 'hubspot') => {
      if (winner === 'stripe' && h !== s) out.toHubspot[field] = s;
      if (winner === 'hubspot' && s !== h) out.toStripe[field] = h;
      out.remember[field] = winner === 'stripe' ? s : h;
    };

    if (b === undefined) {
      // First sync: Stripe leads. An empty Stripe value wipes nothing: if HubSpot has one, nothing is remembered.
      if (s !== '' || h === '') settle('stripe');
    } else if (owner !== 'both') {
      settle(owner);
    } else if (s === b || s === h) {
      settle(s === b ? 'hubspot' : 'stripe'); // one side changed, or both changed alike (then either is right)
    } else if (h === b) {
      settle('stripe');
    } else if (policy === 'ask') {
      out.remember[field] = b;
      out.ask.push({ field, stripe: s, hubspot: h });
    } else {
      settle(policy === 'stripe_wins' ? 'stripe' : 'hubspot');
    }
  }
  return out;
}
