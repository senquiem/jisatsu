#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  MiSide — installation du relais (signalisation + TURN + HTTPS) sur un VPS.
#  Ubuntu 22.04 / 24.04, Debian 11 / 12 / 13. Relançable sans risque (idempotent).
#
#    curl -fsSL https://raw.githubusercontent.com/senquiem/jisatsu/main/server/install.sh | sudo bash
#
#  Options (variables d'environnement, toutes facultatives) :
#    MISIDE_DOMAIN=relais.monsite.fr   domaine à utiliser (défaut : hostname -f, sinon <ip>.sslip.io)
#    MISIDE_APP_ORIGIN=https://senquiem.github.io   origine(s) de l'app acceptée(s), séparées par des
#                                      virgules (défaut : https://senquiem.github.io ; « * » = toutes)
#    MISIDE_REPO=https://github.com/senquiem/jisatsu.git   MISIDE_BRANCH=main   MISIDE_SUBDIR=server
#    MISIDE_SRC=/chemin/local          utiliser un dossier serveur déjà présent (pas de téléchargement)
#    MISIDE_LEGAL_SIZE_MB=2048         taille du système de fichiers dédié au journal légal
#    MISIDE_LEGAL_LOOP=0               ne pas créer ce système de fichiers dédié
#    MISIDE_LEGAL_REKEY=1              forcer une NOUVELLE clé du journal légal (rotation volontaire)
#    MISIDE_SSH_HARDEN=0               ne pas toucher à la configuration SSH
#    MISIDE_SSH_MAXAUTHTRIES=3         essais d'authentification SSH par connexion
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
DEFAULT_APP_ORIGIN=https://senquiem.github.io
LEGAL_DIR=$BASE/legal
LEGAL_IMG=/var/lib/miside/legal.img
LEGAL_SIZE_MB=${MISIDE_LEGAL_SIZE_MB:-2048}
COTURN_CONF=$BASE/coturn/turnserver.conf

say()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m⚠ %s\033[0m\n' "$*"; }
die()  { printf '\n\033[31m✖ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Lancez ce script avec sudo (ou en root)."
. /etc/os-release 2>/dev/null || die "Système non reconnu."
case "${ID:-}" in ubuntu|debian) ;; *) die "Système non pris en charge : ${PRETTY_NAME:-inconnu} (Ubuntu ou Debian requis).";; esac
export DEBIAN_FRONTEND=noninteractive
case "$LEGAL_SIZE_MB" in ''|*[!0-9]*) die "MISIDE_LEGAL_SIZE_MB doit être un nombre (Mo).";; esac

# ── 1. Paquets de base, mises à jour de sécurité automatiques ────────────────
say "Paquets système et mises à jour de sécurité automatiques"
apt-get update -qq
apt-get install -y -qq ca-certificates curl git openssl unattended-upgrades cron \
  ufw fail2ban python3-systemd e2fsprogs util-linux >/dev/null
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
# Redémarrage automatique (seulement si une mise à jour l'exige : noyau, libc…), la nuit.
# Les conteneurs repartent seuls (restart: unless-stopped).
cat > /etc/apt/apt.conf.d/52miside-unattended <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
EOF
ok "unattended-upgrades activé (redémarrage automatique si nécessaire à 04:30)"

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
mkdir -p "$BASE/data" "$LEGAL_DIR"

