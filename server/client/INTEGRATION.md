# Brancher l'app MiSide sur le relais

Le module `relayTransport.ts` a la même interface que `src/services/transport.ts`
(`Transport` : `kind`, `send`, `subscribe`, `addIdentity`, `removeIdentity`, `close`).
Il a été vérifié avec le `tsc` et l'`oxlint` du client, et testé contre le relais Node
avec le vrai `envelope.ts` (`test/adapter.test.ts`).

## 1. Copier le module

```
cp miside-server/client/relayTransport.ts onde/src/services/relayTransport.ts
```

## 2. `src/services/network.ts` : choisir le transport

```ts
import { createRelayTransport, relayConfigured } from './relayTransport';
// …
const transport = relayConfigured() ? createRelayTransport() : createTransport();
```

`relayConfigured()` vaut `true` si `VITE_RELAY_URL` commence par `wss://`
(`ws://localhost` est aussi accepté pour le développement).

## 3. `.env` du client

```
VITE_RELAY_URL=wss://vps-1d7c061a.vps.ovh.net/ws
```

Utilisez la valeur affichée à la fin de `install.sh`. Ensuite :

- supprimez `VITE_TURN_KEY` et le relais public « openrelay » de `rtcSession.ts` ;
- ajoutez le domaine du relais à la CSP (`connect-src wss://…`).

## 4. TURN éphémère + IP masquée pour les inconnus (`rtcSession.ts`, `network.ts`)

Le client ne contient plus aucune clé TURN : il demande des identifiants valables 10 minutes au relais.

```ts
// network.ts, dans createMatchmaker, avant `new RtcSession(...)` :
import { relayIceServers } from './relayTransport';
const ice = await relayIceServers(); // null si pas de relais ou pas de TURN
// … new RtcSession({ transport, myId, match, localStream, iceServers: ice ?? undefined })

// rtcSession.ts : ajoutez `iceServers?: RTCIceServer[]` à RtcSessionOptions, puis :
this.pc = new RTCPeerConnection({
  iceServers: opts.iceServers ?? iceServers,
  // Inconnu = toujours via le TURN : chaque pair ne voit que l'IP du serveur.
  iceTransportPolicy: match.kind === 'random' || getHideIp() ? 'relay' : 'all',
});
```

## 5. Signalements (`src/services/reports.ts`)

```ts
import { submitRelayReport } from './relayTransport';

export async function submitReport(r: Report): Promise<boolean> {
  return submitRelayReport({ target: r.target, reason: r.reason /*, evidence: derniers messages SI l'utilisateur coche « joindre » */ });
}
```

- Raisons reconnues par le serveur : `spam`, `harassment`, `sexual`, `minor`, `violence`, `hate`, `illegal`, `impersonation`, `other`. Tout autre texte est envoyé comme `other` avec le texte en détail.
- Un inconnu est signalé depuis la connexion éphémère qui l'a rencontré : le modérateur voit alors « était en conversation ».
- Envoyez les preuves (`evidence`) uniquement si l'utilisateur l'a choisi : ce sont des messages qu'il a lui-même vus en clair, donc c'est compatible avec le chiffrement de bout en bout.

## 6. Recommandé : DM aux amis hors ligne (`dms.ts`)

Avec le relais, un DM vers un ami hors ligne est gardé chiffré 30 jours puis livré à sa reconnexion. Aujourd'hui, `flush()` n'envoie qu'aux amis « en ligne ». Pour profiter de la file :

```ts
if (!online.has(fid) && !relayConfigured()) continue;
```

## Ce que fait le module (résumé)

- **Une connexion WSS par identité.** La connexion longue durée, chaque identité éphémère de recherche et une connexion de présence à clé jetable sont séparées. Chacune est authentifiée par un défi signé.
- **Messages avec `to`.** Ils restent signés de bout en bout (`sealEnvelope`), sont routés 1:1, puis revérifiés à l'arrivée (`peekEnvelope` + `verifyEnvelope` + nonce). L'expéditeur annoncé par le relais doit être le même que celui de la signature.
- **Présence « searching ».** Elle devient `{t:'search'}` dans la file du serveur. Quand le relais attribue un pair, le module simule sa présence, et le Lobby invite comme avant.
- **Présence longue durée.** Elle passe par des jetons aveugles d'amis. Les deux amis échangent une clé ECDH par un message signé `pkx`. Le jeton du jour est `HMAC(ECDH, "miside-presence-v1|jour")`. Pour chaque ami en ligne, le Lobby reçoit une présence simulée toutes les 4 secondes.
- **Liste d'amis.** Par défaut, elle est lue dans `localStorage["onde.friends.<id>"]`. Sinon, passez `createRelayTransport({ friendIds: () => [...] })`.
