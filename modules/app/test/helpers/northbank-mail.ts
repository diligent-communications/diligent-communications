import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS } from '../../../connections/test/helpers/pretend-google.ts';
import { northbank, northbankMorning } from '../fixtures/northbank.ts';

type ProviderState = { db: D1Database; sample: string; reopen: boolean };
const account = PRETEND_ACCOUNTS.work;

async function fingerprint(sample: string, state: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([1, account, sample, state]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function openNorthbankMail(morning = northbankMorning(), state?: ProviderState) {
  if (!Number.isSafeInteger(morning) || morning <= 0) throw new Error('Invalid Northbank morning.');
  const gmail = pretendGmail({ minimal: 'everything', fields: 'ignored' });

  function seed() {
    const mailbox = gmail.mailbox(account);
    for (const mail of northbank.mail) {
      mailbox.add({
        id: mail.id, thread: mail.id, labels: ['INBOX'], at: morning - mail.minutesAgo * 60_000, says: mail.subject,
        words: { sender: `${mail.sender} <${mail.address}>`, subject: mail.subject, body: mail.body },
        headers: [{ name: 'Message-ID', value: `<${mail.id}@northbank-workshop.example>` }],
      });
    }
  }

  if (state === undefined) {
    seed();
    return gmail;
  }

  const { db, sample, reopen } = state;
  if (!/^[a-f0-9]{64}$/.test(sample)) throw new Error('Invalid Northbank provider identity.');
  if (!reopen) {
    await db.prepare(`CREATE TABLE northbank_provider (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      sample TEXT NOT NULL, digest TEXT NOT NULL, snapshot TEXT NOT NULL CHECK (json_valid(snapshot))
    ) STRICT`).run();
  }
  const stored = await db.prepare('SELECT sample, digest, snapshot FROM northbank_provider WHERE slot = 1')
    .first<{ sample: string; digest: string; snapshot: string }>();
  let last: string;
  if (reopen) {
    if (stored?.sample !== sample || stored.digest !== await fingerprint(sample, stored.snapshot)) {
      throw new Error('The saved fictional provider does not match this sample.');
    }
    gmail.restore(account, JSON.parse(stored.snapshot) as ReturnType<typeof gmail.snapshot>);
    last = JSON.stringify(gmail.snapshot(account));
    if (last !== stored.snapshot) throw new Error('Invalid Northbank provider snapshot.');
  } else {
    seed();
    last = JSON.stringify(gmail.snapshot(account));
    const digest = await fingerprint(sample, last);
    await db.prepare('INSERT INTO northbank_provider VALUES (1, ?, ?, ?)').bind(sample, digest, last).run();
  }

  // Each provider answer follows its own durable write. A failed write
  // closes this runtime's mailbox, including reads of its unkept state.
  let ready = Promise.resolve();
  let failed = false;
  return {
    ...gmail,
    send(request: Request) {
      const identity = /^Bearer pretend-short\.(\d{1,30})\./.exec(request.headers.get('authorization') ?? '')?.[1];
      if (identity !== account) return Promise.resolve(new Response(null, { status: 401 }));
      const answer = ready.then(async () => {
        if (failed) throw new Error('The fictional provider could not keep its state.');
        try {
          const response = await gmail.send(request);
          const snapshot = JSON.stringify(gmail.snapshot(account));
          if (snapshot !== last) {
            const digest = await fingerprint(sample, snapshot);
            const saved = await db.prepare('UPDATE northbank_provider SET digest = ?, snapshot = ? WHERE slot = 1 AND sample = ?')
              .bind(digest, snapshot, sample).run();
            if (saved.meta.changes !== 1) throw new Error('The fictional provider state could not be kept.');
            last = snapshot;
          }
          return response;
        } catch (error) {
          failed = true;
          throw error;
        }
      });
      ready = answer.then(() => undefined, () => undefined);
      return answer;
    },
  };
}