# Journal légal sur un système de fichiers DÉDIÉ et borné (image ext4 montée en boucle) :
# un flood de connexions ne peut pas remplir le disque du serveur avec des lignes non effaçables.
relay_ids() {
  docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=relay" 2>/dev/null || true
}
dir_has_data() { [ -n "$(find "$1" -mindepth 1 -maxdepth 1 ! -name lost+found -print -quit 2>/dev/null || true)" ]; }
tree_sums() { (cd "$1" && find . -path ./lost+found -prune -o -type f -print0 | sort -z | xargs -0 -r sha256sum); }
ensure_legal_fstab() {
  if ! awk -v d="$LEGAL_DIR" '$1 !~ /^#/ && $2 == d { f = 1 } END { exit !f }' /etc/fstab; then
    printf '%s %s ext4 loop,nodev,nosuid,noexec,nofail,x-systemd.before=docker.service 0 0\n' "$LEGAL_IMG" "$LEGAL_DIR" >> /etc/fstab
    systemctl daemon-reload 2>/dev/null || true
  fi
}
setup_legal_fs() {
  if [ "${MISIDE_LEGAL_LOOP:-1}" = 0 ]; then
    warn "journal légal : système de fichiers dédié désactivé (MISIDE_LEGAL_LOOP=0)"
    return 0
  fi
  if mountpoint -q "$LEGAL_DIR"; then
    # Monté depuis notre image : on s'assure que la ligne fstab existe. Monté autrement : on n'y touche pas.
    if [ -n "$(losetup -j "$LEGAL_IMG" 2>/dev/null || true)" ]; then ensure_legal_fstab; fi
    ok "journal légal : système de fichiers dédié monté ($(df -h --output=size "$LEGAL_DIR" | tail -1 | tr -d ' '))"
    return 0
  fi
  install -d -m 700 "$(dirname "$LEGAL_IMG")"
  if [ ! -f "$LEGAL_IMG" ]; then
    local avail
    avail=$(df -Pm "$(dirname "$LEGAL_IMG")" | awk 'NR==2 {print $4}')
    if [ "${avail:-0}" -lt $((LEGAL_SIZE_MB + 1024)) ]; then
      warn "journal légal : espace disque insuffisant pour une image de ${LEGAL_SIZE_MB} Mo (+1 Go de marge) — journal laissé sur le disque principal"
      return 0
    fi
    rm -f "$LEGAL_IMG.tmp"
    # fallocate réserve réellement l'espace (un fichier creux pourrait encore remplir le disque).
    fallocate -l "${LEGAL_SIZE_MB}M" "$LEGAL_IMG.tmp" 2>/dev/null || dd if=/dev/zero of="$LEGAL_IMG.tmp" bs=1M count="$LEGAL_SIZE_MB" status=none
    chmod 600 "$LEGAL_IMG.tmp"
    mkfs.ext4 -q -F -m 0 -L miside-legal "$LEGAL_IMG.tmp" >/dev/null
    mv "$LEGAL_IMG.tmp" "$LEGAL_IMG"
    ok "image ${LEGAL_SIZE_MB} Mo créée : $LEGAL_IMG"
  fi
  local stage ids="" backup
  stage=$(mktemp -d /var/lib/miside/mnt.XXXXXX)
  if ! mount -o loop,nodev,nosuid,noexec "$LEGAL_IMG" "$stage"; then
    rmdir "$stage"
    warn "journal légal : montage de $LEGAL_IMG impossible — journal laissé sur le disque principal"
    return 0
  fi
  if dir_has_data "$LEGAL_DIR" && dir_has_data "$stage"; then
    umount "$stage"; rmdir "$stage"
    warn "journal légal : $LEGAL_DIR ET $LEGAL_IMG contiennent chacun des données — rien n'est déplacé."
    warn "  Fusionnez à la main (le relais doit être arrêté), puis relancez ce script."
    return 0
  fi
  if dir_has_data "$LEGAL_DIR"; then
    # Migration : relais arrêté (base SQLite fermée proprement), copie, vérification par empreintes.
    ids=$(relay_ids)
    if [ -n "$ids" ]; then
      # shellcheck disable=SC2086
      docker stop -t 30 $ids >/dev/null
    fi
    cp -a "$LEGAL_DIR/." "$stage/"
    sync
    if [ "$(tree_sums "$LEGAL_DIR")" != "$(tree_sums "$stage")" ]; then
      find "$stage" -mindepth 1 -maxdepth 1 ! -name lost+found -exec rm -rf {} +
      umount "$stage"; rmdir "$stage"
      # shellcheck disable=SC2086
      [ -z "$ids" ] || docker start $ids >/dev/null
      warn "journal légal : copie vers l'image NON conforme — migration annulée, rien n'a changé."
      return 0
    fi
    backup="$BASE/legal.pre-loop-$(date +%Y%m%d%H%M%S)"
    mv "$LEGAL_DIR" "$backup"
    chmod 700 "$backup"
    mkdir -p "$LEGAL_DIR"
    ok "journal légal copié dans l'image (copie de sécurité : $backup, supprimée automatiquement après 30 jours)"
  fi
  umount "$stage"; rmdir "$stage"
  ensure_legal_fstab
  mount "$LEGAL_DIR" 2>/dev/null || mount -o loop,nodev,nosuid,noexec "$LEGAL_IMG" "$LEGAL_DIR"
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker start $ids >/dev/null
  ok "journal légal : système de fichiers dédié de ${LEGAL_SIZE_MB} Mo monté sur $LEGAL_DIR"
}
setup_legal_fs

