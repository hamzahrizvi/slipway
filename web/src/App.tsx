import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent, ReactNode } from 'react';
import { CAUSE_TITLES, FAULTS, GATE_TITLES, SIDE_TITLES } from '../../src/core/types.ts';
import { api, DEMO, stepDone, stepsDone, whenDemoEnds } from './api.ts';
import type { FaultId, FeedEntry, GateId, LabCustomer, LabPayment, LabState, Provider } from './api.ts';

// ---------- small shared pieces ----------

const PROVIDER: Record<Provider, string> = { stripe: 'Stripe', hubspot: 'HubSpot' };
const time = (iso: string) => new Date(iso).toLocaleTimeString();
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'Not yet');
const money = (amount: number, currency = 'eur') => `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`;

/** A change that was refused. `n` counts them. `button` is what was pressed, and `buttonId` the id it had then: the page can give the same button to another record. */
interface Refusal { text: string; n: number; button: HTMLElement; buttonId: string }
type Press = MouseEvent<HTMLButtonElement> | FormEvent<HTMLFormElement>;
/** The button that was pressed, or the one that sent the form. */
const buttonOf = (press: Press) => ((press.nativeEvent as SubmitEvent).submitter ?? press.currentTarget) as HTMLElement;

const WAKING = 'No answer yet. The demo may be waking up, which takes about a minute.';
const CHECKING = 'This check is still running.';

/**
 * Load once, optionally keep polling, and run actions that reload afterwards. Three kinds of message, kept apart:
 * `error` is the page failing to fetch its data, and goes by itself when a fetch works again. `refusals` are changes
 * that were refused: each stays through every reload until it is closed or a change pressed after it is answered.
 * `late` has a line for each answer that is waited for longer than five seconds.
 * A page whose tab is not looked at asks for nothing, so a forgotten one lets the server sleep. It loads when it is looked at.
 */
function useData<T>(load: () => Promise<T>, pollMs = 0) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [refusals, setRefusals] = useState<Refusal[]>([]);
  const [late, setLate] = useState<string[]>([]);
  const count = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const say = (e: unknown) => (e instanceof Error ? e.message : String(e));
  // An answer that comes after the answer to a later question is old: it would take back what the page already shows.
  const asked = useRef(0);
  const answeredLast = useRef(0);
  const watch = useCallback(<R,>(answer: Promise<R>, line: string) => {
    let isLate = false;
    const timer = setTimeout(() => {
      isLate = true;
      setLate((all) => [...all, line]);
    }, 5000);
    return answer.finally(() => {
      clearTimeout(timer);
      if (isLate) setLate((all) => all.toSpliced(all.indexOf(line), 1));
    });
  }, []);
  const waiting = useRef(0);
  const get = useCallback(<R,>(answer: Promise<R>) => {
    waiting.current++;
    return watch(answer, WAKING).finally(() => waiting.current--);
  }, [watch]);
  const unlessOld = useCallback((n: number, show: () => void) => {
    if (n < answeredLast.current) return;
    answeredLast.current = n;
    show();
  }, []);
  const reload = useCallback(() => {
    if (document.hidden) return;
    const n = ++asked.current;
    return get(loadRef.current()).then(
      (d) => unlessOld(n, () => {
        setData(d);
        setError(null);
      }),
      (e) => unlessOld(n, () => setError(say(e))),
    );
  }, [get, unlessOld]);
  /** Shows an answer that brought the page's data without being asked for it, as each of several checks does. */
  const show = (d: T) => unlessOld(++asked.current, () => setData(d));
  useEffect(() => {
    const look = () => void reload();
    look();
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, [reload]);
  useEffect(() => {
    const ask = () => {
      // Two at most wait for an answer: the browser has few connections, and what is pressed needs one.
      if (document.hidden || waiting.current > 1) return;
      if (error || pollMs) return void reload();
      // A page that loads only once asks for something that costs the server nothing, to know whether the demo is still there.
      get(api.runs()).catch((e) => setError(say(e)));
    };
    const timer = setInterval(ask, error ? 2000 : pollMs || 10_000);
    return () => clearInterval(timer);
  }, [reload, get, error, pollMs]);
  const act = (p: Promise<unknown>, press: Press, line = WAKING) => {
    const button = buttonOf(press);
    const buttonId = button.id;
    // An answer clears the refusals that were there when its button was pressed. One that came since is about a later press.
    const seen = count.current;
    const answered = (refused?: Refusal) => {
      setRefusals((old) => [...old.filter((r) => r.n > seen && r.text !== refused?.text), ...(refused ? [refused] : [])]);
      return reload();
    };
    return watch(p, line).then(() => answered(), (e) => answered({ text: say(e), n: ++count.current, button, buttonId }));
  };
  const close = (n: number) => setRefusals((old) => old.filter((r) => r.n !== n));
  return { data, act, show, messages: { error, late, refusals, close } };
}

