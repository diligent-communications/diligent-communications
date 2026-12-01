// Starts a local install to check the Mail tab's locked frame in a real
// browser. It is not a test and not part of the program: run it from the
// repository root with
//
//   node modules/app/test/frame-check.ts
//
// It connects the pretend work mailbox through the pretend Google, whose
// page is on the install itself. That mailbox holds a newsletter laid out as
// its sender laid it out, with an outside picture, an outside background and
// stylesheet, a script, a handler, a refresh, a link that runs a script, a
// link that tries to move the whole page, an SVG link to the other frame page
// and a form (the pretend Gmail's `pictures` shape), tied to a made-up
// matter. It prints the address of that conversation and a password made for
// this run. In the browser:
//
// - before the tap, the line beside the frame says how many outside things
//   the frame's rules held back, the picture is not shown, and the page heard
//   no message from the mail's own script, handler or link;
// - the frame's document cannot be reached from the page
//   (`document.querySelector('iframe.mail-frame').contentDocument` is null);
// - after Show pictures, the frame comes from `/mail-frame-pictures` and the
//   picture is shown; the script, handler and link still send nothing.
//
// The install answers on this PC's own address only, and stops with Ctrl+C
// or by itself after an hour.
import type { Link } from '../../../contracts/link.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { newMatterId, newMatterWrites } from '../../brief/src/brief.ts';
import { THIS_PC } from '../../host/src/addresses.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { linkWrite, newLinkId } from '../../links/src/links.ts';
import { newMessageId, noticeWrite } from '../../sources/src/sources.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';

const install = await startInstall({ pretendGoogle: true });
let stopping = false;

async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    try {
      await install.close();
    } finally {
      process.exit(code);
    }
  }
  return new Promise(() => {});
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
  process.on(signal, () => void stop(0));
}
setTimeout(() => void stop(0), 60 * 60_000).unref();

try {
  if (!THIS_PC.includes(new URL(install.origin).hostname)) {
    throw new Error("The install is not on this PC's own address.");
  }
  const password = madeUp('frame');
  const person = screen(install);
  await person.call('password_set', { code: install.setupCode, password });
  await connect(install, person, { label: 'Work', ...pretendSetup('frame') }, PRETEND_ACCOUNTS.work);
  const account = ((await person.call('account_list')).accounts as { id: string }[])[0]!.id;
  // The newsletter belongs to a made-up matter, so its row shows the matter.
  const now = new Date();
  const matter: Matter = { id: newMatterId(), version: 1, kind: 'reply', lane: 'jobs', title: 'Porch steps timber', next_action: 'Check the delivery', owed_by: 'you', summary: 'The timber order.', latest_update: 'Confirmed.', timing: 'This week', state: 'open', snoozed_until: null, main_action: 'reply', notes: '', due: null, set_by_you: [] };
  const message = { id: newMessageId(), kind: 'mail' as const, account, provider_id: 'pv-timber-link', thread: 'pt-work-timber', happened_at: now.toISOString(), noticed_at: now.toISOString(), hints: [], reachable: 'yes' as const, outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null };
  const link: Link = { id: newLinkId(), kind: 'message', matter: matter.id, message: message.id, person: null, state: 'active', made_by: 'you', made_at: now.toISOString(), accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: 'The timber order.', sender: 'Timber Yard', sent_at: now.toISOString() };
  const database = await install.database();
  for (const write of [...newMatterWrites(matter, 'you', now), noticeWrite(message), linkWrite(link)]) {
    await database.prepare(write.sql).bind(...write.values).run();
  }
  const thread =`${install.origin}/#/mail/thread/pt-work-timber?${new URLSearchParams({ account, place: 'primary' })}`;
  process.stdout.write(`Sign in at ${install.origin}/ with this password, made for this run only:\n${password}\nThen open the newsletter:\n${thread}\nStop with Ctrl+C.\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'The install did not start.'}\n`);
  await stop(1);
}