# Dossiers de données (uid 1000 = utilisateur « node » du conteneur)
chown -R 1000:1000 "$BASE/data"
chown 1000:1000 "$LEGAL_DIR"
find "$LEGAL_DIR" -mindepth 1 -maxdepth 1 ! -name lost+found -exec chown -R 1000:1000 {} +
chmod 700 "$BASE/data" "$LEGAL_DIR"
chown -R miside:miside "$BASE/server"
ok "code dans $BASE/server, données dans $BASE/data, journal légal dans $LEGAL_DIR"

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
# Origine de l'app : option > valeur déjà enregistrée > défaut. Vide = défaut (« * » pour tout accepter).
APP_ORIGIN=${MISIDE_APP_ORIGIN:-$(get_env APP_ORIGIN)}
[ -n "$APP_ORIGIN" ] || APP_ORIGIN=$DEFAULT_APP_ORIGIN
LEGAL_LOG_PUBLIC_KEY=$(get_env LEGAL_LOG_PUBLIC_KEY)
# Personnages IA : clé ajoutée plus tard par « sudo miside-ia » (jamais générée ni affichée ici).
# Sans clé, ils sont simplement désactivés. Anciens noms (OPENAI_*) repris s'ils existent.
AI_API_KEY=$(get_env AI_API_KEY); [ -n "$AI_API_KEY" ] || AI_API_KEY=$(get_env OPENAI_API_KEY)
AI_OPTS=""
for v in AI_BASE_URL AI_MODEL AI_FALLBACK_MODEL AI_GUARD_MODEL AI_DAILY_MAX AI_IP_PER_10MIN AI_IP_PER_DAY; do
  val=$(get_env "$v")
  if [ -n "$val" ]; then AI_OPTS="$AI_OPTS$v=$val"$'\n'; fi