/** A status word in a pill. The word carries the meaning; the outline style only backs it up. */
function Mark({ tone, children }: { tone: 'ok' | 'wait' | 'bad'; children: ReactNode }) {
  return <span className={`mark mark-${tone}`}>{children}</span>;
}

/** A message that stays until it is closed. Scrolled into view when it comes, because the button that caused it can be a screen away from here. */
function Closable({ text, onClose }: { text: string; onClose: (e: MouseEvent) => void }) {
  const shown = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    // Not returned: in newer browsers it is a promise, which React would call as the effect's clean-up.
    void shown.current?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <p className="problem refusal" role="alert" ref={shown}>
      <span>{text}</span>
      <button type="button" className="quiet" aria-label="Close the message" onClick={onClose}>
        Close
      </button>
    </p>
  );
}

/** Focus after a message is closed. After a click the page does not move: the visitor is looking here. */
const focusHeading = (e: MouseEvent) => document.querySelector('h1')?.focus({ preventScroll: e.detail > 0 });

function Refused({ refusal, close }: { refusal: Refusal; close: (n: number) => void }) {
  /** Focus goes back to the button, or to the page's heading when that is gone, disabled or about another record now. */
  const onClose = (e: MouseEvent) => {
    const { button, buttonId, n } = refusal;
    if (button.id === buttonId) button.focus({ preventScroll: e.detail > 0 });
    if (button.id !== buttonId || document.activeElement !== button) focusHeading(e);
    close(n);
  };
  return <Closable text={refusal.text} onClose={onClose} />;
}

interface Messages { error: string | null; late: string[]; refusals: Refusal[]; close: (n: number) => void }
/** The page's messages. A refusal is a new alert each time (the key), so a screen reader is told once per refusal and not at every reload. */
function Problem({ error, late, refusals, close }: Messages) {
  // How high the part that stays at the top is, for what stays there below it (styles.css): the words wrap as they like.
  const now = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const watch = new ResizeObserver(([e]) => document.documentElement.style.setProperty('--now', `${(e!.target as HTMLElement).offsetHeight}px`));
    watch.observe(now.current!);
    return () => watch.disconnect();
  }, []);
  return (
    <>
      <div className="now" ref={now}>
        {error && (
          <p className="problem" role="alert">
            Problem: {error}
          </p>
        )}
        {/* Always there, so a screen reader hears what comes into it. */}
        <div role="status">{late.length > 0 && <p className="problem">{late.includes(CHECKING) ? CHECKING : WAKING}</p>}</div>
      </div>
      {refusals.map((r) => (
        <Refused key={r.n} refusal={r} close={close} />
      ))}
    </>
  );
}

// ---------- the first page ----------

const STEPS = [
  { id: 'go-live', to: 'go-live', title: 'Go live', text: 'Let code check the connection, sign it off and switch it on.' },
  { id: 'payment', to: 'break-it/take-payment', title: 'Take a payment', text: 'It is taken in Stripe and arrives in HubSpot as a deal a few seconds later.' },
  { id: 'break-it', to: 'break-it/faults', title: 'Break it', text: 'Switch on a fault, such as an expired login, and take another payment.' },
  { id: 'incident', to: 'incidents', title: 'Read the incident', text: 'What went wrong, whose side it was on, and what was done about it.' },
];

