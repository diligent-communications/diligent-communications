// Connecting a pretend mailbox on a test install, as the person would: start
// from one of the ways in, choose on the pretend Google page, and come back to
// the install's return address as a browser sent on by Google's site would.
// Every request goes to the test install, on this PC.
import type { Answer } from '../../../../contracts/operation.ts';
import { RETURN_PATH } from '../../../host/src/addresses.ts';
import type { Install } from '../../../host/test/helpers/local-install.ts';
import { madeUp } from '../../../host/test/helpers/local-install.ts';
import { screen } from '../../../host/test/helpers/ways.ts';
import type { Screen, Way } from '../../../host/test/helpers/ways.ts';
import { pretendAllow } from './pretend-google.ts';

// The screen of a new install, with the password set and this device signed in.
export async function signedInScreen(install: Install): Promise<Screen> {
  const person = screen(install);
  const answer = await person.call('password_set', { code: install.setupCode, password: madeUp('password') });
  if (answer.result !== 'set') {
    throw new Error(`The password was not set: ${answer.result}`);
  }
  return person;
}

// Google's return, as the browser brings it: a GET of the return address that
// Google's own site started. It carries no session cookie.
export async function returnFromGoogle(install: Install, values: { state: string; code?: string }): Promise<{ status: number; location: string | null }> {
  const response = await install.fetch(`${RETURN_PATH}?${new URLSearchParams(values)}`, {
    redirect: 'manual',
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
  });
  await response.body?.cancel();
  return { status: response.status, location: response.headers.get('location') };
}

// Starts a connection from `way` and allows it on the pretend Google page as
// the pretend account `as`. Returns what start answered and where the return
// sent the browser.
export async function connect(
  install: Install,
  way: Way,
  input: Record<string, unknown>,
  as: string,
): Promise<{ start: Answer; returned: { state: string; code?: string }; location: string | null }> {
  const start = await way.call('account_connect_start', input);
  if (start.result !== 'open_this') {
    throw new Error(`The connection did not start: ${start.result}`);
  }
  const returned = pretendAllow(String(start.address), { as });
  const { location } = await returnFromGoogle(install, returned);
  return { start, returned, location };
}