done
write_env() {
  (
    umask 077
    cat > "$ENV_FILE.tmp" <<EOF
# MiSide — configuration du relais (générée par install.sh). NE PAS PUBLIER.
DOMAIN=$DOMAIN
APP_ORIGIN=$APP_ORIGIN
IP_HASH_SECRET=$IP_HASH_SECRET
ADMIN_TOKEN=$ADMIN_TOKEN
TURN_SECRET=$TURN_SECRET
LEGAL_LOG_PUBLIC_KEY=$LEGAL_LOG_PUBLIC_KEY
RELAY_DATA_DIR=$BASE/data
LEGAL_LOG_DIR=$LEGAL_DIR
COTURN_CONF=$COTURN_CONF
SECRETS_SHOWN=$SECRETS_SHOWN
EXTERNAL_IP=$PUBLIC_IP
AI_API_KEY=$AI_API_KEY
EOF
    printf '%s' "$AI_OPTS" >> "$ENV_FILE.tmp"
  )
  chmod 600 "$ENV_FILE.tmp"; chown root:root "$ENV_FILE.tmp"; mv -f "$ENV_FILE.tmp" "$ENV_FILE"
}
# Secret du TURN dans un fichier root 600 monté en lecture seule (plus sur la ligne de commande de coturn).
write_coturn_conf() {
  install -d -m 700 -o root -g root "$(dirname "$COTURN_CONF")"
  (
    umask 077
    printf '# MiSide — généré par install.sh. NE PAS PUBLIER.\nuse-auth-secret\nstatic-auth-secret=%s\n' "$TURN_SECRET" > "$COTURN_CONF.tmp"
  )
  chmod 600 "$COTURN_CONF.tmp"; chown root:root "$COTURN_CONF.tmp"; mv -f "$COTURN_CONF.tmp" "$COTURN_CONF"
}
write_env
write_coturn_conf
ok "secrets dans $ENV_FILE et $COTURN_CONF (lisibles par root seulement) — origine de l'app : $APP_ORIGIN"
COMPOSE=(docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$BASE/server/deploy/docker-compose.yml")

# ── 6. Construction + clé du journal légal ───────────────────────────────────
say "Construction de l'image du relais (1 à 3 minutes)"
"${COMPOSE[@]}" build --quiet relay
ok "image prête"

# Nombre de lignes du journal légal ; « ? » si on ne sait pas (traité comme « non vide »).
legal_rows() {
  if [ ! -e "$LEGAL_DIR/connection-log.db" ] && [ ! -e "$LEGAL_DIR/connection-log.db-wal" ]; then echo 0; return 0; fi
  local n
  n=$("${COMPOSE[@]}" run --rm --no-deps -T relay node --disable-warning=ExperimentalWarning -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/legal/connection-log.db", { readOnly: true });
    let n = 0;
    try { n = db.prepare("SELECT COUNT(*) AS n FROM connection_log").get().n; }
    catch (e) { if (!/no such table/.test(String(e))) throw e; }
    console.log(String(n));' </dev/null 2>/dev/null | tail -n 1) || n="?"
  case "$n" in ''|*[!0-9]*) n="?";; esac
  echo "$n"
}
LEGAL_PRIVATE_KEY=""
NEED_LEGAL_KEY=0
if [ "${MISIDE_LEGAL_REKEY:-0}" = 1 ]; then
  NEED_LEGAL_KEY=1
  warn "nouvelle clé du journal légal demandée (MISIDE_LEGAL_REKEY=1) : GARDEZ aussi l'ancienne clé privée, elle seule lit les lignes déjà écrites."
elif [ -z "$LEGAL_LOG_PUBLIC_KEY" ]; then
  # Pas de clé : les éventuelles lignes existantes sont en clair, une clé neuve ne les rend pas illisibles.
  NEED_LEGAL_KEY=1
elif [ "$SECRETS_SHOWN" != 1 ]; then
  # Une installation précédente s'est interrompue avant d'afficher la clé privée.
  # On ne la remplace QUE si le journal est vide (sinon les lignes écrites deviendraient orphelines en silence).
  ROWS=$(legal_rows)
  if [ "$ROWS" = 0 ]; then
    NEED_LEGAL_KEY=1
  else
    warn "le journal légal contient déjà des lignes (${ROWS}) chiffrées pour la clé actuelle : elle n'est PAS régénérée."
    warn "  Si vous n'avez jamais noté sa clé privée : relancez avec MISIDE_LEGAL_REKEY=1 (les lignes déjà écrites resteront illisibles)."
  fi
fi
if [ "$NEED_LEGAL_KEY" = 1 ]; then
  KEYS=$("${COMPOSE[@]}" run --rm --no-deps -T relay node --import tsx scripts/legal-keygen.ts </dev/null)
  LEGAL_LOG_PUBLIC_KEY=$(echo "$KEYS" | awk '/PUBLIQUE/{getline; getline; print; exit}')
  LEGAL_PRIVATE_KEY=$(echo "$KEYS" | awk '/PRIVÉE/{getline; getline; print; exit}')
  [ -n "$LEGAL_LOG_PUBLIC_KEY" ] && [ -n "$LEGAL_PRIVATE_KEY" ] || die "Génération de la clé du journal légal impossible."
  write_env
  ok "journal légal chiffré (la clé privée sera affichée UNE fois à la fin)"
else
  ok "clé du journal légal inchangée"
fi

# ── 7. Pare-feu, SSH, fail2ban ───────────────────────────────────────────────
say "Pare-feu, SSH et fail2ban"
# Tous les ports où sshd écoute (service classique, activation par socket, port personnalisé), + 22.
ssh_ports() {
  {
    ss -tlnpH 2>/dev/null | awk '/sshd/ {n = split($4, a, ":"); print a[n]}'
    sshd -T 2>/dev/null | awk '$1 == "port" {print $2}'
    systemctl show -p Listen ssh.socket 2>/dev/null | grep -oE ':[0-9]+ \(Stream\)' | grep -oE '[0-9]+'
    echo 22
  } | grep -E '^[0-9]+$' | sort -un
}
SSH_PORTS=$(ssh_ports | tr '\n' ' ')
# SSH D'ABORD, avant toute activation : on ne se coupe jamais l'accès.
for p in $SSH_PORTS; do ufw allow "$p/tcp" >/dev/null; done
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 3478/udp >/dev/null
ufw allow 3478/tcp >/dev/null
ufw allow 5349/tcp >/dev/null
ufw allow 49152:65535/udp >/dev/null
if ufw status 2>/dev/null | grep '^Status: active' >/dev/null; then
  ufw reload >/dev/null
else
  ufw --force enable >/dev/null
fi
ok "ufw actif : SSH (${SSH_PORTS% }), 80, 443, 3478 udp/tcp, 5349, 49152-65535/udp"

# fail2ban : bannit 1 h une IP après 5 échecs SSH en 10 min (lecture du journal systemd).
mkdir -p /etc/fail2ban/jail.d
cat > /etc/fail2ban/jail.d/miside-sshd.local <<EOF
# MiSide (install.sh)
[sshd]
enabled  = true
backend  = systemd
journalmatch = _SYSTEMD_UNIT=ssh.service + _SYSTEMD_UNIT=sshd.service + _COMM=sshd + _COMM=sshd-session
port     = $(echo "$SSH_PORTS" | xargs | tr ' ' ',')
maxretry = 5
findtime = 10m
bantime  = 1h
EOF
chmod 644 /etc/fail2ban/jail.d/miside-sshd.local
if fail2ban-client -t >/dev/null 2>&1; then
  systemctl enable fail2ban >/dev/null 2>&1 || true
  systemctl restart fail2ban >/dev/null 2>&1 && ok "fail2ban actif (jail sshd)" || warn "fail2ban ne démarre pas (voir : journalctl -u fail2ban)"
else
  rm -f /etc/fail2ban/jail.d/miside-sshd.local
  warn "configuration fail2ban refusée par « fail2ban-client -t » : jail MiSide non installée"
fi

# SSH : clés uniquement — SEULEMENT si une clé utilisable existe pour l'utilisateur sudo ou root,
# sinon on ne touche à rien (ne jamais enfermer le propriétaire dehors).
SSHD_DROPIN=/etc/ssh/sshd_config.d/00-miside-hardening.conf
usable_keys() {
  # Lignes de clé non vides, hors clés bridées par command="…" (ex. « Please login as the user debian »).
  # (awk seul, sans tube : pas de faux négatif dû à SIGPIPE sous « set -o pipefail »)
  [ -f "$1" ] && awk '!/^[[:space:]]*(#|$)/ && !/command="/ { f = 1 } END { exit !f }' "$1"
}
KEY_USER=""
for u in "${SUDO_USER:-}" root; do
  [ -n "$u" ] || continue
  h=$(getent passwd "$u" | cut -d: -f6 || true)
  [ -n "$h" ] || continue
  for f in "$h/.ssh/authorized_keys" "$h/.ssh/authorized_keys2"; do
    if usable_keys "$f"; then KEY_USER=$u; break 2; fi
  done
done
reload_sshd() { systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true; }
if [ "${MISIDE_SSH_HARDEN:-1}" = 0 ]; then
  warn "SSH : non modifié (MISIDE_SSH_HARDEN=0)"
elif ! command -v sshd >/dev/null 2>&1 || [ ! -d /etc/ssh/sshd_config.d ] || ! grep -qiE '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config 2>/dev/null; then
  warn "SSH : sshd absent ou sans dossier sshd_config.d inclus — non modifié"
elif [ -z "$KEY_USER" ]; then
  warn "SSH : aucune clé SSH trouvée pour ${SUDO_USER:-root} ni root — connexion par mot de passe LAISSÉE active."
  warn "  Ajoutez votre clé (ssh-copy-id) puis relancez ce script pour passer en « clés uniquement »."
  if [ -f "$SSHD_DROPIN" ]; then
    rm -f "$SSHD_DROPIN"
    mkdir -p /run/sshd
    sshd -t 2>/dev/null && reload_sshd
    warn "  (ancien réglage « clés uniquement » retiré : plus aucune clé utilisable)"
  fi
else
  MAXAUTH=${MISIDE_SSH_MAXAUTHTRIES:-3}
  case "$MAXAUTH" in ''|*[!0-9]*) MAXAUTH=3;; esac
  NEW_DROPIN=$(printf '%s\n' \
    "# MiSide (install.sh) — clés SSH uniquement. Lu AVANT les autres fichiers : ces valeurs l'emportent." \
    "PasswordAuthentication no" \
    "KbdInteractiveAuthentication no" \
    "PermitRootLogin prohibit-password" \
    "MaxAuthTries $MAXAUTH")
  if [ -f "$SSHD_DROPIN" ] && [ "$(cat "$SSHD_DROPIN")" = "$NEW_DROPIN" ]; then
    ok "SSH : clés uniquement (déjà en place)"
  else
    OLD_DROPIN=""
    [ -f "$SSHD_DROPIN" ] && OLD_DROPIN=$(cat "$SSHD_DROPIN")
    printf '%s\n' "$NEW_DROPIN" > "$SSHD_DROPIN"
    chmod 644 "$SSHD_DROPIN"
    mkdir -p /run/sshd
    if sshd -t 2>/dev/null; then
      reload_sshd
      ok "SSH : clés uniquement, root par clé seulement, ${MAXAUTH} essais (clé trouvée pour « $KEY_USER »)"
      warn "  Avant de fermer cette session, vérifiez dans un AUTRE terminal que « ssh ${KEY_USER}@$PUBLIC_IP » fonctionne."
      warn "  (Beaucoup de clés dans votre agent ? « ssh -o IdentitiesOnly=yes -i ~/.ssh/ma_cle … ».)"
    else
      if [ -n "$OLD_DROPIN" ]; then printf '%s\n' "$OLD_DROPIN" > "$SSHD_DROPIN"; else rm -f "$SSHD_DROPIN"; fi
      warn "SSH : « sshd -t » refuse la configuration — rien n'a été changé"
    fi
  fi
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
    wait_https "$DOMAIN" || die "HTTPS ne répond pas sur $DOMAIN. Vérifiez que les ports 80/443 sont ouverts (pare-feu OVH « Network Firewall » compris, et « sudo ufw status »), puis relancez ce script."
  else
    die "HTTPS ne répond pas sur $DOMAIN. Vérifiez le DNS et les ports 80/443 (« sudo ufw status »), puis relancez ce script."
  fi
