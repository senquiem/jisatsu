# Relais MiSide : protocole, sécurité, données et compromis

## 1. Architecture

```
App (PWA) ──WSS/TLS──► Relais (Node+Caddy sur VPS, ou Worker + Durable Object)
   │                     · défi signé ECDSA P-256 → socket liée à id = SHA-256(clé publique)[:20]
   │                     · routage 1:1 d'enveloppes opaques, jamais de diffusion
   │                     · file de mise en relation côté serveur (voice/text/video, textOnly)
   │                     · présence : jetons aveugles entre amis
   │                     · file hors ligne : blobs chiffrés, 30 j, plafonds
   │                     · signalements, bannissements (id + empreinte d'IP)
   │                     · journal légal séparé (IP, port, horodatage, id de connexion), 1 an
   └──DTLS-SRTP──► TURN (coturn / Cloudflare) avec identifiants HMAC éphémères
                   iceTransportPolicy:'relay' pour les inconnus
```

Le code commun est dans `src/core/` (protocole, routage, limites, stockage SQL, journal légal, TURN, admin). Il existe deux enveloppes autour :

- `src/node/server.ts` : `ws` + `node:sqlite`, sans aucune dépendance native ;
- `src/cloudflare/worker.ts` : Durable Objects en hibernation + SQLite, juridiction UE.

## 2. Trames (JSON sur WebSocket)

