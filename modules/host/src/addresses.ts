// The addresses host answers on, and the cookie the person's session travels
// in. They are stated here once. The command line reads them from here.

// The address of an operation is this followed by its name.
export const OPERATION_PATH = '/api/';

export const SESSION_COOKIE = 'diligent_session';

// The address Google sends the person's browser back to after they allow the
// permission. The person gives Google this path on the install's own address.
export const RETURN_PATH = '/connect/google';

// The names a PC answers to by itself. Only there may a session or a
// password travel over a plain `http://` address.
export const THIS_PC: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];
