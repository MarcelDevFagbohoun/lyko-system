#!/usr/bin/env bash
# ── Clients MySQL sans mot de passe dans la ligne de commande ─────────────────────────────
#
# `mysql -u root -p"$DB_ROOT_PASSWORD"` place le mot de passe dans les arguments du processus.
# Or `argv` est lisible par tout utilisateur de la machine via `ps`, contrairement à
# l'environnement d'un processus qui n'est lisible que par son propriétaire. D'où l'avertissement
# que MySQL imprime à chaque appel :
#
#   mysqldump: [Warning] Using a password on the command line interface can be insecure.
#
# Il s'affichait une fois par sauvegarde et une dizaine de fois par test de restauration — assez
# pour qu'on cesse de le lire, ce qui est le pire sort pour un avertissement.
#
# L'exposition restait confinée au conteneur `db`, donc modérée. Mais la correction est simple et
# supprime le bruit : le mot de passe est écrit dans un fichier temporaire en 600 par `printf`,
# une primitive interne du shell qui ne crée aucun processus — il ne passe donc par aucun `argv`,
# ni sur l'hôte, ni dans le conteneur. Le conteneur possède déjà MYSQL_ROOT_PASSWORD dans son
# environnement : rien ne traverse depuis l'hôte.
#
# `--defaults-extra-file` doit être la toute première option du client MySQL, d'où sa position.
#
# Attend que $COMPOSE soit défini par le script appelant.
#
# Usage : db_exec mysqldump --single-transaction "$DB_NAME"
#         db_exec mysql -N -B -e "SHOW TABLES"

db_exec() {
  local client="$1"; shift
  $COMPOSE exec -T db sh -c '
    client="$1"; shift
    umask 077
    cnf=$(mktemp /tmp/.lyko-my.XXXXXX) || exit 1
    printf "[client]\npassword=%s\n" "$MYSQL_ROOT_PASSWORD" > "$cnf"
    "$client" --defaults-extra-file="$cnf" -u root "$@"
    rc=$?
    rm -f "$cnf"
    exit $rc
  ' sh "$client" "$@"
}
