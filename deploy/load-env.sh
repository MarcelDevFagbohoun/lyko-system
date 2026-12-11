#!/usr/bin/env bash
# ── Lecture du .env sans l'exécuter ────────────────────────────────────────────────────
#
# Les scripts de sauvegarde chargeaient le `.env` avec `set -a; . ./.env; set +a`, ce qui
# l'EXÉCUTE comme du code shell. Une valeur contenant une espace et non entourée de guillemets
# faisait alors échouer la sauvegarde :
#
#   PLATFORM_LEGAL_NAME=Africa Immo Management
#   → ./.env: line 76: Immo: command not found
#
# Docker Compose, lui, lit ce fichier avec ses propres règles et accepte la même ligne. Le `.env`
# était donc parfaitement valide pour l'application tout en cassant les sauvegardes — et comme
# `.env.prod.example` livrait cette ligne telle quelle, chaque déploiement héritait du problème.
# Constaté en production le 2026-12-11, sur l'adresse postale et le nom du cabinet : deux champs
# qui contiennent presque toujours une espace.
#
# `load_env` lit le fichier ligne par ligne et exporte les valeurs telles quelles, sans
# interprétation : espaces, apostrophes, `$`, accents passent sans dommage. Une paire de
# guillemets englobants est retirée, comme le fait Docker Compose, pour que les deux lecteurs
# voient la même valeur.

load_env() {
  local file="${1:-./.env}" line key value
  if [ ! -f "$file" ]; then
    echo "✖ Fichier d'environnement introuvable : $file" >&2
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"                       # fichiers édités sous Windows
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    key="${key#export }"
    [[ $key =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    case "$value" in
      \"*\") value="${value#\"}"; value="${value%\"}" ;;
      \'*\') value="${value#\'}"; value="${value%\'}" ;;
    esac
    export "$key=$value"
  done < "$file"
}
