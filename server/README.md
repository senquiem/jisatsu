# Serveur MiSide (relais privé)

Ce serveur remplace les relais publics gratuits utilisés aujourd'hui par l'app.

- **Il fait passer les messages d'un téléphone à l'autre sans pouvoir les lire.** Tout est chiffré de bout en bout dans l'app.
- **Il met les inconnus en relation sans montrer à personne qui est en ligne.**
- **Il masque l'adresse IP de chacun face aux inconnus.** Il fournit pour cela un serveur « TURN » à vous.
- **Il garde les messages privés d'un ami absent** pendant 30 jours au maximum, chiffrés.
- **Il reçoit les signalements** et vous permet de bannir quelqu'un.
- **Il tient le journal de connexions obligatoire en France** (1 an) : IP, port, date, numéro de connexion. Jamais de messages. Ce journal est chiffré, et vous seul détenez la clé.

Il n'y a aucun outil de statistiques, aucun pisteur, et la connexion est toujours chiffrée (HTTPS/WSS).

Il y a deux façons de l'installer. **Vous avez déjà un VPS OVH : prenez l'option B (recommandée).**

---

## Option B : votre VPS OVH (recommandé), en 3 étapes

> Coût : rien de plus que votre abonnement OVH actuel. À titre indicatif, un VPS d'entrée de gamme coûte environ 5 à 8 € par mois (estimation). Le trafic est inclus.

### Étape 1 : ouvrir la console du VPS

