#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  MiSide — installation du relais (signalisation + TURN + HTTPS) sur un VPS.
#  Ubuntu 22.04 / 24.04, Debian 11 / 12. Relançable sans risque (idempotent).
#
#    curl -fsSL https://raw.githubusercontent.com/senquiem/jisatsu/main/server/install.sh | sudo bash
#
#  Options (variables d'environnement, toutes facultatives) :
#    MISIDE_DOMAIN=relais.monsite.fr   domaine à utiliser (défaut : hostname -f, sinon <ip>.sslip.io)
#    MISIDE_APP_ORIGIN=https://senquiem.github.io   n'accepter que l'app (défaut : tout accepter)
#    MISIDE_REPO=https://github.com/senquiem/jisatsu.git   MISIDE_BRANCH=main   MISIDE_SUBDIR=server
#    MISIDE_SRC=/chemin/local          utiliser un dossier serveur déjà présent (pas de téléchargement)
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail
# Tout le script est dans main() : bash le lit en entier avant de l'exécuter,
# donc aucune commande (docker run, apt…) ne peut « avaler » la suite via curl | bash.
main() {

BASE=/opt/miside
ENV_FILE=$BASE/.env
REPO=${MISIDE_REPO:-https://github.com/senquiem/jisatsu.git}
BRANCH=${MISIDE_BRANCH:-main}
SUBDIR=${MISIDE_SUBDIR:-server}
PROJECT=miside

say()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m⚠ %s\033[0m\n' "$*"; }
die()  { printf '\n\033[31m✖ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Lancez ce script avec sudo (ou en root)."
. /etc/os-release 2>/dev/null || die "Système non reconnu."
case "${ID:-}" in ubuntu|debian) ;; *) die "Système non pris en charge : ${PRETTY_NAME:-inconnu} (Ubuntu ou Debian requis).";; esac
export DEBIAN_FRONTEND=noninteractive

# ── 1. Paquets de base, mises à jour de sécurité automatiques ────────────────
say "Paquets système et mises à jour de sécurité automatiques"
apt-get update -qq
apt-get install -y -qq ca-certificates curl git openssl unattended-upgrades cron >/dev/null
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
ok "unattended-upgrades activé"

# Journaux système : taille bornée
mkdir -p /etc/systemd/journald.conf.d
cat > /etc/systemd/journald.conf.d/miside.conf <<'EOF'
[Journal]
SystemMaxUse=200M
MaxRetentionSec=1month
EOF
systemctl restart systemd-journald 2>/dev/null || true
ok "journald limité (200 Mo, 1 mois)"

# ── 2. Docker + compose ──────────────────────────────────────────────────────
say "Docker"
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
mkdir -p /etc/docker
if [ ! -f /etc/docker/daemon.json ]; then
  echo '{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" } }' > /etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable --now docker >/dev/null 2>&1
ok "$(docker --version)"

# ── 3. Utilisateur dédié + code du serveur ───────────────────────────────────
say "Utilisateur « miside » et code du serveur"
id miside >/dev/null 2>&1 || useradd --system --home-dir "$BASE" --shell /usr/sbin/nologin miside
mkdir -p "$BASE"
if [ -n "${MISIDE_SRC:-}" ]; then
  [ -f "$MISIDE_SRC/deploy/docker-compose.yml" ] || die "MISIDE_SRC ne contient pas deploy/docker-compose.yml"
  rm -rf "$BASE/server.new" && cp -a "$MISIDE_SRC" "$BASE/server.new"
else
  rm -rf "$BASE/repo.tmp"
  git clone --quiet --depth 1 --branch "$BRANCH" "$REPO" "$BASE/repo.tmp" || die "Téléchargement impossible : $REPO"
  [ -f "$BASE/repo.tmp/$SUBDIR/deploy/docker-compose.yml" ] || die "Dossier « $SUBDIR » introuvable dans le dépôt."
  rm -rf "$BASE/server.new" && mv "$BASE/repo.tmp/$SUBDIR" "$BASE/server.new" && rm -rf "$BASE/repo.tmp"
fi
rm -rf "$BASE/server.old"; [ -d "$BASE/server" ] && mv "$BASE/server" "$BASE/server.old"
mv "$BASE/server.new" "$BASE/server"; rm -rf "$BASE/server.old"
# Dossiers de données (uid 1000 = utilisateur « node » du conteneur)
mkdir -p "$BASE/data" "$BASE/legal"
chown -R 1000:1000 "$BASE/data" "$BASE/legal"
chmod 700 "$BASE/data" "$BASE/legal"
chown -R miside:miside "$BASE/server"
ok "code dans $BASE/server, données dans $BASE/data, journal légal dans $BASE/legal"

# ── 4. Domaine ───────────────────────────────────────────────────────────────
say "Adresse du serveur"
PUBLIC_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}' | head -1)
case "$PUBLIC_IP" in 10.*|192.168.*|172.1[6-9].*|172.2?.*|172.3[01].*|"") PUBLIC_IP=$(curl -4fsS --max-time 5 https://api.ipify.org || true);; esac
[ -n "$PUBLIC_IP" ] || die "IP publique introuvable."
SSLIP="$(echo "$PUBLIC_IP" | tr . -).sslip.io"
resolves_here() { [ "$(getent ahostsv4 "$1" 2>/dev/null | awk '{print $1; exit}')" = "$PUBLIC_IP" ]; }

get_env() { [ -f "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- || true; }
DOMAIN=${MISIDE_DOMAIN:-$(get_env DOMAIN)}
if [ -z "$DOMAIN" ]; then
  H=$(hostname -f 2>/dev/null || hostname)
  if [[ "$H" == *.* ]] && resolves_here "$H"; then DOMAIN=$H; else DOMAIN=$SSLIP; fi
fi
ok "IP publique : $PUBLIC_IP — domaine : $DOMAIN"

# ── 5. Secrets (générés ici, jamais dans git) ────────────────────────────────
say "Secrets"
SECRETS_SHOWN=$(get_env SECRETS_SHOWN); [ "$SECRETS_SHOWN" = 1 ] || SECRETS_SHOWN=0
IP_HASH_SECRET=$(get_env IP_HASH_SECRET); [ -n "$IP_HASH_SECRET" ] || IP_HASH_SECRET=$(openssl rand -hex 32)
ADMIN_TOKEN=$(get_env ADMIN_TOKEN);       [ -n "$ADMIN_TOKEN" ]    || ADMIN_TOKEN=$(openssl rand -hex 32)
TURN_SECRET=$(get_env TURN_SECRET);       [ -n "$TURN_SECRET" ]    || TURN_SECRET=$(openssl rand -hex 32)
APP_ORIGIN=${MISIDE_APP_ORIGIN:-$(get_env APP_ORIGIN)}
LEGAL_LOG_PUBLIC_KEY=$(get_env LEGAL_LOG_PUBLIC_KEY)
write_env() {
  umask 077
  cat > "$ENV_FILE" <<EOF
# MiSide — configuration du relais (générée par install.sh). NE PAS PUBLIER.
DOMAIN=$DOMAIN
APP_ORIGIN=$APP_ORIGIN
IP_HASH_SECRET=$IP_HASH_SECRET
ADMIN_TOKEN=$ADMIN_TOKEN
TURN_SECRET=$TURN_SECRET
LEGAL_LOG_PUBLIC_KEY=$LEGAL_LOG_PUBLIC_KEY
RELAY_DATA_DIR=$BASE/data
LEGAL_LOG_DIR=$BASE/legal
SECRETS_SHOWN=$SECRETS_SHOWN
EXTERNAL_IP=$PUBLIC_IP
EOF
  chmod 600 "$ENV_FILE"; chown root:root "$ENV_FILE"
}
write_env
COMPOSE=(docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$BASE/server/deploy/docker-compose.yml")

# ── 6. Construction + clé du journal légal ───────────────────────────────────
say "Construction de l'image du relais (1 à 3 minutes)"
"${COMPOSE[@]}" build --quiet relay
ok "image prête"
LEGAL_PRIVATE_KEY=""
if [ -z "$LEGAL_LOG_PUBLIC_KEY" ] || [ "$SECRETS_SHOWN" != 1 ]; then
  KEYS=$("${COMPOSE[@]}" run --rm --no-deps -T relay node --import tsx scripts/legal-keygen.ts </dev/null)
  LEGAL_LOG_PUBLIC_KEY=$(echo "$KEYS" | awk '/PUBLIQUE/{getline; getline; print; exit}')
  LEGAL_PRIVATE_KEY=$(echo "$KEYS" | awk '/PRIVÉE/{getline; getline; print; exit}')
  [ -n "$LEGAL_LOG_PUBLIC_KEY" ] || die "Génération de la clé du journal légal impossible."
  write_env
  ok "journal légal chiffré (la clé privée sera affichée UNE fois à la fin)"
fi

# ── 7. Pare-feu ──────────────────────────────────────────────────────────────
say "Pare-feu"
if command -v ufw >/dev/null 2>&1; then
  ufw allow 22/tcp >/dev/null
  # Ne jamais se couper l'accès SSH s'il écoute sur un autre port
  for p in $(ss -tlnpH 2>/dev/null | awk '/sshd/ {n=split($4,a,":"); print a[n]}' | sort -u); do ufw allow "$p/tcp" >/dev/null; done
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 3478/udp >/dev/null
  ufw allow 3478/tcp >/dev/null
  ufw allow 5349/tcp >/dev/null
  ufw allow 49152:65535/udp >/dev/null
  ufw --force enable >/dev/null
  ok "ufw : 22, 80, 443, 3478 (udp/tcp), 5349, 49152-65535/udp"
else
  warn "ufw absent : ports à ouvrir si un pare-feu filtre : 22, 80, 443, 3478 udp+tcp, 5349, 49152-65535 udp"
fi

# ── 8. Démarrage + certificat HTTPS ──────────────────────────────────────────
say "Démarrage (relais, HTTPS automatique, TURN)"
"${COMPOSE[@]}" up -d --remove-orphans
wait_https() {
  for _ in $(seq 1 45); do
    curl -fsS --max-time 5 "https://$1/health" >/dev/null 2>&1 && return 0
    sleep 4
  done
  return 1
}
if ! wait_https "$DOMAIN"; then
  if [ "$DOMAIN" != "$SSLIP" ] && [ -z "${MISIDE_DOMAIN:-}" ]; then
    warn "certificat impossible pour $DOMAIN : bascule sur $SSLIP"
    DOMAIN=$SSLIP; write_env
    "${COMPOSE[@]}" up -d --force-recreate
    wait_https "$DOMAIN" || die "HTTPS ne répond pas sur $DOMAIN. Vérifiez que les ports 80/443 sont ouverts (pare-feu OVH « Network Firewall » compris), puis relancez ce script."
  else
    die "HTTPS ne répond pas sur $DOMAIN. Vérifiez le DNS et les ports 80/443, puis relancez ce script."
  fi
fi
# Le TURN lit le certificat au démarrage : on le redémarre maintenant qu'il existe.
"${COMPOSE[@]}" restart coturn >/dev/null
ok "https://$DOMAIN/health répond"

# ── 9. Tâches automatiques + outil de modération ─────────────────────────────
cat > /etc/cron.weekly/miside-coturn <<EOF
#!/bin/sh
# Recharge le certificat TLS renouvelé par Caddy dans le TURN.
docker compose -p $PROJECT --env-file $ENV_FILE -f $BASE/server/deploy/docker-compose.yml restart coturn >/dev/null 2>&1
EOF
chmod 755 /etc/cron.weekly/miside-coturn
cat > /usr/local/bin/miside-mod <<EOF
#!/bin/sh
# Modération : miside-mod list | show <réf> | ban <réf> [jours] | bans | unban ip <valeur> | stats
exec docker compose -p $PROJECT --env-file $ENV_FILE -f $BASE/server/deploy/docker-compose.yml exec -T relay node --import tsx scripts/mod.ts "\$@"
EOF
chmod 750 /usr/local/bin/miside-mod
ok "commande « sudo miside-mod list » disponible"

# Test de bout en bout
if "${COMPOSE[@]}" exec -T relay node --import tsx scripts/smoke.ts "wss://$DOMAIN/ws" >/tmp/miside-smoke.log 2>&1; then
  ok "test de bout en bout réussi"
  REF=$(grep -o 'réf. [0-9a-f]*' /tmp/miside-smoke.log | awk '{print $2}')
  [ -n "$REF" ] && /usr/local/bin/miside-mod resolve "$REF" "test d'installation" >/dev/null 2>&1 || true
else
  warn "test de bout en bout en échec (voir /tmp/miside-smoke.log)"
fi

# ── 10. Résumé ───────────────────────────────────────────────────────────────
printf '\n\033[1;32m════════════ MiSide : relais installé ════════════\033[0m\n\n'
echo "À donner à l'app (fichier .env du client, puis reconstruire) :"
echo
echo "  VITE_RELAY_URL=wss://$DOMAIN/ws"
echo
echo "Identifiants TURN : délivrés automatiquement par le relais, sur cette même connexion"
echo "  (message {\"t\":\"turn\"} sur wss://$DOMAIN/ws — identifiants valables 10 min, aucune clé dans l'app)."
echo "  Serveurs TURN : turn:$DOMAIN:3478 (udp/tcp) et turns:$DOMAIN:5349"
echo
if [ "$SECRETS_SHOWN" != 1 ]; then
  echo "Jeton d'administration (déjà enregistré dans $ENV_FILE, affiché une seule fois) :"
  echo "  $ADMIN_TOKEN"
  echo
fi
if [ -n "$LEGAL_PRIVATE_KEY" ]; then
  printf '\033[1;33m⚠ CLÉ PRIVÉE DU JOURNAL LÉGAL — affichée UNE SEULE FOIS, elle n'"'"'est PAS gardée sur le serveur.\033[0m\n'
  echo "  Copiez-la maintenant dans un gestionnaire de mots de passe / sur papier."
  echo "  Elle sert uniquement à lire le journal sur réquisition judiciaire."
  echo
  echo "  $LEGAL_PRIVATE_KEY"
  echo
fi
echo "Modération :  sudo miside-mod list     (aide : sudo miside-mod)"
echo "Mise à jour : relancez la même commande d'installation."
SECRETS_SHOWN=1; write_env
}
main "$@" </dev/null
