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
| S→C | `{t:'ack', ref, status}` | toujours `accepted` : le relais ne dit pas si le destinataire est en ligne, si l'enveloppe a été mise en file ou jetée (file pleine, quota) |
| C→S | `{t:'got', qids}` | accusé de réception de la file hors ligne : les messages sont supprimés |
| C→S | `{t:'search', mode, textOnly?}` / `{t:'unsearch'}` | réservé aux connexions éphémères |
| S→C | `{t:'match', peer, mode, textOnly}` | pair attribué par le serveur |
| S→C | `{t:'alone', bots, personas?}` | personne d'autre ne cherche (envoyé une fois, quand la connexion entre dans la file). `bots:true` seulement si une clé IA est configurée et que le plafond du jour n'est pas atteint ; `personas` = données publiques des 5 personnages (`id, pseudo, gender, age, city, bio, seed`, jamais la consigne). La connexion **reste dans la file** : une vraie personne qui arrive est appariée avec elle (`match`) |
| C→S | `{t:'bot', persona, history:[{r:'u'\|'b', c}], ref}` → `{t:'bot-reply', ref, parts:[…], end?}` | personnage IA (connexion `eph` uniquement, voir §7). Sans état côté serveur : l'historique est renvoyé à chaque tour (30 messages / 6000 caractères max, message utilisateur ≤ 500 caractères). Erreurs : `bot-off`, `bad-persona`, `bad-history`, `bot-busy`, `bot-rate`, `bot-limit` |
| C→S | `{t:'presence', tokens}` | jusqu'à 512 jetons hexadécimaux — connexion `presence` uniquement |
| S→C | `{t:'presence', token, online}` | un autre détenteur du jeton est (ou n'est plus) connecté |
| C→S | `{t:'avoid', target, ref?}` → `{t:'avoid-ok', ref, target}` | ne plus être apparié avec un inconnu rencontré (`eph` ou `main`) ; `err bad-target` si ce n'est pas une rencontre récente |
| C→S | `{t:'turn'}` → `{t:'turn', iceServers, ttl}` | identifiants TURN éphémères |
| C→S | `{t:'report', reported, reason, details?, evidence?}` | réponse `{t:'report-ok', id}` |
| C↔S | `{t:'ping'}` / `{t:'pong'}` | maintien de connexion |
| S→C | `{t:'err', code, ref?}` | `forbidden`, `rate`, `too-large`, `bad-recipient`… — seulement sur la trame de l'expéditeur, jamais sur l'état du destinataire |

Codes de fermeture :

| Code | Motif |
|---|---|
| 4001 | authentification refusée |
| 4002 | délai d'authentification dépassé (10 s) |
| 4003 | banni |
| 4004 | trop de connexions |
| 4009 | trame trop grande |
| 4029 | débit dépassé, ou trop d'échecs d'authentification depuis cette IP (`auth-failures`) |
| 4030 | expulsé par un modérateur |

## 3. Règles de sécurité appliquées par le relais

**Défi signé**
- Il est lié au domaine du relais, au type de connexion et à un nonce à usage unique. Une signature ne peut donc être ni rejouée, ni relayée vers un autre serveur, ni réutilisée pour un autre type.
- Un même id ne peut pas être à la fois `main` et `eph`.
- Un id peut avoir au maximum 4 connexions.
- Échecs d'authentification : 10 par IP, puis 1 par minute ; au-delà, les nouvelles connexions de cette IP sont refusées d'emblée.

**Pas d'oracle de présence**
- L'accusé d'envoi est toujours `{status:'accepted'}` : en ligne, hors ligne, mis en file, ou jeté (file du destinataire pleine, quota dépassé, éphémère non apparié). Sinon, quiconque connaît un id saurait en temps réel s'il est connecté, en contournant les jetons de présence aveugles.
- La taille maximale d'une enveloppe à stocker est vérifiée AVANT de regarder si le destinataire est connecté.
- Limite connue : un écart de temps de réponse (écriture en base) reste mesurable en théorie.

**Connexion éphémère** (une clé neuve à chaque recherche)
- Elle ne peut écrire qu'aux pairs que le serveur lui a attribués.
- Personne d'autre ne peut lui écrire.
- Elle ne peut pas déposer de message dans la file hors ligne.
- Le serveur n'apparie jamais deux fois la même paire.

**Exclusion après signalement / blocage (`avoid`)**
- Les ids éphémères changent à chaque recherche : bloquer un id ne suffirait pas. L'exclusion est donc posée entre les **empreintes d'IP** des deux personnes, symétrique, pendant **24 h**, persistée (table `avoid`), et la file de mise en relation saute les paires exclues.
- Déclencheurs : `{t:'avoid', target}`, ou un signalement (`report`) envoyé depuis une connexion `eph` contre un pair rencontré.
- On ne peut exclure que SES rencontres : `target` doit être un pair de la connexion (tant qu'elle est ouverte), ou un pair rencontré depuis la même IP dans les **5 minutes** qui suivent la fin de la rencontre (le client peut avoir déjà changé de connexion éphémère). Sinon : `err bad-target`.
- Au plus 200 exclusions actives par empreinte d'IP (les plus anciennes sautent) et 30 demandes par 10 min.
- Limites : derrière une même IP (CGNAT, même Wi-Fi), l'exclusion est impossible sans bloquer tous les voisins — elle est ignorée ; et elle frappe aussi d'autres personnes derrière les mêmes IP. Un changement d'IP (4G ↔ Wi-Fi) la contourne.

**Connexion `presence`**
- Sa clé est jetable, renouvelée à chaque connexion.
- Elle ne peut ni envoyer ni recevoir de messages : seulement des jetons.
- C'est la SEULE connexion qui peut envoyer des jetons (`main` et `eph` reçoivent `forbidden`) : les jetons ne sont jamais liés à un id long terme.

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
| TURN | 10/min par connexion, 30 par 10 min par IP |
| Signalements | 5 par 10 min, 30 par IP et par jour |
| Enveloppe mise en file | 16 Kio (le plus gros envoi légitime mesuré ≈ 5 Kio : DM de 1000 caractères chiffré Olm) |
| File hors ligne par destinataire | 500 messages / 8 Mio |
| File hors ligne par couple (expéditeur, destinataire) | 50 messages — un inconnu ne peut pas remplir la file d'un autre |
| File hors ligne par expéditeur | 500 dépôts/jour |
| File hors ligne par IP | 2000 dépôts et 16 Mio par jour (la rotation de clés n'y change rien) |
| File hors ligne au total | 2 Gio |

Au-delà d'un plafond de la file, l'enveloppe est jetée sans le dire (voir « Pas d'oracle de présence ») ; le compteur `queueDropped` de `miside-mod stats` les compte.

- En IPv6, les limites et les bannissements s'appliquent au préfixe /64.
- Au-delà de 200 infractions, la connexion est coupée.
- Un client trop lent (plus de 2 Mio en attente) perd ses messages.

**Administration**
- Jeton Bearer d'au moins 24 caractères, comparé en temps constant, au maximum 20 échecs par minute.
- Node : l'API n'écoute que sur 127.0.0.1.

**TURN (coturn)**
- `use-auth-secret` : les identifiants expirent après 10 min et ne contiennent pas l'id de l'utilisateur.
- Pas de relais ouvert. Interdits comme pairs (anti-SSRF) : l'IP publique du serveur lui-même, les adresses privées, loopback, link-local, CGNAT, `::`, IPv4 mappées en IPv6 (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`), `192.0.0.0/24`, `198.18.0.0/15`, `240.0.0.0/4`, multidiffusion. Pas d'allocations TCP (`--no-tcp-relay`).
- TLS 1.2 minimum, quotas par identifiant (12) et au total (4000), débit maximal par session.
- Le secret partagé est dans un fichier root 600 monté en lecture seule (`/opt/miside/coturn/turnserver.conf`), pas sur la ligne de commande.
- Conteneur sans capacités sauf `SETUID`/`SETGID` (pour descendre vers `nobody`), `no-new-privileges`, mémoire et nombre de processus bornés.
- **Aucun journal** (`--no-stdout-log --log-file=/dev/null`) : les journaux de coturn contiennent les IP de chaque session.

## 4. Données : ce qui existe, où, combien de temps

| Donnée | Où | Durée | Commentaire |
|---|---|---|---|
| Routage (qui est connecté, files de recherche, jetons de présence) | RAM | durée de la connexion | jamais écrit sur disque |
| id → empreinte d'IP | RAM | 24 h | sert uniquement à bannir l'IP d'un id signalé |
| File hors ligne | base du relais | 30 j max, supprimée à l'accusé | blob chiffré, destinataire, expéditeur, date |
| Signalements | base du relais | 180 j | ce que le signalant a choisi d'envoyer, plus l'empreinte d'IP du signalé si elle est connue |
| Bannissements | base du relais | jusqu'à la date de fin | id ou empreinte HMAC d'IP |
| Exclusions de mise en relation | base du relais | 24 h | paire d'empreintes HMAC d'IP (après signalement / blocage d'un inconnu) |
| Rencontres récentes (pour `avoid`) | RAM | ~5 min après la fin | empreinte d'IP → (id éphémère du pair, empreinte d'IP du pair) |
| **Journal légal** | **base séparée** (`/opt/miside/legal`, système de fichiers dédié de 2 Go, ou Durable Object `LegalLog`) | **1 an**, puis purge automatique | voir §5 |
| Journaux d'accès HTTP | aucun | — | pas de `log` dans Caddy, `observability` désactivée chez Cloudflare |
| Conversations avec un personnage IA | **aucun stockage** sur le relais (RAM le temps de la requête) ; transmises au fournisseur d'IA (Groq, États-Unis) | — | compteurs seulement dans `/admin/stats` (requêtes du jour, refus, filtrages) ; rien au journal légal |
| Journaux techniques (stdout) | Docker / journald | 30 Mo par service, 1 mois | erreurs uniquement, aucun contenu, aucune IP ; coturn : rien |

**Aucun outil d'analyse tiers. Aucune donnée de profil (pseudo, photo).** Le relais ne connaît que des empreintes de clés.

**Les empreintes d'IP ne sont pseudonymes que tant que le serveur n'est pas compromis.** Ce sont des HMAC-SHA256 de l'IP (préfixe /64 en IPv6) avec `IP_HASH_SECRET`, tronqués à 128 bits. Elles ne sont pas réversibles sans ce secret, mais le secret est sur le serveur (fichier `.env`) : quiconque l'obtient (intrusion, saisie, sauvegarde mal protégée) peut recalculer l'empreinte de n'importe quelle IP — l'espace IPv4 entier se parcourt en quelques minutes — et donc relier signalements et bannissements à des adresses IP. Ce sont des données personnelles au sens du RGPD (pseudonymisées, pas anonymisées). Changer `IP_HASH_SECRET` rend les anciennes empreintes inutilisables (et lève de fait les bannissements d'IP).

## 5. Journal légal (LCEN art. 6, décret n° 2021-1362)

En tant qu'hébergeur ou fournisseur de service, l'opérateur doit conserver **un an** les données qui permettent d'identifier l'origine d'une connexion. Le relais enregistre, pour chaque connexion WebSocket :

- les événements `open`, `auth` et `close`, horodatés ;
- l'identifiant de connexion (aléatoire) ;
- l'adresse IP source et le port source ;
- après authentification, l'identifiant pseudonyme (empreinte de la clé) et le type de connexion.

Le journal ne contient **jamais** : le contenu, les destinataires, les mises en relation, les amis, la présence.

Il est protégé ainsi :

- **Ajout seul.** Des déclencheurs SQLite interdisent toute modification, et toute suppression d'une ligne de moins d'un an.
- **Seulement les connexions admises.** Une connexion refusée d'emblée (débit, nombre de connexions par IP, échecs d'authentification répétés, IP bannie) n'écrit rien : un flood ne peut pas gonfler un journal qu'on ne peut pas effacer. `open` n'est écrit qu'après ces contrôles ; `close` seulement si `open` l'a été.
- **Taille bornée (VPS).** `install.sh` place `/opt/miside/legal` sur une image ext4 de 2 Go (`/var/lib/miside/legal.img`, montée via `/etc/fstab`). Si elle se remplit, les nouvelles lignes échouent (erreur dans les journaux du relais) mais le service continue et le disque du serveur n'est pas saturé. Pour l'agrandir : arrêter le relais, `umount /opt/miside/legal`, `truncate -s 4G /var/lib/miside/legal.img`, `e2fsck -f` puis `resize2fs` sur l'image, `mount /opt/miside/legal`.
- **Chiffré à la ligne.** IP, port et id sont chiffrés en ECDH P-256 + HKDF + AES-256-GCM pour une clé publique. La clé privée n'est **pas** sur le serveur : elle est affichée une fois par `install.sh` ou générée par `npm run legal:keygen`. Le serveur ne peut donc pas relire son propre journal.
- **Réquisition.** On exporte avec `miside-mod legal-export 2026-01-01 2026-01-31 > export.json`, puis on déchiffre hors ligne avec `LEGAL_PRIVATE_KEY=… npm run legal:decrypt -- export.json [ip|id]`.

Limites connues :

- **Cloudflare ne transmet pas le port source aux Workers** (le champ reste vide). La date, l'heure et l'IP sont journalisées. À compléter, si besoin, par une demande à Cloudflare, ou en préférant l'option VPS.
- Le TURN (coturn) n'écrit aucun journal. La connexion WSS authentifiée de chaque utilisateur, avec son IP, est déjà dans le journal légal.

> Ceci n'est pas un avis juridique. Faites valider la politique de conservation, les mentions RGPD (registre, AIPD, politique de confidentialité) et le point de contact DSA par un juriste.

## 6. Compromis assumés (à lire avant de promettre « comme Signal »)

1. **Le relais voit le graphe des communications pendant qu'elles ont lieu.** Pour router un message, il voit qu'à un instant donné, l'id A écrit à l'id B. Il ne l'enregistre pas (pas de journal de routage), mais un serveur compromis pourrait l'observer en direct. Pour les messages hors ligne, l'expéditeur est stocké jusqu'à la livraison. *Évolution possible :* « sealed sender » (expéditeur dans le chiffré, jeton de livraison anonyme), comme Signal — voir [`sealed-sender.md`](sealed-sender.md).
2. **Présence des amis.** Le relais voit que deux connexions anonymes partagent un jeton, donc que « deux personnes connectées en ce moment sont amies ». Il ne connaît pas leurs ids, puisque les connexions de présence ont des clés jetables, mais il peut recouper par IP et par horaire. Les jetons changent chaque jour et ne sont jamais stockés. Signal n'a pas de présence du tout : pour une confidentialité maximale, désactivez cette fonction côté app (elle est optionnelle).
3. **IP.** Le relais (et le TURN) voient l'IP de chaque utilisateur. Hors journal légal, le relais ne garde que des empreintes HMAC d'IP, pseudonymes tant que le serveur n'est pas compromis (voir §4). C'est inévitable, et même requis par la loi française pour le journal légal. Les inconnus, eux, ne voient que l'IP du TURN (`iceTransportPolicy:'relay'`).
4. **Échange de clé `pkx` entre amis.** Il est TOFU, authentifié par la signature de l'id long terme (lié à la clé). Un changement de clé ECDH venant du même id signé est accepté : c'est le cas d'une réinstallation.
5. **Messages hors ligne.** Leur fraîcheur est jugée sur la date de dépôt (31 j). Un relais malveillant pourrait rejouer un ancien DM que le client a oublié (anti-rejeu en mémoire seulement). L'effet est nul pour les DM, car le ratchet Olm refuse une clé de message déjà utilisée et les ids de message sont dédupliqués. La file n'accepte que `dm`, `dm-hello`, `dm-key` et `pkx`.
6. **Bannissement.** Un inconnu change de clé à chaque recherche : c'est donc l'empreinte d'IP qui compte (gardée 24 h en RAM après sa dernière connexion). Bannir une IP peut toucher d'autres personnes derrière le même CGNAT : utilisez des durées courtes.
7. **Une seule instance** (un Durable Object, ou un VPS). C'est simple et suffisant pour quelques milliers d'utilisateurs simultanés. Au-delà, il faudra répartir les files par région.
8. **Audit.** Ce code a été revu et testé automatiquement. Avant d'annoncer une sécurité « niveau Signal », faites faire un audit humain externe (crypto + relais).


## 7. Personnages IA (quand personne n'est en ligne)

But : que l'app ne soit jamais vide, **sans jamais faire passer une IA pour un humain** (règlement européen sur l'IA, art. 50).

**Déroulé.**
1. Le client cherche (`search`). Si personne d'autre n'attend, le relais répond `{t:'alone', bots, personas}` et **garde la connexion dans la file**.
2. Règle « humain d'abord » : le client attend encore **1,5 s** un appariement. Une vraie personne qui arrive pendant ce délai est appariée normalement.
3. Sinon il ouvre un salon **écrit** avec un personnage choisi au hasard (jamais deux fois de suite le même). Le salon affiche un badge « IA » à côté du pseudo et un message de départ : « Personne de dispo — tu parles à <pseudo>, une IA … messages envoyés à l'IA ». En mode vocal, le salon s'ouvre en écrit avec une ligne d'explication.
4. Pendant ce temps, la recherche d'humain **continue en arrière-plan** (la connexion de recherche reste dans la file, relancée toutes les ~20 s). Dès qu'une personne arrive, le client bascule automatiquement vers elle. Deux personnes qui parlent chacune à une IA finissent donc par être mises ensemble.
5. « Suivant » depuis un salon IA relance d'abord une recherche d'humain (étapes 1-3).

Les messages à l'IA partent sur une **connexion éphémère dédiée** (clé jetable), jamais sur l'identité long terme. Ils ne sont **pas chiffrés de bout en bout** : le relais les transmet au fournisseur d'IA.

**Fournisseur.** Toute API compatible OpenAI `chat/completions`. Par défaut **Groq** (offre gratuite) : `AI_BASE_URL=https://api.groq.com/openai/v1`, `AI_MODEL=openai/gpt-oss-120b`, repli `AI_FALLBACK_MODEL=openai/gpt-oss-20b`, puis modèle trouvé automatiquement dans `/models` si les deux sont retirés (quota 429 ou modèle retiré sur le principal), garde `AI_GUARD_MODEL=openai/gpt-oss-safeguard-20b` (`off` pour désactiver). La clé `AI_API_KEY` n'existe que dans `/opt/miside/.env` (root, 600) : `sudo miside-ia` la demande sans l'afficher et redémarre le relais. Anciens noms acceptés : `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL`, `OPENAI_DAILY_MAX`.

**Sécurité, à chaque message.**
- Filtre local (regex) : suicide / automutilation → réponse empathique avec le **3114** ; danger → **112** ; contenu sexuel → refus (et fin de discussion si la personne semble mineure) ; signes de minorité → consigne « strictement amical, jamais personnel ».
- Modèle de garde (format Llama Guard `safe` / `unsafe Sx`) sur le message reçu **et** sur la réponse. S'il est indisponible (quota gratuit, panne), il est mis en pause (retry-after ou 10 min) et le filtre local reste seul : la discussion n'est pas bloquée.
- Consigne système : pas de drague ni de contenu sexuel, jamais de rencontre ni d'échange de réseaux / numéro / photo, ne demande aucune donnée personnelle, dit honnêtement être une IA si on le lui demande sincèrement.
- Réponse : 120 jetons max, liens / numéros / e-mails / @pseudos retirés, 2 messages max de 280 caractères.
- Délai de 15 s ; au-delà, quota (429) ou erreur : réponse de secours courte dans le ton du personnage.

**Plafonds (coût, abus).** `AI_DAILY_MAX` appels par jour (défaut 900, sous le quota gratuit de Groq ; atteint → `alone {bots:false}` : le client attend une vraie personne), par IP `AI_IP_PER_10MIN` (60) et `AI_IP_PER_DAY` (400), par connexion 1 message / 2 s (rafale 6), une requête à la fois par connexion. Aucune journalisation du contenu.
