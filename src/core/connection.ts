// How a connection is doing, in the words that both its card on Connections and the runbook use.
import type { Provider } from './types.ts';

/** What the newest call to an account ran into. Null: it was answered. */
export type Trouble = 'refused' | 'too_many_calls' | 'no_answer' | null;

export interface Health {
  provider: Provider;
  status: 'active' | 'paused_auth' | 'paused_outage' | 'disconnected';
  trouble: Trouble;
  /** Its open incidents. */
  incidents: unknown[];
}

const NAMES: Record<Provider, string> = { stripe: 'Stripe', hubspot: 'HubSpot' };

/** `note`: a sentence or two on what is wrong and what to do. Null when nothing is, and when only an incident tells it. */
export function describeConnection({ provider, status, trouble, incidents }: Health): { tone: 'ok' | 'wait' | 'bad'; label: string; note: string | null } {
  const name = NAMES[provider];
  if (status === 'disconnected') return { tone: 'bad', label: 'Disconnected', note: 'Not connected.' };
  // After a refused key only another one helps, whatever a call ran into since. An outage's pause lasts until its test call.
  const wrong = status === 'paused_auth' ? 'refused' : trouble ?? (status === 'paused_outage' ? 'no_answer' : null);
  const problem = incidents.length > 0;
  if (!wrong) return { tone: problem ? 'wait' : 'ok', label: problem ? 'Connected, with a problem' : 'Connected', note: null };
  const [what, note] = {
    refused: provider === 'stripe'
      ? ['Key refused', 'Stripe refuses our key. Slipway needs a new key from Stripe: reconnecting renews only the signing secret.']
      : ['Login refused', 'HubSpot refuses our login. Press Reconnect HubSpot to renew it.'],
    too_many_calls: ['Too many calls', `${name} turned our last call away because too many were made. Changes wait until it takes calls again.`],
    no_answer: ['Provider not answering', `${name} did not answer, or only with an error. Changes wait until it answers.`],
  }[wrong] as [string, string];
  const tone = wrong === 'refused' ? 'bad' : 'wait';
  if (status !== 'active') return { tone, label: `Paused: ${what[0]!.toLowerCase()}${what.slice(1)}`, note };
  return { tone, label: problem ? 'Connected, with a problem' : what, note };
}