fi
# Le TURN lit le certificat au démarrage : on le redémarre maintenant qu'il existe.
"${COMPOSE[@]}" restart coturn >/dev/null
ok "https://$DOMAIN/health répond"

# ── 9. Tâches automatiques + outil de modération ─────────────────────────────
# Mise à jour hebdomadaire des images (Caddy, coturn, base Node du relais) + rechargement du
# certificat TLS dans le TURN + ménage des copies de sécurité du journal légal après migration.
rm -f /etc/cron.weekly/miside-coturn
cat > /usr/local/sbin/miside-update <<EOF
#!/bin/sh
# MiSide (install.sh) — mise à jour hebdomadaire des conteneurs.
C="docker compose -p $PROJECT --env-file $ENV_FILE -f $BASE/server/deploy/docker-compose.yml"
\$C pull --quiet caddy coturn || true
\$C build --pull --quiet relay || true
\$C up -d --remove-orphans
\$C restart coturn >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true
if mountpoint -q $LEGAL_DIR; then
  find $BASE -maxdepth 1 -name 'legal.pre-loop-*' -mtime +30 -exec rm -rf {} +
fi
EOF
chmod 750 /usr/local/sbin/miside-update
cat > /etc/systemd/system/miside-update.service <<'EOF'
[Unit]
Description=MiSide : mise à jour des conteneurs (docker compose pull && up -d)
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/miside-update
EOF
cat > /etc/systemd/system/miside-update.timer <<'EOF'
[Unit]
Description=MiSide : mise à jour hebdomadaire des conteneurs

