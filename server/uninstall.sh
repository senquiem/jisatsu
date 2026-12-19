#!/usr/bin/env bash
# MiSide — désinstallation du relais.
#   sudo bash uninstall.sh            → arrête et supprime les conteneurs, GARDE les données et le journal légal
#   sudo bash uninstall.sh --purge    → supprime aussi la file hors ligne / signalements / bans
# Le journal légal (/opt/miside/legal) n'est JAMAIS supprimé par ce script : l'obligation de
# conservation d'un an (décret 2021-1362) court encore après l'arrêt du service. Supprimez-le à la main
# un an après la dernière connexion.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Lancez avec sudo."; exit 1; }
BASE=/opt/miside
if [ -f "$BASE/server/deploy/docker-compose.yml" ]; then
  docker compose -p miside --env-file "$BASE/.env" -f "$BASE/server/deploy/docker-compose.yml" down --remove-orphans ${1:+--volumes} || true
fi
systemctl disable --now miside-update.timer >/dev/null 2>&1 || true
rm -f /etc/cron.weekly/miside-coturn /usr/local/bin/miside-mod /usr/local/bin/miside-ia /usr/local/sbin/miside-update \
  /etc/systemd/system/miside-update.service /etc/systemd/system/miside-update.timer /etc/systemd/journald.conf.d/miside.conf
systemctl daemon-reload >/dev/null 2>&1 || true
if [ "${1:-}" = "--purge" ]; then
  rm -rf "$BASE/data" "$BASE/server" "$BASE/.env" "$BASE/coturn"
  echo "Données supprimées. Journal légal conservé dans $BASE/legal (à supprimer dans un an)."
  echo "  (image /var/lib/miside/legal.img montée via /etc/fstab : « umount $BASE/legal », retirer la ligne de /etc/fstab, puis supprimer l'image — dans un an.)"
else
  echo "Service arrêté. Données conservées dans $BASE (relancez install.sh pour redémarrer)."
fi
command -v ufw >/dev/null 2>&1 && echo "Ports pare-feu laissés ouverts : « sudo ufw delete allow 3478/udp » etc. si besoin."
echo "Durcissement laissé en place : ufw, fail2ban (/etc/fail2ban/jail.d/miside-sshd.local), SSH (/etc/ssh/sshd_config.d/00-miside-hardening.conf)."
