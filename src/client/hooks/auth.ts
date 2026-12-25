// localStorage is scoped to this exact origin including the port. A cookie would be
// sent to every other app on localhost. Sandboxed email iframes cannot read it.
const STORAGE_KEY = 'mail-api-token';
export const AUTH_REQUIRED_EVENT = 'mail-auth-required';

export function authHeaders(): Record<string, string> {
  const token = localStorage.getItem(STORAGE_KEY);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Checks a pasted token with the server and keeps it only if it is accepted. */
export async function unlock(input: string): Promise<boolean> {
  const token = input.trim();
  if (!/^[0-9a-f]{64}$/.test(token)) return false;
  const res = await fetch('/api/build-status', { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) return false;
  if (!res.ok) throw new Error('Server error');
  localStorage.setItem(STORAGE_KEY, token);
  return true;
}

let served = false;
/** Records that the API has answered, so the app on screen holds real state. */
export const markServed = () => {
  served = true;
};
export const hasBeenServed = () => served;

export const hasToken = () => localStorage.getItem(STORAGE_KEY) !== null;
