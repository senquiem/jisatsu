/**
 * Primitives cryptographiques communes (WebCrypto : identique sous Node ≥ 20 et Cloudflare Workers).
 *
 * Identité d'un client = hex(SHA-256(clé publique P-256 brute, 65 octets))[:40]
 * (exactement la règle du client : src/services/envelope.ts → idFromPub).
 */

const enc = new TextEncoder();
const subtle = (): SubtleCrypto => crypto.subtle;

export const ID_RULE = /^[0-9a-f]{40}$/;

export function b64(bytes: ArrayBuffer | Uint8Array): string {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
}

export function unb64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const toHex = (u: Uint8Array): string => [...u].map((x) => x.toString(16).padStart(2, '0')).join('');

export function randomHex(bytes: number): string {
  const u = new Uint8Array(bytes);
  crypto.getRandomValues(u);
  return toHex(u);
}

export async function idFromPub(raw: Uint8Array<ArrayBuffer>): Promise<string> {
  const h = new Uint8Array(await subtle().digest('SHA-256', raw));
  return toHex(h.slice(0, 20));
}

/**
 * Vérifie une signature ECDSA P-256 / SHA-256 au format WebCrypto (r‖s, 64 octets)
 * et renvoie l'id lié à la clé, ou null.
 */
export async function verifySignature(pubB64: string, text: string, sigB64: string): Promise<string | null> {
  try {
    if (typeof pubB64 !== 'string' || typeof sigB64 !== 'string' || pubB64.length > 120 || sigB64.length > 120) return null;
    const raw = unb64(pubB64);
    if (raw.length !== 65 || raw[0] !== 4) return null;
    const sig = unb64(sigB64);
    if (sig.length !== 64) return null;
    const key = await subtle().importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, enc.encode(text));
    return ok ? await idFromPub(raw) : null;
  } catch {
    return null;
  }
}

async function hmac(hash: 'SHA-1' | 'SHA-256', secret: string, text: string): Promise<Uint8Array> {
  const key = await subtle().importKey('raw', enc.encode(secret), { name: 'HMAC', hash }, false, ['sign']);
  return new Uint8Array(await subtle().sign('HMAC', key, enc.encode(text)));
}

export const hmacSha256Hex = async (secret: string, text: string): Promise<string> => toHex(await hmac('SHA-256', secret, text));
export const hmacSha1B64 = async (secret: string, text: string): Promise<string> => b64(await hmac('SHA-1', secret, text));

/** Comparaison en temps constant (jetons d'administration). */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * Clé « IP » pour limiter le débit / bannir : IPv4 entière, IPv6 réduite à son préfixe /64
 * (un abonné IPv6 dispose en général d'un /64 entier : sinon il contournerait tout).
 */
export function ipKey(ip: string): string {
  let a = ip.trim();
  if (a.startsWith('::ffff:') && a.includes('.')) a = a.slice(7);
  if (!a.includes(':')) return a;
  const [head, tail = ''] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t].slice(0, 8);
  return `${full
    .slice(0, 4)
    .map((x) => (parseInt(x || '0', 16) || 0).toString(16))
    .join(':')}::/64`;
}
