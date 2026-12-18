# « Sealed sender » — note de conception (non implémenté)

Statut : **proposition**. Rien de ceci n'est dans le code. But : que le relais ne sache plus *qui* écrit à
un ami (aujourd'hui il voit « l'id A écrit à l'id B » pendant le routage, et garde `sender` dans la file
hors ligne jusqu'à la livraison — voir PROTOCOLE.md §6.1).

## Ce qui est déjà en place (prérequis)

- Accusé d'envoi toujours `accepted` (pas d'oracle de présence, pas d'oracle « file pleine »).
- Quotas de la file par IP et global, indépendants de l'id expéditeur.
- Connexion `presence` à clé jetable : le modèle « connexion anonyme » existe déjà.

## Principe

1. **Clé d'accès de livraison.** Chaque utilisateur tire une clé aléatoire `UAK` (16 octets) et la donne à
   ses amis **dans le canal chiffré de bout en bout** (paquet `dm-key` / message Olm). Il enregistre auprès
   du relais, sur sa connexion `main`, un vérificateur `V = SHA-256("miside-uak-v1" ‖ UAK)` :
   `{t:'access', v:[V…]}` (plusieurs valeurs pendant une rotation). Le relais ne voit jamais `UAK`.
2. **Envoi scellé.** L'expéditeur ouvre une connexion `kind:'sealed'` à clé jetable (comme `presence`) et
   envoie `{t:'ssend', to, uak, env}`. Le relais vérifie `SHA-256(… ‖ uak) ∈ V(to)` puis livre ou met en
   file **sans expéditeur** (`{t:'msg', sealed:true, env}` ; colonne `sender` NULL).
3. **Authentification dans le chiffré.** L'identité de l'expéditeur (id + signature ECDSA de l'enveloppe
   interne) est DANS le message Olm. Le destinataire déchiffre, vérifie la signature et que l'id
   correspond à la session Olm de cet ami ; sinon il jette. Le relais ne peut toujours ni forger ni modifier.
4. **Révocation.** Retirer un ami / bloquer = nouvelle `UAK`, redistribuée aux amis restants, ancien `V`
   retiré après un délai de grâce. Une `UAK` divulguée ne permet que d'envoyer des messages (déposés
   dans la file, plafonnés), jamais de lire.

## Anti-abus sans identité d'expéditeur

- Le plafond « par couple (expéditeur, destinataire) » devient « par (IP, destinataire) » et « par `V` ».
- Débits par IP (déjà en place) sur la connexion `sealed` ; quota par `V` et par jour.
- Signalement : le destinataire joint l'id déchiffré de l'expéditeur dans les preuves (`evidence`) ; le
  relais ne peut pas le vérifier seul, comme aujourd'hui pour le contenu.
- Premier contact (`dm-hello`, `pkx`) : il faut connaître la clé, donc il reste **non scellé** (id visible),
  ce qui est cohérent : c'est le moment où l'on échange la `UAK`.

## Ce qui fuit encore

- **IP et horaires** : la connexion `sealed` vient souvent de la même IP que la connexion `main`
  (recoupement possible par un relais compromis). Atténuation : réutiliser une connexion `sealed`
  longue durée ouverte à un moment aléatoire, et l'option d'un proxy / Tor côté client.
- **Journal légal** : la connexion `sealed` y figure (IP, port, horodatage, id jetable) comme toute
  connexion — sans destinataire.
- **Taille / rythme** des messages : rembourrage à des tailles fixes (ex. 1, 4, 16 Kio) recommandé.

## Changements à prévoir

- Serveur : `CONN_KINDS += 'sealed'`, trames `access` / `ssend`, table `access_verifiers(recipient, v,
  until)`, `offline_queue.sender` nullable, quotas par `V` ; tests d'oracle (même accusé pour `uak`
  valide / invalide / destinataire absent — un `uak` invalide est jeté en silence).
- Client (`relayTransport.ts`, `dms.ts`, `e2ee`) : génération / rotation / distribution de la `UAK`,
  troisième lien `sealed`, signature interne dans le chiffré, contrôle `payload.from` déplacé après
  déchiffrement, bascule progressive (scellé si l'ami a publié une `UAK`, sinon chemin actuel).