[Timer]
OnCalendar=Mon *-*-* 05:15:00
RandomizedDelaySec=30min
Persistent=true

[Install]
WantedBy=timers.target
EOF
chmod 644 /etc/systemd/system/miside-update.service /etc/systemd/system/miside-update.timer
systemctl daemon-reload
systemctl enable --now miside-update.timer >/dev/null 2>&1 || warn "minuterie miside-update non activée"
ok "mise à jour automatique des conteneurs chaque lundi vers 05:15 (miside-update.timer)"

cat > /usr/local/bin/miside-mod <<EOF
#!/bin/sh
# Modération : miside-mod list | show <réf> | ban <réf> [jours] | bans | unban ip <valeur> | stats
exec docker compose -p $PROJECT --env-file $ENV_FILE -f $BASE/server/deploy/docker-compose.yml exec -T relay node --import tsx scripts/mod.ts "\$@"
EOF
chmod 750 /usr/local/bin/miside-mod
ok "commande « sudo miside-mod list » disponible"

# Clé de l'IA des personnages (Groq, gratuit) : demandée sans écho, écrite dans .env (600), relais relancé.
cat > /usr/local/bin/miside-ia <<'EOF'
#!/bin/bash
# MiSide (install.sh) — personnages IA quand personne n'est en ligne.
#   sudo miside-ia          enregistrer / remplacer la clé (Groq : https://console.groq.com/keys)
#   sudo miside-ia status   état
#   sudo miside-ia off      retirer la clé (personnages désactivés)
set -euo pipefail
ENV_FILE=/opt/miside/.env
C=(docker compose -p miside --env-file "$ENV_FILE" -f /opt/miside/server/deploy/docker-compose.yml)
[ "$(id -u)" -eq 0 ] || { echo "Lancez : sudo miside-ia" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE introuvable : installez d'abord le relais." >&2; exit 1; }
BASE_URL=$(grep -E '^AI_BASE_URL=' "$ENV_FILE" | head -1 | cut -d= -f2- || true)
BASE_URL=${BASE_URL:-https://api.groq.com/openai/v1}
set_key() {
  local tmp
  tmp=$(mktemp "$ENV_FILE.XXXXXX")
  chmod 600 "$tmp"
  grep -v -E '^(AI_API_KEY|OPENAI_API_KEY)=' "$ENV_FILE" > "$tmp" || true
  printf 'AI_API_KEY=%s\n' "$1" >> "$tmp"
  chown root:root "$tmp"
  mv -f "$tmp" "$ENV_FILE"
}
restart() { "${C[@]}" up -d --no-deps relay >/dev/null; }
case "${1:-}" in
  status)
    if grep -qE '^(AI_API_KEY|OPENAI_API_KEY)=.+' "$ENV_FILE"; then echo "Personnages IA : clé configurée (${BASE_URL})"; else echo "Personnages IA : désactivés (aucune clé)"; fi
    exit 0 ;;
  off) set_key ""; restart; echo "Personnages IA désactivés."; exit 0 ;;
  "") ;;
  *) echo "Usage : sudo miside-ia [status|off]" >&2; exit 1 ;;