1. Allez sur <https://www.ovh.com/manager/> et ouvrez **Bare Metal Cloud → VPS → vps-1d7c061a.vps.ovh.net**.
2. Ouvrez la console :
   - soit en cliquant sur **« KVM »** (une console s'ouvre dans le navigateur) ;
   - soit depuis votre ordinateur, avec `ssh ubuntu@vps-1d7c061a.vps.ovh.net` (ou `debian@…`).
3. Connectez-vous avec l'identifiant et le mot de passe reçus par e-mail d'OVH.

Si le système n'est pas Ubuntu 22.04/24.04 ou Debian 11/12/13, réinstallez-le depuis le manager OVH (**« Réinstaller mon VPS »** → Ubuntu 24.04).

### Étape 2 : coller UNE commande

```bash
curl -fsSL https://raw.githubusercontent.com/senquiem/jisatsu/main/server/install.sh | sudo bash
```

Patientez 3 à 5 minutes. Le script fait tout tout seul :

- il installe Docker et les mises à jour de sécurité automatiques (redémarrage automatique à 04:30 si une mise à jour l'exige) ;
- il génère les mots de passe secrets **sur le serveur** (ils ne sont jamais envoyés ailleurs) ;
- il range le journal légal sur un petit disque dédié de 2 Go (il ne peut pas remplir le serveur) ;
- il obtient le certificat HTTPS ;
- il active le pare-feu `ufw` (SSH d'abord, puis 80, 443, 3478, 5349, 49152-65535/udp) et `fail2ban` pour SSH ;
- si votre compte a une clé SSH, il désactive la connexion SSH par mot de passe (sinon il vous prévient et n'y touche pas) ;
- il démarre le relais et le TURN, et programme leur mise à jour chaque lundi matin ;
- il teste le tout.

> Vous pouvez relancer la même commande sans risque : c'est ainsi qu'on fait les **mises à jour**. Les secrets et la clé du journal légal ne sont jamais régénérés ni réaffichés.
> Par défaut, le relais n'accepte que l'app `https://senquiem.github.io` (et l'app Android, qui charge ce même site). Autre adresse : `MISIDE_APP_ORIGIN=https://autre.site` devant `bash` ; `MISIDE_APP_ORIGIN='*'` pour tout accepter.
> Après le passage en « clés SSH uniquement », vérifiez dans un **autre** terminal que vous pouvez toujours vous connecter avant de fermer la session en cours.
> Si le pare-feu réseau d'OVH (« Network Firewall ») est activé dans le manager, ouvrez-y aussi les ports 80, 443, 3478, 5349 et 49152-65535 (UDP).

### Étape 3 : noter ce que le script affiche à la fin

Le script affiche trois choses. Faites-les dans l'ordre :

1. **`VITE_RELAY_URL=wss://…/ws`** : donnez cette ligne au développeur de l'app. Elle va dans le fichier `.env` de l'app, puis on reconstruit l'app. Il n'y a pas de clé TURN à fournir : l'app demande elle-même des accès temporaires au relais.
2. **Le jeton d'administration** : gardez-le dans un gestionnaire de mots de passe. Il est déjà enregistré sur le serveur.
3. **⚠ La clé privée du journal légal** : elle n'est affichée **qu'une seule fois** et n'est **pas** gardée sur le serveur. Copiez-la sur papier ou dans un gestionnaire de mots de passe. Elle ne sert que si la justice vous demande le journal. Sans elle, personne ne peut le lire, pas même vous.

C'est fini.

### Au quotidien (dans la console du VPS)

| Pour… | Tapez |
|---|---|
| voir les signalements | `sudo miside-mod list` |
| lire un signalement | `sudo miside-mod show <réf>` |
| bannir la personne signalée (id + IP, 30 jours) | `sudo miside-mod ban <réf> 30` |
| voir les bannis | `sudo miside-mod bans` |
| débannir une IP | `sudo miside-mod unban ip <valeur>` |
| état du serveur | `sudo miside-mod stats` |
| activer les personnages IA quand personne n'est en ligne (clé Groq gratuite, demandée sans l'afficher) | `sudo miside-ia` (`status`, `off`) — voir docs/PROTOCOLE.md §7 |
| exporter le journal légal (réquisition) | `sudo miside-mod legal-export 2027-01-01 2027-01-31 > export.json` |
| désinstaller (le journal légal est conservé) | `sudo bash /opt/miside/server/uninstall.sh` |

Pour déchiffrer un export de journal légal, faites-le sur **votre** ordinateur, pas sur le serveur. Il faut Node.js 22 et ce dossier, puis :

```bash
LEGAL_PRIVATE_KEY=<votre clé privée> npm run legal:decrypt -- export.json
```

Où sont les choses sur le serveur :

| Emplacement | Contenu |
|---|---|
| `/opt/miside/.env` | réglages et secrets (lisible par root seulement) |
| `/opt/miside/data` | messages en attente (chiffrés), signalements, bannissements |
| `/opt/miside/legal` | journal légal (1 an, ajout seul, chiffré) |

**Votre propre nom de domaine (facultatif).** Créez un sous-domaine (par exemple `relais.monsite.fr`) qui pointe vers l'IP du VPS, puis relancez :

```bash
curl -fsSL https://raw.githubusercontent.com/senquiem/jisatsu/main/server/install.sh | sudo MISIDE_DOMAIN=relais.monsite.fr bash
```

---

## Option A : Cloudflare (sans serveur à gérer)

> Coût estimé : le plan gratuit suffit pour essayer. Pour une app publique, comptez environ 5 $ par mois (plan « Workers Paid »). Le TURN Cloudflare est gratuit jusqu'à environ 1 000 Go par mois, puis environ 0,05 $/Go (estimations, à vérifier sur le site de Cloudflare). Les données sont rangées dans l'UE (juridiction « eu »), mais Cloudflare est une société américaine.

**Le compte doit être créé par vous-même.**

1. **Créer le compte.** Allez sur <https://dash.cloudflare.com/sign-up>, puis validez l'e-mail. Ensuite, facultatif : **Workers & Pages → Plans → Workers Paid**.
2. **Créer la clé TURN.** Dans le tableau de bord : **Realtime → TURN Server → Create**. Notez le **Key ID** et l'**API Token**.
3. **Préparer votre ordinateur.** Installez Node.js 22 (<https://nodejs.org>), puis téléchargez ce dossier `server` depuis GitHub. Ouvrez un terminal dans ce dossier et tapez :

   ```bash
   npm install
   npx wrangler@4 login                      # ouvre le navigateur : autorisez
   npm run legal:keygen                      # affiche une clé PUBLIQUE et une clé PRIVÉE (gardez la privée hors ligne !)
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # à lancer 2 fois : 2 secrets différents
   ```

4. **Enregistrer les secrets.** Chaque commande demande la valeur à coller :

   ```bash
   npx wrangler@4 secret put IP_HASH_SECRET        # 1er secret aléatoire
   npx wrangler@4 secret put ADMIN_TOKEN           # 2e secret aléatoire (gardez-le)
   npx wrangler@4 secret put LEGAL_LOG_PUBLIC_KEY  # la clé PUBLIQUE du journal
   npx wrangler@4 secret put CF_TURN_KEY_ID        # Key ID de l'étape 2
   npx wrangler@4 secret put CF_TURN_API_TOKEN     # API Token de l'étape 2
   ```

5. **Déployer**, puis tester :

   ```bash
   npx wrangler@4 deploy
   npm run smoke -- wss://miside-relay.<votre-compte>.workers.dev/ws
   ```

   L'app recevra alors `VITE_RELAY_URL=wss://miside-relay.<votre-compte>.workers.dev/ws`.

**Modération sur Cloudflare** (depuis votre ordinateur) :

```bash
RELAY_ADMIN_URL=https://miside-relay.<votre-compte>.workers.dev ADMIN_TOKEN=<jeton> npm run mod -- list
```

Les autres commandes sont les mêmes que dans le tableau de l'option B. Sur Cloudflare, le port source n'est pas transmis : le journal légal contient l'IP, la date et l'identifiant. Voir `docs/PROTOCOLE.md`.

---

## Pour les développeurs

| Commande | Rôle |
|---|---|
| `npm install && npm test` | lance les tests : authentification, routage, mise en relation, présence, limites, file hors ligne, TURN, signalements et bannissements, journal légal, module client |
| `npm run typecheck` | vérifie les types (Node et Cloudflare) |
| `npm start` | lance le relais Node en local (variables : voir `deploy/.env.example`) |

Où trouver le reste :

| Fichier | Contenu |
|---|---|
| `client/relayTransport.ts` + `client/INTEGRATION.md` | brancher l'app sur le relais (même interface que `transport.ts`) |
| `docs/PROTOCOLE.md` | protocole, données conservées, journal légal, **compromis de sécurité** |
| `deploy/` | Docker Compose (relais + Caddy pour le HTTPS + coturn), `wrangler.toml` à la racine |

> Ce n'est pas un avis juridique. Faites relire votre politique de confidentialité, votre registre RGPD et votre point de contact DSA par un juriste. Avant de promettre une sécurité « niveau Signal », faites faire un audit externe.
