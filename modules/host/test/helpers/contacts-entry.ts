// A test-only hosted install. OAuth and People both stay inside this fixture.
import { googleCalendar, googleCalendarClient } from '../../../connections/src/calendar.ts';
import { googleContacts, CONTACTS_READONLY } from '../../../connections/src/google-contacts.ts';
import { pretendGoogle, pretendLastingScope, pretendPage, PRETEND_PAGE } from '../../../connections/test/helpers/pretend-google.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { program } from '../../src/worker.ts';
import type { CalendarFor } from '../../src/parts.ts';
import { RETURN_PATH } from '../../src/addresses.ts';

const person = (id: string, displayName: string, email: string, phone?: string) => ({
  resourceName: `people/${id}`,
  names: [{ displayName }],
  emailAddresses: [{ value: email }],
  ...(phone === undefined ? {} : { phoneNumbers: [{ value: phone }] }),
});
const rows = [
  person('fixtureExact', 'Fixture New Name', 'new.fixture@example.com', '(360) 555-0151'),
  person('fixtureAmbiguous', 'Fixture Shared Address', 'shared.fixture@example.com'),
  person('fixtureNew', 'Fixture New Person', 'new-person.fixture@example.com'),
  { resourceName: 'people/fixtureIncomplete', names: [{ displayName: 'Fixture Incomplete' }] },
];
let mode = 'normal';
let reads = 0;
const google = pretendGoogle({
  behave(form) {
    if (form.grant_type !== 'refresh_token') return 'answer';
    const lasting = form.refresh_token ?? '';
    const reopenedGrant = mode === 'reopened' && lasting.startsWith('pretend-lasting.') && form.client_secret === 'pretend-secret-rollback';
    if (!reopenedGrant && !pretendLastingScope(lasting)?.includes(CONTACTS_READONLY)) return 'answer';
    if (mode === 'revoked') return 'reject';
    const fields = { access_token: 'pretend-short.fixture', token_type: 'Bearer', expires_in: 1800 };
    // The archived fixture's provider memory ends when its Worker is replaced.
    if (reopenedGrant) return { fields: { ...fields, scope: `openid email ${CONTACTS_READONLY}` } };
    if (mode === 'broadened') return { fields: { ...fields, scope: `openid email ${CONTACTS_READONLY} https://www.googleapis.com/auth/contacts` } };
    if (mode === 'missing_type') return { fields: { ...fields, token_type: undefined } };
    if (mode === 'wrong_type') return { fields: { ...fields, token_type: 'Other' } };
    if (mode === 'missing_lifetime') return { fields: { ...fields, expires_in: undefined } };
    if (mode === 'expired_token') return { fields: { ...fields, expires_in: 0 } };
    if (mode === 'invalid_lifetime') return { fields: { ...fields, expires_in: '1800' } };
    if (mode === 'invalid_token') return { fields: { ...fields, access_token: 'bad token' } };
    return 'answer';
  },
});

// Test proposals can read existing grants without any Calendar API request.
const calendarFor: CalendarFor = (connections) => googleCalendar(connections.calendarGrants(), googleCalendarClient(async () => {
  throw new Error('Unexpected request to Calendar in the Contacts fixture.');
}));
const built = program(gmailReader, google, calendarFor, undefined, undefined, undefined, (connections, key) => googleContacts(connections.contactsSignIn, async (request) => {
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== 'https://people.googleapis.com' || url.pathname !== '/v1/people/me/connections' ||
      request.redirect !== 'manual' || !request.headers.get('authorization')?.startsWith('Bearer pretend-short.') ||
      url.searchParams.get('sources') !== 'READ_SOURCE_TYPE_CONTACT' || url.searchParams.get('pageSize') !== '10' ||
      url.searchParams.get('sortOrder') !== 'LAST_MODIFIED_DESCENDING' ||
      url.searchParams.get('personFields') !== 'names,emailAddresses,phoneNumbers') {
    throw new Error('Unexpected request to pretend People.');
  }
  reads += 1;
  if (mode === 'forbidden') return new Response(null, { status: 403 });
  if (mode === 'redirect') return Response.redirect('https://example.invalid/');
  if (mode === 'too_large') return new Response('x'.repeat(300 * 1024));
  if (mode === 'empty') return Response.json({ connections: [] });
  if (mode === 'empty_omitted') return Response.json({ totalItems: 0 });
  if (mode === 'unrecognized') return Response.json({ page: [] });
  if (mode === 'invalid_json') return new Response('{');
  if (mode === 'invalid_utf8') return new Response(new Uint8Array([0xff]));
  if (mode === 'invalid_total') return Response.json({ connections: [], totalItems: '0' });
  if (mode === 'invalid_rows') return Response.json({ connections: null });
  if (url.searchParams.has('pageToken')) {
    if (url.searchParams.get('pageToken') !== 'fixture-page-two' || mode === 'page_failure') return new Response(null, { status: 503 });
    if (mode === 'empty_terminal') return Response.json({ totalItems: rows.length });
    return Response.json({
      connections: [person('fixtureLater', 'Fixture Second Page', 'second.fixture@example.com')],
      ...(mode === 'broken_cursor' ? { nextPageToken: 'fixture-page-two' } : {}),
    });
  }
  const connections = mode === 'changed' ? [person('fixtureExact', 'Fixture Revised Name', 'different.fixture@example.com', '+1 360 555 0151'), ...rows.slice(1)] : rows;
  const totalItems = mode === 'missing_later_cursor' ? 6 : mode === 'empty_terminal' ? rows.length : 5;
  return Response.json({ connections, nextPageToken: 'fixture-page-two', totalItems });
}, key));

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === PRETEND_PAGE) {
      const redirect = url.searchParams.get('redirect_uri');
      return pretendPage(url, redirect?.endsWith('/contacts') ? `${RETURN_PATH}/contacts` : RETURN_PATH);
    }
    if (url.pathname === '/__test/contacts') {
      if (request.method === 'POST') mode = url.searchParams.get('mode') ?? 'normal';
      return Response.json({ reads });
    }
    return built.fetch!(request, env, ctx);
  },
} satisfies typeof built;