| Sens | Trame | Rôle |
|---|---|---|
| S→C | `{t:'challenge', v:1, nonce}` | nonce aléatoire de 32 octets, à usage unique |
| C→S | `{t:'auth', kind, pub, sig}` | `sig = ECDSA(“miside-relay-auth-v1\n<host>\n<kind>\n<nonce>”)` |
| S→C | `{t:'ready', id, kind, maxEnvelope}` | socket liée à `id` |
| C→S | `{t:'send', to, env, store?, ref?}` | enveloppe opaque vers UN id |
| S→C | `{t:'msg', from, env, queued?, qid?, ts?}` | `from` = id authentifié par le relais |
| S→C | `{t:'ack', ref, status}` | `delivered` / `queued` / `offline` |
| C→S | `{t:'got', qids}` | accusé de réception de la file hors ligne : les messages sont supprimés |
| C→S | `{t:'search', mode, textOnly?}` / `{t:'unsearch'}` | réservé aux connexions éphémères |
| S→C | `{t:'match', peer, mode, textOnly}` | pair attribué par le serveur |
| C→S | `{t:'presence', tokens}` | jusqu'à 512 jetons hexadécimaux |
| S→C | `{t:'presence', token, online}` | un autre détenteur du jeton est (ou n'est plus) connecté |
| C→S | `{t:'turn'}` → `{t:'turn', iceServers, ttl}` | identifiants TURN éphémères |
| C→S | `{t:'report', reported, reason, details?, evidence?}` | réponse `{t:'report-ok', id}` |
| C↔S | `{t:'ping'}` / `{t:'pong'}` | maintien de connexion |
| S→C | `{t:'err', code, ref?}` | `forbidden`, `rate`, `too-large`, `quota`, `recipient-full`… |

Codes de fermeture :

| Code | Motif |
|---|---|
| 4001 | authentification refusée |
| 4002 | délai d'authentification dépassé (10 s) |
| 4003 | banni |
| 4004 | trop de connexions |
| 4009 | trame trop grande |
| 4029 | débit dépassé |
| 4030 | expulsé par un modérateur |

## 3. Règles de sécurité appliquées par le relais

**Défi signé**
- Il est lié au domaine du relais, au type de connexion et à un nonce à usage unique. Une signature ne peut donc être ni rejouée, ni relayée vers un autre serveur, ni réutilisée pour un autre type.
- Un même id ne peut pas être à la fois `main` et `eph`.
- Un id peut avoir au maximum 4 connexions.

**Connexion éphémère** (une clé neuve à chaque recherche)
- Elle ne peut écrire qu'aux pairs que le serveur lui a attribués.
- Personne d'autre ne peut lui écrire.
- Elle ne peut pas déposer de message dans la file hors ligne.
- Le serveur n'apparie jamais deux fois la même paire.

**Connexion `presence`**
- Sa clé est jetable, renouvelée à chaque connexion.
- Elle ne peut ni envoyer ni recevoir de messages : seulement des jetons.

**Enveloppes**
- Le relais ne les lit pas. Le client les signe de bout en bout (`envelope.ts`) et le destinataire les revérifie.
- Le contenu sensible est chiffré de bout en bout : signalisation WebRTC en AES-GCM (ECDH de session), DM en Olm/Double Ratchet.
- Le relais ne peut ni forger ni modifier un message. Le module client rejette tout message dont l'expéditeur signé diffère de l'expéditeur annoncé par le relais.

**Limites** (`src/core/protocol.ts`, `DEFAULT_LIMITS`)

| Élément | Limite |
|---|---|
| Trame | 96 Kio |
| Enveloppe | 80 Kio |
| Trames par connexion | 40/s (rafale 120) |
| Trames par IP | 200/s |
| Nouvelles connexions par IP | rafale 30, puis 1 toutes les 2 s |
| Connexions simultanées par IP | 64 (CGNAT mobile) |
| Recherches | 2/s |
| TURN | 10/min |
| Signalements | 5 par 10 min, 30 par IP et par jour |
| File hors ligne par destinataire | 500 messages / 8 Mio |
| File hors ligne par expéditeur | 500 dépôts/jour |

- En IPv6, les limites et les bannissements s'appliquent au préfixe /64.
- Au-delà de 200 infractions, la connexion est coupée.
- Un client trop lent (plus de 2 Mio en attente) perd ses messages.

**Administration**
- Jeton Bearer d'au moins 24 caractères, comparé en temps constant, au maximum 20 échecs par minute.
- Node : l'API n'écoute que sur 127.0.0.1.

**TURN (coturn)**
- `use-auth-secret` : les identifiants expirent après 10 min et ne contiennent pas l'id de l'utilisateur.
- Pas de relais ouvert. Les adresses privées, loopback, link-local et CGNAT sont interdites (anti-SSRF).
- TLS 1.2 minimum, quotas par utilisateur et au total, débit maximal par session.

## 4. Données : ce qui existe, où, combien de temps

| Donnée | Où | Durée | Commentaire |
|---|---|---|---|
| Routage (qui est connecté, files de recherche, jetons de présence) | RAM | durée de la connexion | jamais écrit sur disque |
| id → empreinte d'IP | RAM | 24 h | sert uniquement à bannir l'IP d'un id signalé |
| File hors ligne | base du relais | 30 j max, supprimée à l'accusé | blob chiffré, destinataire, expéditeur, date |
| Signalements | base du relais | 180 j | ce que le signalant a choisi d'envoyer, plus l'empreinte d'IP du signalé si elle est connue |
| Bannissements | base du relais | jusqu'à la date de fin | id ou empreinte HMAC d'IP |
| **Journal légal** | **base séparée** (`/opt/miside/legal` ou Durable Object `LegalLog`) | **1 an**, puis purge automatique | voir §5 |
| Journaux d'accès HTTP | aucun | — | pas de `log` dans Caddy, `observability` désactivée chez Cloudflare |
| Journaux techniques (stdout) | Docker / journald | 30 Mo par service, 1 mois | erreurs uniquement, aucun contenu |

**Aucun outil d'analyse tiers. Aucune donnée de profil (pseudo, photo).** Le relais ne connaît que des empreintes de clés.

## 5. Journal légal (LCEN art. 6, décret n° 2021-1362)

En tant qu'hébergeur ou fournisseur de service, l'opérateur doit conserver **un an** les données qui permettent d'identifier l'origine d'une connexion. Le relais enregistre, pour chaque connexion WebSocket :

- les événements `open`, `auth` et `close`, horodatés ;
- l'identifiant de connexion (aléatoire) ;
- l'adresse IP source et le port source ;
- après authentification, l'identifiant pseudonyme (empreinte de la clé) et le type de connexion.

Le journal ne contient **jamais** : le contenu, les destinataires, les mises en relation, les amis, la présence.

Il est protégé ainsi :

- **Ajout seul.** Des déclencheurs SQLite interdisent toute modification, et toute suppression d'une ligne de moins d'un an.
- **Chiffré à la ligne.** IP, port et id sont chiffrés en ECDH P-256 + HKDF + AES-256-GCM pour une clé publique. La clé privée n'est **pas** sur le serveur : elle est affichée une fois par `install.sh` ou générée par `npm run legal:keygen`. Le serveur ne peut donc pas relire son propre journal.
- **Réquisition.** On exporte avec `miside-mod legal-export 2026-01-01 2026-01-31 > export.json`, puis on déchiffre hors ligne avec `LEGAL_PRIVATE_KEY=… npm run legal:decrypt -- export.json [ip|id]`.

Limites connues :

- **Cloudflare ne transmet pas le port source aux Workers** (le champ reste vide). La date, l'heure et l'IP sont journalisées. À compléter, si besoin, par une demande à Cloudflare, ou en préférant l'option VPS.
- Le TURN (coturn) n'écrit que des journaux techniques à rotation courte. La connexion WSS authentifiée de chaque utilisateur, avec son IP, est déjà dans le journal légal.

> Ceci n'est pas un avis juridique. Faites valider la politique de conservation, les mentions RGPD (registre, AIPD, politique de confidentialité) et le point de contact DSA par un juriste.

## 6. Compromis assumés (à lire avant de promettre « comme Signal »)

1. **Le relais voit le graphe des communications pendant qu'elles ont lieu.** Pour router un message, il voit qu'à un instant donné, l'id A écrit à l'id B. Il ne l'enregistre pas (pas de journal de routage), mais un serveur compromis pourrait l'observer en direct. Pour les messages hors ligne, l'expéditeur est stocké jusqu'à la livraison. *Évolution possible :* « sealed sender » (expéditeur dans le chiffré, jeton de livraison anonyme), comme Signal.
2. **Présence des amis.** Le relais voit que deux connexions anonymes partagent un jeton, donc que « deux personnes connectées en ce moment sont amies ». Il ne connaît pas leurs ids, puisque les connexions de présence ont des clés jetables, mais il peut recouper par IP et par horaire. Les jetons changent chaque jour et ne sont jamais stockés. Signal n'a pas de présence du tout : pour une confidentialité maximale, désactivez cette fonction côté app (elle est optionnelle).
3. **IP.** Le relais (et le TURN) voient l'IP de chaque utilisateur. C'est inévitable, et même requis par la loi française pour le journal légal. Les inconnus, eux, ne voient que l'IP du TURN (`iceTransportPolicy:'relay'`).
4. **Échange de clé `pkx` entre amis.** Il est TOFU, authentifié par la signature de l'id long terme (lié à la clé). Un changement de clé ECDH venant du même id signé est accepté : c'est le cas d'une réinstallation.
5. **Messages hors ligne.** Leur fraîcheur est jugée sur la date de dépôt (31 j). Un relais malveillant pourrait rejouer un ancien DM que le client a oublié (anti-rejeu en mémoire seulement). L'effet est nul pour les DM, car le ratchet Olm refuse une clé de message déjà utilisée et les ids de message sont dédupliqués. La file n'accepte que `dm`, `dm-hello`, `dm-key` et `pkx`.
6. **Bannissement.** Un inconnu change de clé à chaque recherche : c'est donc l'empreinte d'IP qui compte (gardée 24 h en RAM après sa dernière connexion). Bannir une IP peut toucher d'autres personnes derrière le même CGNAT : utilisez des durées courtes.
7. **Une seule instance** (un Durable Object, ou un VPS). C'est simple et suffisant pour quelques milliers d'utilisateurs simultanés. Au-delà, il faudra répartir les files par région.
8. **Audit.** Ce code a été revu et testé automatiquement. Avant d'annoncer une sécurité « niveau Signal », faites faire un audit humain externe (crypto + relais).
