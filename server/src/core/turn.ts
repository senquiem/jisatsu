/**
 * Identifiants TURN éphémères : le client ne contient AUCUNE clé, il demande des identifiants
 * valables quelques minutes au relais, après authentification.
 *
 *  - coturn (VPS) : mécanisme « TURN REST API » (use-auth-secret) :
 *      username = "<expiration unix>:<étiquette aléatoire>"   (jamais l'id de l'utilisateur)
 *      password = base64(HMAC-SHA1(secret partagé, username))
 *  - Cloudflare Realtime TURN : POST /v1/turn/keys/<id>/credentials/generate-ice-servers
 *
 * Côté client : iceTransportPolicy:'relay' pour les inconnus → chaque pair ne voit que l'IP du TURN.
 */
import { hmacSha1B64, randomHex } from './crypto';

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface TurnProvider {
  issue(now: number): Promise<{ iceServers: IceServer[]; ttl: number }>;
}

export function coturnProvider(opts: { secret: string; urls: string[]; ttlSec?: number }): TurnProvider {
  const ttl = opts.ttlSec ?? 600;
  if (!opts.secret || opts.secret.length < 16) throw new Error('TURN_SECRET trop court (≥ 16 caractères)');
  return {
    async issue(now) {
      const username = `${Math.floor(now / 1000) + ttl}:${randomHex(6)}`;
      const credential = await hmacSha1B64(opts.secret, username);
      return { iceServers: [{ urls: opts.urls, username, credential }], ttl };
    },
  };
}

export function cloudflareTurnProvider(opts: { keyId: string; apiToken: string; ttlSec?: number; fetchImpl?: typeof fetch }): TurnProvider {
  const ttl = opts.ttlSec ?? 900;
  const f = opts.fetchImpl ?? fetch;
  return {
    async issue() {
      const res = await f(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(opts.keyId)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${opts.apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl }),
      });
      if (!res.ok) throw new Error(`TURN Cloudflare : HTTP ${res.status}`);
      const body = (await res.json()) as { iceServers?: IceServer[] | IceServer };
      const list = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
      // On ne garde que les serveurs TURN (le STUN révèle l'IP publique : inutile en mode relais).
      const iceServers = list.filter((s) => s.username && s.credential);
      if (!iceServers.length) throw new Error('TURN Cloudflare : réponse vide');
      return { iceServers, ttl };
    },
  };
}
