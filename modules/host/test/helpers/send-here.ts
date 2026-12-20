// Test requests stop at a redirect in both Node and the local Worker.
export function sendHere(target: string | URL | Request, init?: RequestInit): Promise<Response> {
  return fetch(target, { ...init, redirect: 'manual' });
}