function Home() {
  const { data, messages } = useData(api.lab);
  const done = data && [...stepsDone(), data.live && 'go-live', data.stripe.payments.some((p) => data.changed.includes(p.id)) && 'payment'];
  return (
    <section>
      <h1 tabIndex={-1}>From Stripe to HubSpot, and nothing lost on the way</h1>
      <p>
        Slipway connects a company's Stripe to its HubSpot, takes the connection through a go-live checklist, and recovers when something
        breaks, without losing or duplicating a record.
      </p>
      <p>It is for the people who connect a company's systems and have to answer when a payment does not arrive.</p>
      <p>
        Every company, person and payment here is invented, and Stripe and HubSpot are simulated.{' '}
        <a href="https://github.com/hamzahrizvi/slipway">Read the code on GitHub</a>.
      </p>
      <Problem {...messages} />
      <h2 className="try">Try it in four steps</h2>
      <ol className="gates">
        {STEPS.map((s, n) => (
          <li className="card" key={s.id}>
            <div className="row">
              <strong>
                {n + 1}. <a href={`#/${s.to}`}>{s.title}</a>
              </strong>
              {done && (done.includes(s.id) ? <Mark tone="ok">Done</Mark> : <Mark tone="wait">To do</Mark>)}
            </div>
            <p>{s.text}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

// ---------- 1. Connections ----------

function Connections() {
  const { data, act, messages } = useData(api.connections, 2000);
  return (
    <section>
      <h1 tabIndex={-1}>Connections</h1>
      <p className="lead">The two accounts Slipway reads from and writes to.</p>
      <Problem {...messages} />
      <div className="cards">
        {data?.map((c) => (
          <article className="card" key={c.provider}>
            <div className="row">
              <h2>{PROVIDER[c.provider]}</h2>
              <Mark tone={c.tone}>{c.label}</Mark>
            </div>
            <dl>
              <dt>Account</dt>
              <dd>{c.account}</dd>
              <dt>Last event</dt>
              <dd>{c.lastEvent && c.lastEventAt ? `${c.lastEvent}, ${when(c.lastEventAt)}` : 'None yet'}</dd>
            </dl>
            {c.note && <p className="note">{c.note}</p>}
            {c.incidents.map((i) => (
              <p className="note" key={i.id}>
                Open incident: <a href={`#/incidents/${i.id}`}>{CAUSE_TITLES[i.cause]}</a>
              </p>
            ))}
            <button type="button" onClick={(e) => act(api.reconnect(c.provider), e)}>
              Reconnect {PROVIDER[c.provider]}
            </button>
            {/* Always there, so a screen reader hears what comes into it. */}
            <p role="status">
              {c.reconnectedAt && `${PROVIDER[c.provider]} was reconnected at ${time(c.reconnectedAt)}.`}
              {c.stillDown && ` At that time ${PROVIDER[c.provider]} was still not answering.`}
            </p>
          </article>
        ))}
      </div>
    </section>
  );
}

// ---------- 2. Go-live ----------

function GoLive() {
  const { data, act, show, messages } = useData(api.gates);
  const next = data?.findIndex((g) => g.status !== 'passed') ?? -1;
  const failed = data?.find((g) => g.status === 'failed');
  const [checking, setChecking] = useState<GateId | null>(null);
  // The list is longer than the screen, so it moves on with the checks.
  const underWay = useRef<HTMLLIElement>(null);
  useEffect(() => void underWay.current?.scrollIntoView({ block: 'nearest' }), [checking]);
  // What was pressed goes away or is disabled, and the keyboard with it. From the end of the checks until the page has loaded
  // anew, focus that was lost goes to what comes next: the first gate that has not passed, or the way on from a finished list.
  const pressed = useRef<HTMLElement | null>(null);
  const [settling, setSettling] = useState(0); // how many: the next button can be pressed while the page still loads after the last one
  const refused = messages.refusals.length > 0;
  useEffect(() => {
    if (checking || !pressed.current) return;
    const at = document.activeElement;
    // A refusal has been brought into view, and stays there.
    if (!at || at === document.body || at === pressed.current) document.getElementById('next')?.focus({ preventScroll: refused });
    if (!settling) pressed.current = null;
  }, [checking, data, settling, refused]);
  const run = (p: Promise<unknown>, press: Press) => {
    pressed.current = buttonOf(press);
    setSettling((n) => n + 1);
    void act(p.finally(() => setChecking(null)), press, CHECKING).then(() => setSettling((n) => n - 1));
  };
  const check = async (id: GateId, signedOffBy?: string) => {
    setChecking(id);
    const gates = await api.checkGate(id, signedOffBy);
    show(gates);
    return gates;
  };
  /** One check after another, stopping at the first that fails and before the two steps that are a person's to take. */
  const runAll = async () => {
    let gates = data ?? [];
    for (;;) {
      const todo = gates.find((g) => g.status !== 'passed');
      if (!todo || todo.id === 'sign_off' || todo.id === 'live') return;
      gates = await check(todo.id);
      if (gates.find((g) => g.id === todo.id)?.status !== 'passed') return;
    }
  };
  const checksLeft = data?.some((g, i) => i >= next && next !== -1 && g.status !== 'passed' && g.id !== 'sign_off' && g.id !== 'live') ?? false;
  const signOff = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    run(check('sign_off', String(new FormData(e.currentTarget).get('name') ?? '')), e);
  };
  return (
    <section>
      <h1 tabIndex={-1}>Go-live checklist</h1>
      <p className="lead">
        Eight gates, in order. Each must pass before the next can be checked. Until the last one passes, changes in Stripe are stored and
        wait: nothing is synced except the records of the test run.
      </p>
      {/* The demo build has no server to write them. */}
      {!DEMO && (
        <p>
          Documents to hand over: <a href="/api/golive/documents/mapping" target="_blank">mapping document</a>,{' '}
          <a href="/api/golive/documents/test-report" target="_blank">test report</a>,{' '}
          <a href="/api/golive/documents/runbook" target="_blank">runbook</a>. Each opens in a new tab, ready to print or save.
        </p>
      )}
      <Problem {...messages} />
      {checksLeft && (
        <p>
          <button type="button" disabled={checking !== null} onClick={(e) => run(runAll(), e)}>
            {checking ? 'Checking…' : 'Run the remaining checks'}
          </button>
        </p>
      )}
      <ol className="gates">
        {data?.map((g, i) => {
          const blocked = next !== -1 && i > next;
          return (
            <li className="card" key={g.id} ref={g.id === checking ? underWay : undefined}>
              <div className="row">
                <h2>
                  {i + 1}. {GATE_TITLES[g.id]}
                </h2>
                {g.id === checking ? (
                  <Mark tone="wait">Being checked</Mark>
                ) : g.status === 'passed' ? (
                  <Mark tone="ok">Passed</Mark>
                ) : g.status === 'failed' ? (
                  <Mark tone="bad">Failed</Mark>
                ) : (
                  <Mark tone="wait">{blocked && failed ? 'Blocked' : 'Waiting'}</Mark>
                )}
              </div>
              <p>{g.evidence}</p>
              {g.details.length > 0 && (
                <details open={g.status === 'failed'}>
                  <summary>{g.details.length === 1 ? '1 line' : `${g.details.length} lines`} of detail</summary>
                  <ul>
                    {g.details.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </details>
              )}
              {blocked && failed && <p className="note">Blocked until "{GATE_TITLES[failed.id]}" passes.</p>}
              {g.checkedAt && <p className="meta">Checked {when(g.checkedAt)}</p>}
              {i === next &&
                (g.id === 'sign_off' ? (
                  <form className="inline" onSubmit={signOff}>
                    <label>
                      Name of the person signing off
                      <input name="name" required autoComplete="off" />
                    </label>
                    <button type="submit" id="next" disabled={checking !== null}>Record sign-off</button>
                  </form>
                ) : (
                  <button type="button" id="next" disabled={checking !== null} onClick={(e) => run(check(g.id), e)}>
                    {g.id === 'live' ? 'Go live' : g.status === 'failed' ? 'Run this check again' : 'Run this check'}
                  </button>
                ))}
              {g.id === 'live' && g.status === 'passed' && (
                <p>
                  Next: take a payment, watch it arrive, then switch on a fault. All of it is on <a id="next" href="#/break-it">Break it</a>.
                </p>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// ---------- 3. Break it ----------

const NEW_PEOPLE = ['Dara Whitlock', 'Teun Okonjo', 'Marit Solheimer', 'Aske Velloran', 'Noor Ibekwe', 'Stig Ravensholt'];
const FEED_KIND: Record<FeedEntry['kind'], string> = { action: 'Action', fault: 'Fault', effect: 'Effect', recovery: 'Recovery' };

/** Brings a part of the page into view, and the keyboard to the first thing in it. */
const goTo = (id: string, block: ScrollLogicalPosition) => {
  const part = document.getElementById(id);
  part?.querySelector<HTMLElement>('h2, button')?.focus({ preventScroll: true });
  part?.scrollIntoView({ block });
};

/** `at`: the part of the page that the address names, when it names one. */
function BreakIt({ at }: { at: string | undefined }) {
  const { data, act, messages } = useData(api.lab, 500);
  // The form stays in the page when a customer is added, so keyboard focus stays where it was. Only the
  // suggested name and email move on to the next person.
  const addForm = useRef<HTMLFormElement>(null);
  const customerCount = data?.stripe.customers.length;
  useEffect(() => addForm.current?.reset(), [customerCount]);
  const there = data !== undefined;
  useEffect(() => {
    if (!there || !at) return;
    goTo(at, 'nearest'); // which is the top, for a part higher than the screen
    location.replace('#/break-it'); // or the page would go there again with a new demo, and the link would do nothing a second time
  }, [there, at]);
  const broken = !!data?.activeFaults.length;
  useEffect(() => {
    if (broken) stepDone('break-it');
  }, [broken]);
  // The server's answer to the visitor's last change, until the page shows it, and the button when that changed a record.
  const answered = useRef<{ state: LabState; button?: HTMLElement } | null>(null);
  const feed = useRef<HTMLOListElement>(null);
  const firstRow = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    const { state, button } = answered.current ?? {};
    if (!state || !data?.feed.some((f) => f.id === state.feed[0]?.id)) return;
    answered.current = null;
    if (feed.current) feed.current.scrollTop = 0; // the newest line, also when older ones were being read
    if (!button || !firstRow.current) return;
    // The record is on top of the table, under the forms. It is brought in only when the button can stay in view too:
    // on a phone it often cannot, and there Activity says what happened.
    const room = innerHeight - (parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom) || 0) - parseFloat(getComputedStyle(button).scrollMarginTop);
    if (firstRow.current.getBoundingClientRect().bottom - button.getBoundingClientRect().top < room) firstRow.current.scrollIntoView({ block: 'nearest' });
  }, [data]);
  const top = (
    <>
      <h1 tabIndex={-1}>Break it</h1>
      <p className="lead">
        Change something in Stripe on the left and watch it arrive in HubSpot on the right. Then switch on a fault and see how Slipway
        notices and recovers.
      </p>
      <Problem {...messages} />
    </>
  );
  if (!data) return <section>{top}</section>;
  const { customers, payments } = data.stripe;
  const { contacts, deals } = data.hubspot;
  const { changed } = data;
  const person = NEW_PEOPLE[customers.length % NEW_PEOPLE.length]!;
  const nameOf = (id: string) => customers.find((c) => c.id === id)?.name ?? id;

  const change = (p: Promise<LabState>, press: Press, button?: HTMLElement) =>
    act(p.then((state) => void (answered.current = { state, button })), press);
  const submit = (run: (f: FormData) => Promise<LabState>) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    change(run(new FormData(e.currentTarget)), e, buttonOf(e));
  };
  const picker = (
    <label>
      Customer
      <select name="customer">
        {customers.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
  const sync = (mark: 'in_sync' | 'pending') => (mark === 'in_sync' ? <Mark tone="ok">In sync</Mark> : <Mark tone="wait">Pending</Mark>);
  /** Of what the visitor changed before go-live. The company's older records were there before it connected, so no change of theirs waits. */
  const stored = (r: LabCustomer | LabPayment) =>
    !data.live && r.sync === 'pending' && changed.includes(r.id) && (
      <span>
        Stored. It goes to HubSpot once live: <a href="#/go-live">Go-live</a>
      </span>
    );
  const customerRow = (c: LabCustomer) => {
    const h = contacts.find((x) => (c.sharedContactId ? x.id === c.sharedContactId : x.stripeCustomerId === c.id));
    // Which of two customers with one email gets the contact is known only when they arrive, so both rows have room from the
    // start for what the row of the other one will say.
    const twin = customers.find((x) => x.id !== c.id && c.email && x.email.toLowerCase() === c.email.toLowerCase());
    const room = twin && `${c.email}\ncontact\nshared with ${twin.name}: same email${twin.name === c.name ? '' : `\n${twin.name}'s details stand: the name ${c.name} was not copied.`}`;
    return (
      <tr key={c.id} ref={c.id === changed[0] ? firstRow : undefined}>
        <td>
          <strong>{c.name}</strong>
          <span>{c.email}</span>
          <code>{c.id}</code>
          {stored(c)}
        </td>
        <td data-name={twin?.name} data-room={room}>
          {h ? (
            <div className="copy">
              <strong>{h.name}</strong>
              <span>{h.email}</span>
              <code>contact {h.id}</code>
              {c.sharedContactId && <span>shared with {nameOf(h.stripeCustomerId)}: same email</span>}
              {c.note && <span>{c.note}</span>}
            </div>
          ) : (
            <span className="copy">No contact yet</span>
          )}
          {sync(c.sync)}
        </td>
      </tr>
    );
  };
  const paymentRow = (p: LabPayment) => {
    const d = deals.find((x) => x.stripePaymentId === p.id);
    return (
      <tr key={p.id} ref={p.id === changed[0] ? firstRow : undefined}>
        <td>
          <strong>{money(p.amount, p.currency)}</strong>
          <span>from {nameOf(p.customerId)}</span>
          <code>{p.id}</code>
          {stored(p)}
        </td>
        <td>
          {d ? (
            <div className="copy">
              <strong>{money(d.amount, p.currency)}</strong>
              <span>{d.contactId ? `linked to contact ${d.contactId}` : 'not linked to a contact'}</span>
              <code>deal {d.id}</code>
            </div>
          ) : (
            <span className="copy">No deal yet</span>
          )}
          {sync(p.sync)}
        </td>
      </tr>
    );
  };

  return (
    <section>
      {top}
      {!data.live && (
        <p className="note">
          Your company is not live yet, so changes are stored but not synced. Finish the <a href="#/go-live">go-live checklist</a> first.
        </p>
      )}

      <div className="actions" id="forms">
        <div className="jump">
          <button type="button" className="quiet" onClick={() => goTo('faults', 'start')}>
            Go to the faults
          </button>
        </div>
        <form
          className="card"
          ref={addForm}
          onSubmit={submit((f) => api.addCustomer({ name: String(f.get('name')), email: String(f.get('email')) }))}
        >
          <h2>Add a customer</h2>
          <label>
            Name
            <input name="name" required defaultValue={person} />
          </label>
          <label>
            Email
            <input name="email" type="email" required defaultValue={`${person.toLowerCase().replace(' ', '.')}.${customers.length}@example.test`} />
          </label>
          <button type="submit">Add customer</button>
        </form>
        <form
          className="card"
          id="take-payment"
          onSubmit={submit((f) => api.takePayment({ customerId: String(f.get('customer')), amount: Math.round(Number(f.get('amount')) * 100) }))}
        >
          <h2 tabIndex={-1}>Take a payment</h2>
          {picker}
          <label>
            Amount in EUR
            <input name="amount" type="number" min="1" step="0.01" required defaultValue="49.00" />
          </label>
          <button type="submit">Take payment</button>
        </form>
        <form className="card" onSubmit={submit((f) => api.editCustomer(String(f.get('customer')), { name: String(f.get('name')) }))}>
          <h2>Edit a customer</h2>
          {picker}
          <label>
            New name
            <input name="name" required defaultValue="Renamed Customer" />
          </label>
          <button type="submit">Save edit</button>
        </form>
      </div>

      <div className="break">
        <table className="sync">
          <caption>Each row is one Stripe record and its copy in HubSpot.</caption>
          <thead>
            <tr>
              <th scope="col">Stripe (simulated)</th>
              <th scope="col">HubSpot (simulated)</th>
            </tr>
          </thead>
          {changed.length > 0 && (
            <tbody>
              <tr>
                <th colSpan={2} scope="rowgroup" className="group">
                  What you changed, newest first
                </th>
              </tr>
              {changed.map((id) => {
                const c = customers.find((x) => x.id === id);
                const p = payments.find((x) => x.id === id);
                return c ? customerRow(c) : p && paymentRow(p);
              })}
            </tbody>
          )}
          <tbody>
            <tr>
              <th colSpan={2} scope="rowgroup" className="group">
                Customers and their contacts
              </th>
            </tr>
            {customers.filter((c) => !changed.includes(c.id)).map(customerRow)}
          </tbody>
          <tbody>
            <tr>
              <th colSpan={2} scope="rowgroup" className="group">
                Payments and their deals
              </th>
            </tr>
            {payments.filter((p) => !changed.includes(p.id)).map(paymentRow)}
          </tbody>
        </table>

        <div id="faults">
          <div className="jump">
            <h2 tabIndex={-1}>Faults</h2>
            <button type="button" className="quiet" onClick={() => goTo('forms', 'start')}>
              Back to the forms
            </button>
          </div>
          <p className="meta">Switch one on, then make a change above.</p>
          <ul className="faults">
            {(Object.keys(FAULTS) as FaultId[]).map((id, n) => {
              const on = data.activeFaults.includes(id);
              return (
                <li key={id}>
                  <button
                    type="button"
                    className={on ? 'on' : 'quiet'}
                    aria-pressed={on}
                    aria-describedby={`fault-${n}`}
                    onClick={(e) => change(on ? api.clearFault(id) : api.injectFault(id), e)}
                  >
                    {FAULTS[id].title}: {on ? 'on' : 'off'}
                  </button>
                  <p id={`fault-${n}`}>{FAULTS[id].simulates}</p>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="activity">
          <h2>Activity</h2>
          {!data.live && (
            <p className="note">
              Not live yet. Every change is stored and goes to HubSpot once live: <a href="#/go-live">Go-live</a>
            </p>
          )}
          <p className="meta">Newest first. Every cause is followed by its effect.</p>
          <ol className="feed" aria-live="polite" ref={feed}>
            {data.feed.length === 0 && <li>Nothing has happened yet. Add a customer to start.</li>}
            {data.feed.map((f) => (
              <li key={f.id} className={`feed-${f.kind}`}>
                <span className="meta">
                  {time(f.at)} <b>{FEED_KIND[f.kind]}</b>
                </span>
                {f.incidentId ? <a href={`#/incidents/${f.incidentId}`}>{f.text}</a> : f.text}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

// ---------- 4. Incidents ----------

const STATES = { open: ['bad', 'Open'], recovering: ['wait', 'Recovering'], resolved: ['ok', 'Resolved'] } as const;

/** What to do, with the page it names as a link to it. */
function Fix({ text }: { text: string }) {
  const [before, after] = text.split('Connections page');
  if (after === undefined) return text;
  return (
    <>
      {before}
      <a href="#/connections">Connections page</a>
      {after}
    </>
  );
}

function Incidents({ id }: { id: string | undefined }) {
  const { data, act, messages } = useData(api.incidents, 2000);
  // The one that is open, else the one that was on the screen already: a new incident does not take its place.
  const kept = useRef<string>(undefined);
  const shown = data?.find((i) => i.id === id) ?? data?.find((i) => i.id === kept.current) ?? data?.[0];
  kept.current = shown?.id;
  const read = shown !== undefined;
  useEffect(() => {
    if (read) stepDone('incident');
  }, [read]);
  const details = useRef<HTMLElement>(null);
  /** Focus goes to the heading. The page moves only when the details start below the middle of the screen or above it, as on a phone. */
  const goToDetails = () => {
    const heading = details.current?.querySelector('h2');
    heading?.focus({ preventScroll: true });
    const box = heading?.parentElement?.getBoundingClientRect();
    if (box && (box.top < 0 || box.bottom > innerHeight / 2)) details.current?.scrollIntoView({ block: 'start' });
  };
  const opened = shown?.id === id ? id : undefined;
  useEffect(() => {
    if (opened) goToDetails();
  }, [opened]);
  return (
    <section>
      <h1 tabIndex={-1}>Incidents</h1>
      <p className="lead">
        What went wrong, whose side it was on, and what was done about it. A change that still fails after five tries is given up on
        and gets an incident of its own, with the record and the last error: put that right, then replay it.
      </p>
      <Problem {...messages} />
      {data?.length === 0 && <p>No incidents so far. Some causes take up to a minute to be noticed.</p>}
      <div className="split">
        <ul className="list">
          {data?.map((i) => (
            <li key={i.id}>
              {/* The address does not change when the open one is pressed again, so that is answered here. */}
              <a href={`#/incidents/${i.id}`} aria-current={i === shown ? 'true' : undefined} onClick={() => i.id === opened && goToDetails()}>
                <strong>{CAUSE_TITLES[i.cause]}</strong>
                <span className="meta">
                  {i.id}, {when(i.detectedAt)}
                </span>
                <Mark tone={STATES[i.state][0]}>{STATES[i.state][1]}</Mark>
              </a>
            </li>
          ))}
        </ul>
        {shown && (
          <article className="card" ref={details}>
            <button type="button" className="quiet back" onClick={() => document.querySelector<HTMLElement>('.list [aria-current]')?.focus()}>
              Back to the list
            </button>
            <div className="row">
              <h2 tabIndex={-1}>{shown.summary}</h2>
              <Mark tone={STATES[shown.state][0]}>{STATES[shown.state][1]}</Mark>
            </div>
            <dl>
              <dt>Cause</dt>
              <dd>
                {CAUSE_TITLES[shown.cause]} <code>{shown.cause}</code>
              </dd>
              <dt>Whose side</dt>
              <dd>
                {SIDE_TITLES[shown.side]}
                {shown.provider ? ` (${PROVIDER[shown.provider]})` : ''}
              </dd>
              <dt>Detected</dt>
              <dd>{when(shown.detectedAt)}</dd>
              <dt>Resolved</dt>
              <dd>{when(shown.resolvedAt)}</dd>
              <dt>What to do</dt>
              <dd>
                <Fix text={shown.fix} />
              </dd>
            </dl>
            {shown.demoFault && (
              <p className="note">
                <strong>Part of the demo:</strong> HubSpot is simulated here and has no screen of its own. The fault stays until you switch off
                "{FAULTS[shown.demoFault].title}" on <a href="#/break-it">Break it</a>.
              </p>
            )}
            <h3>Affected records ({shown.affected.length})</h3>
            {shown.affected.length === 0 && <p>None: the problem was seen on a call that was not about one record.</p>}
            <ul className="plain">
              {shown.affected.map((r) => (
                <li key={r}>
                  <code>{r}</code> {shown.about[r]}
                </li>
              ))}
            </ul>
            <h3>What was done</h3>
            {shown.actions.length === 0 ? (
              <p>Nothing yet.</p>
            ) : (
              <ol className="plain">
                {shown.actions.map((a, n) => (
                  <li key={n}>
                    {a.at && <span className="meta">{when(a.at)}: </span>}
                    {a.text}
                  </li>
                ))}
              </ol>
            )}
            {shown.affected.length > 0 && (
              <button type="button" id={`replay-${shown.id}`} onClick={(e) => act(api.replayIncident(shown.id), e)}>
                Replay affected records
              </button>
            )}
            <p className="meta">A replay reads each record from Stripe as it is now, so it is safe to run at any time and cannot create a second copy.</p>
          </article>
        )}
      </div>
    </section>
  );
}

// ---------- 5. Score ----------

function Score() {
  const { data, messages } = useData(api.runs);
  return (
    <section>
      <h1 tabIndex={-1}>Score</h1>
      <p className="lead">
        Every nightly run, including the ones that failed. Nightly runs use simulated Stripe and HubSpot, not the real services, and
        inject one fault at a time.
      </p>
      <Problem {...messages} />
      {data?.length === 0 && <p>No nightly run has been recorded yet.</p>}
      <div hidden={!data?.length}>
        <table className="runs">
          <thead>
            <tr>
              <th scope="col">Night</th>
              <th scope="col">Result</th>
              <th scope="col">Faults injected</th>
              <th scope="col">Records lost</th>
              <th scope="col">Records duplicated</th>
              <th scope="col">Causes identified</th>
              <th scope="col">Note</th>
            </tr>
          </thead>
          <tbody>
            {data?.map((r) => (
              <tr key={r.id}>
                <th scope="row">
                  {new Date(r.startedAt).toLocaleDateString()} <span className="meta">seed {r.seed}</span>
                </th>
                <td data-label="Result">{r.status === 'passed' ? <Mark tone="ok">Passed</Mark> : <Mark tone="bad">Failed</Mark>}</td>
                <td data-label="Faults injected">{r.faultsInjected}</td>
                <td data-label="Records lost">{r.recordsLost}</td>
                <td data-label="Records duplicated">{r.recordsDuplicated}</td>
                <td data-label="Causes identified">
                  {r.causesCorrect} of {r.causesTotal}
                </td>
                <td data-label="Note">{r.note ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------- shell and hash router ----------

const PAGES = [
  ['connections', 'Connections'],
  ['go-live', 'Go-live'],
  ['break-it', 'Break it'],
  ['incidents', 'Incidents'],
  ['score', 'Score'],
] as const;

function useRoute(): string[] {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const onChange = () => setHash(location.hash);
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return hash.replace(/^#\/?/, '').split('/');
}

const ENDED = 'This demo has ended and its customers were deleted. A new one has started, and nothing you did before is in it.';

export function App() {
  const [first, arg] = useRoute();
  // How many demos have ended under this page, and how many of those the visitor has closed the message about.
  const [ended, setEnded] = useState(0);
  const [closed, setClosed] = useState(0);
  useEffect(() => whenDemoEnds(() => setEnded((n) => n + 1)), []);
  const page = PAGES.some(([p]) => p === first) ? first : 'home';
  // A link far down a page leads to the top of the next one.
  useEffect(() => void scrollTo(0, 0), [page]);
  return (
    <>
      <header>
        <a className="brand" href="#/">
          Slipway
        </a>
        <nav aria-label="Pages">
          {PAGES.map(([p, label]) => (
            <a key={p} href={`#/${p}`} aria-current={p === page ? 'page' : undefined}>
              {label}
            </a>
          ))}
        </nav>
      </header>
      {DEMO && (
        <p className="demo">Demo mode: everything here is invented data held in this browser tab. No real Stripe or HubSpot account is involved.</p>
      )}
      <main>
        {ended > closed && (
          <Closable
            key={`ended ${ended}`}
            text={ENDED}
            onClose={(e) => {
              focusHeading(e);
              setClosed(ended);
            }}
          />
        )}
        {/* The key makes the page start anew with the new demo: nothing of the old one stays on it. */}
        <Fragment key={ended}>
          {page === 'home' && <Home />}
          {page === 'connections' && <Connections />}
          {page === 'go-live' && <GoLive />}
          {page === 'break-it' && <BreakIt at={arg} />}
          {page === 'incidents' && <Incidents id={arg} />}
          {page === 'score' && <Score />}
        </Fragment>
      </main>
    </>
  );
}
