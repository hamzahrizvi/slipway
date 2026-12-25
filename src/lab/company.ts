// Lab code: an invented company's records from before it connected. Small enough for one dry run to cover.
import type { HubSpotSimAdmin, StripeSimAdmin } from '../core/types.ts';

const PEOPLE = [
  ['Ilse Brandvold', 'Bergen', 'NO'], ['Joren Akintola', 'Utrecht', 'NL'], ['Pim Castellane', 'Ghent', 'BE'],
  ['Rosalind Okafor', 'Leeds', 'GB'], ['Teodor Lindqvist', 'Malmö', 'SE'], ['Maren Oduya', 'Hamburg', 'DE'],
  ['Caspian Verhoeven', 'Breda', 'NL'], ['Freya Mbeki', 'Bristol', 'GB'], ['Anselm Duarte', 'Porto', 'PT'],
  ['Saoirse Lindgren', 'Cork', 'IE'],
] as const;
/** Checked out a second time as a guest, so Stripe has this person twice with one email. */
const TWICE = 1;

export function addHistory(stripe: StripeSimAdmin, hubspot: HubSpotSimAdmin, daysAgo: (days: number) => void): void {
  const ids = PEOPLE.map(([name, city, country], i) => {
    const email = `${name.toLowerCase().replace(' ', '.')}@example.test`;
    // Every third person is already in the CRM, typed in by hand.
    if (i % 3 === 0) hubspot.createContact({ email, firstname: name.split(' ')[0]! });
    daysAgo(60 - i);
    return stripe.createCustomer({
      name, email, phone: `555-01${String(i).padStart(2, '0')}`,
      address: { line1: null, line2: null, city, state: null, postal_code: null, country },
    }).id;
  });
  daysAgo(45);
  const [name] = PEOPLE[TWICE]!;
  ids.push(stripe.createCustomer({ name, email: `${name.toLowerCase().replace(' ', '.')}@example.test` }).id);
  for (let i = 0; i < 8; i++) {
    daysAgo(20 - i);
    const p = stripe.createSucceededPayment({ customer: ids[i === 7 ? PEOPLE.length : (i * 3) % PEOPLE.length]!, amount: 2_900 + i * 1_250, currency: 'eur', description: `Order ${1040 + i}` });
    if (i === 2) stripe.refund(p.id, 1_000);
  }
  daysAgo(0);
}
