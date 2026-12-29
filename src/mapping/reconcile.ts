import type { FieldMap, MappingDoc, StripeCustomer, StripeCustomerChange } from '../core/types.ts';
import { applyMapping, cannotTurnBack, read } from './mapping.ts';

/** Who may change a field: Stripe only, HubSpot only, or both. */
export type Owner = 'stripe' | 'hubspot' | 'both';
/** What decides when both sides changed a shared field to different values. */
export type Policy = 'stripe_wins' | 'hubspot_wins' | 'ask';

/** A contact's values by HubSpot property. '' and null are empty; a missing key is a field that was not read. */
type Values = Record<string, string | null>;
/** What each side held at the last sync, as `links.remembered` keeps it: Stripe's values as the mapping gives them. */
export interface Remembered { stripe: Record<string, string>; hubspot: Record<string, string> }

export interface Reconciled {
  /** '' empties a field. */
  toStripe: StripeCustomerChange;
  toHubspot: Record<string, string>;
  /**
   * What each side holds once both writes went through. When HubSpot kept an old value (an email that waits for another
   * contact), the caller remembers that one instead. A field with nothing to remember is absent.
   */
  remember: Remembered;
  /** What waits for a person, with the value of each side. Neither side is written for it. A first and last name are one: `name`. */
  ask: { field: string; stripe: string; hubspot: string }[];
}

/** What is decided as one value: a field, or a first and a last name together. */
type Unit = [FieldMap] | [first: FieldMap, last: FieldMap];

// ISO 3166-1, the 249 codes given to a country or area.
// ponytail: a code given out later, or one that only Stripe knows (XK), waits for a person until it is listed here.
const COUNTRIES = new Set((
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD ' +
  'CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF ' +
  'GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN ' +
  'KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA ' +
  'NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI ' +
  'SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI ' +
  'VN VU WF WS YE YT ZA ZM ZW').split(' '));
/** The most characters Stripe takes, by its field. A longer value may cost the contact's other changes too. */
const LIMITS: Record<string, number> = { name: 256, email: 512, phone: 20 };
const isCountry = (unit: Unit) => unit[0].from === 'address.country';

/** The value of a unit, '' when it is empty, or undefined when it, or one half of the name, was not read. */
function whole(values: Values, unit: Unit): string | undefined {
  // A field may be called "constructor", which every object seems to have.
  const parts = unit.map((f) => (Object.hasOwn(values, f.to) ? values[f.to] : undefined));
  if (parts.includes(undefined)) return undefined;
  const value = parts.length === 1 ? (parts[0] ?? '') : parts.map((p) => (p ?? '').trim()).filter(Boolean).join(' ');
  return value.trim() && value;
}

/** One value to both sides, though not written alike. */
function same(unit: Unit, a: string, b: string): boolean {
  const form = (v: string) => {
    if (unit.length === 2) v = v.replace(/\s+/g, ' ');
    else if (unit[0].to === 'email') v = v.toLowerCase(); // HubSpot keeps emails in small letters
    else if (isCountry(unit)) v = v.trim().toUpperCase();
    return v.toWellFormed(); // half an emoji is sent to Stripe as a replacement sign
  };
  return form(a) === form(b);
}

/**
 * Decides everything about a customer and its contact after a change on Stripe, HubSpot or both: the two-way rules in
 * SPEC.md. No network, no database. `settings` goes by HubSpot property; a field without one is Stripe's. A side that still
 * holds what is remembered for it counts as unchanged, so our own write coming back is no change.
 */