esac
echo "Clé gratuite : https://console.groq.com/keys  →  « Create API Key »"
IN=/dev/stdin; [ -r /dev/tty ] && IN=/dev/tty
read -rs -p "Colle la clé (rien ne s'affiche) puis Entrée : " KEY < "$IN"; echo
KEY=$(printf '%s' "$KEY" | tr -d '[:space:]')
case "$KEY" in ''|*[!A-Za-z0-9_.-]*) echo "Clé vide ou invalide : rien n'a changé." >&2; exit 1 ;; esac
[ "${#KEY}" -ge 20 ] || { echo "Clé trop courte : rien n'a changé." >&2; exit 1; }
# Vérification (la clé passe par un fichier 600, jamais sur la ligne de commande visible dans ps).
HDR=$(mktemp); chmod 600 "$HDR"; trap 'rm -f "$HDR"' EXIT
printf 'Authorization: Bearer %s\n' "$KEY" > "$HDR"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -H @"$HDR" "$BASE_URL/models" 2>/dev/null || echo 000)
rm -f "$HDR"
case "$CODE" in
  200) echo "  ✔ clé acceptée par le fournisseur" ;;
  401|403) echo "Clé refusée par le fournisseur (HTTP $CODE) : rien n'a changé." >&2; exit 1 ;;
  *) echo "  ⚠ vérification impossible (HTTP $CODE) : clé enregistrée quand même" ;;
esac
set_key "$KEY"
unset KEY
restart
echo "  ✔ personnages IA actifs (relais relancé). Statistiques : sudo miside-mod stats"
EOF
chmod 750 /usr/local/bin/miside-ia
rm -f /usr/local/bin/miside-openai
ok "commande « sudo miside-ia » disponible (clé de l'IA des personnages)"

# Test de bout en bout
SMOKE_LOG=$(mktemp /tmp/miside-smoke.XXXXXX)
if "${COMPOSE[@]}" exec -T relay node --import tsx scripts/smoke.ts "wss://$DOMAIN/ws" >"$SMOKE_LOG" 2>&1; then
  ok "test de bout en bout réussi"
  REF=$(grep -o 'réf. [0-9a-f]*' "$SMOKE_LOG" | awk '{print $2}' || true)
  [ -n "$REF" ] && /usr/local/bin/miside-mod resolve "$REF" "test d'installation" >/dev/null 2>&1 || true
  rm -f "$SMOKE_LOG"
else
  warn "test de bout en bout en échec (voir $SMOKE_LOG)"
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
if [ -n "$AI_API_KEY" ]; then
  echo "Personnages IA : actifs (clé enregistrée). Changer : sudo miside-ia"
else
  echo "Personnages IA : désactivés. Pour les activer (gratuit, Groq) : sudo miside-ia"
fi
echo "Mise à jour : relancez la même commande d'installation."
SECRETS_SHOWN=1; write_env
}
main "$@" </dev/null