export function reconcile(
  doc: MappingDoc,
  settings: Record<string, Owner>,
  policy: Policy,
  remembered: Remembered | null,
  customer: StripeCustomer,
  contact: Values,
): Reconciled {
  const out: Reconciled = { toStripe: {}, toHubspot: {}, remember: { stripe: {}, hubspot: {} }, ask: [] };
  const owner = (f: FieldMap): Owner => (Object.hasOwn(settings, f.to) ? settings[f.to]! : 'stripe');

  const units = doc.fields.flatMap((f): Unit[] => {
    // Of two first names from one value (a nickname), HubSpot's own field is the half.
    const half = (t: string, own: string) => {
      const all = doc.fields.filter((g) => g.transform === t && g.from === f.from && owner(g) === owner(f));
      return all.find((g) => g.to === own) ?? all[0];
    };
    const [first, last] = [half('first_name', 'firstname'), half('last_name', 'lastname')];
    if (!first || !last || (f !== first && f !== last)) return [[f]];
    return f === first ? [[first, last]] : [];
  });
  // What may flow back goes first: a field that Stripe fills from the same value then gets the new one.
  units.sort((a, b) => Number(owner(a[0]) === 'stripe') - Number(owner(b[0]) === 'stripe'));

  /** What Stripe holds by HubSpot property, with '' for an empty field. */
  const mapped = (c: StripeCustomer): Record<string, string> => {
    const values = applyMapping({ ...doc, constants: {} }, c);
    return Object.fromEntries(doc.fields.filter((f) => read(c, f.from) !== undefined)
      .map(({ to }) => [to, Object.hasOwn(values, to) ? values[to]! : '']));
  };
  let after = customer; // as Stripe will hold it
  let inStripe = mapped(after);

  for (const unit of units) {
    const s = whole(inStripe, unit);
    const h = whole(contact, unit);
    const was = { s: whole(remembered?.stripe ?? {}, unit), h: whole(remembered?.hubspot ?? {}, unit) };
    const who = owner(unit[0]);
    const [first, last] = unit;
    const firstName = (values: Values) => (values[first.to] ?? '').trim();

    // 'first name': Stripe's goes to HubSpot, whose last name stays. 'joined': and the two together go to Stripe.
    const decide = (): 'nothing' | 'alike' | 'stripe' | 'first name' | 'joined' | 'hubspot' | 'ask' => {
      if (s === undefined || h === undefined) return 'nothing';
      if (who !== 'stripe' && unit.some((f) => cannotTurnBack(doc, f.to, settings))) return 'nothing'; // `validateMapping` reports it
      if (same(unit, s, h)) return 'alike';
      const known = was.s !== undefined && was.h !== undefined;
      // A field that is empty, and was empty or unknown before, wipes nothing: the other side fills it if it may.
      if (s === '' && (!known || was.s === '')) return who === 'stripe' ? 'nothing' : 'hubspot';
      if (h === '' && (!known || was.h === '')) return who === 'hubspot' ? 'nothing' : 'stripe';
      const stripeChanged = !known || !same(unit, s, was.s!);
      // Nor does a last name in HubSpot that Stripe never had: Stripe has none now and had none before. When all that HubSpot has
      // is Stripe's old name of one word, kept there as the last name, Stripe did have it.
      const had = known && (remembered!.stripe[last?.to ?? ''] || same(unit, h, was.s!));
      if (last && inStripe[last.to] === '' && contact[last.to]?.trim() && !had) {
        if (who === 'stripe') return 'first name';
        const [inS, inH] = [firstName(inStripe), firstName(contact)];
        if (who === 'hubspot' || (known && !stripeChanged) || same(unit, inS, inH)) return 'hubspot';
        // Only the first names are left to differ: HubSpot's is unchanged, or empty with nothing remembered.
        if (same(unit, inH, known ? firstName(remembered!.hubspot) : '')) return 'joined';
        return policy === 'ask' ? 'ask' : policy === 'stripe_wins' ? 'joined' : 'hubspot';
      }
      const hubspotChanged = !known || !same(unit, h, was.h!);
      // Stripe's value has not reached HubSpot yet (an email that waits): the old one there is nobody's change.
      if (who === 'hubspot') return hubspotChanged || same(unit, was.s!, was.h!) ? 'hubspot' : 'nothing';
      if (who === 'stripe' || !hubspotChanged) return 'stripe';
      if (!stripeChanged) return 'hubspot';
      return policy === 'ask' ? 'ask' : policy === 'stripe_wins' ? 'stripe' : 'hubspot';
    };
    let what = decide();

    let inHubspot = contact; // as HubSpot will hold it, unless it gets Stripe's value
    if ((what === 'first name' || what === 'joined') && !same(unit, firstName(inStripe), firstName(contact))) {
      const words = (v: string) => ` ${v.toWellFormed().toLowerCase()} `;
      const name = firstName(inStripe);
      // The last name that stays may have Stripe's word already: put beside it, the word would be doubled.
      inHubspot = { ...contact, [first.to]: words(contact[last!.to]!).includes(words(name)) ? '' : name };
    }
    let value = (whole(inHubspot, unit) ?? '').toWellFormed(); // half an emoji cannot be sent
    if (what === 'joined' && same(unit, value, s!)) what = 'first name'; // Stripe has it all
    if (what === 'hubspot' && isCountry(unit)) {
      const code = value.trim();
      value = code.toUpperCase();
      if (code && !(code.length === 2 && COUNTRIES.has(value))) what = 'ask'; // one letter can have two capitals: \u00df
    }
    if ((what === 'hubspot' || what === 'joined') && [...value].length > (LIMITS[first.from] ?? Infinity)) what = 'ask';
    if (what === 'ask') out.ask.push({ field: unit.length === 2 ? unit[0].from : unit[0].to, stripe: s!, hubspot: h! });
    if (what === 'nothing' || what === 'ask') {
      // Still open, or not read: what was remembered stays, so that the next look sees the same changes.
      for (const { to } of unit) {
        for (const side of ['stripe', 'hubspot'] as const) {
          if (remembered && Object.hasOwn(remembered[side], to)) out.remember[side][to] = remembered[side][to]!;
        }
      }
      continue;
    }
    if (what === 'hubspot' || what === 'joined') {
      const [field, part] = unit[0].from.split('.') as ['name' | 'email' | 'phone'] | ['address', 'city' | 'country'];
      if (part) {
        out.toStripe.address = { ...out.toStripe.address, [part]: value };
        const none = { line1: null, line2: null, city: null, state: null, postal_code: null, country: null };
        after = { ...after, address: { ...(after.address ?? none), [part]: value } };
      } else {
        out.toStripe[field as 'name'] = value;
        after = { ...after, [field]: value };
      }
      inStripe = mapped(after);
    }
    for (const { to } of unit) {
      const has = contact[to] ?? '';
      const value = what === 'stripe' ? inStripe[to]! : (inHubspot[to] ?? '');
      if (value !== has) out.toHubspot[to] = value;
      out.remember.stripe[to] = inStripe[to]!;
      out.remember.hubspot[to] = value;
    }
  }
  // A fixed value is ours. Nothing is remembered for it.
  for (const [to, value] of Object.entries(doc.constants ?? {})) {
    if (Object.hasOwn(contact, to) && (contact[to] ?? '') !== value) out.toHubspot[to] = value;
  }
  return out;
}
