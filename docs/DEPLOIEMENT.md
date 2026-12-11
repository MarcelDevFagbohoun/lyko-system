# Déploiement — Africa Immo Management (VPS + Docker Compose)

Pile : **Caddy** (HTTPS auto) → **web** (Next.js 15, standalone) + **api** (Express) → **db** (MySQL 8).
Seul Caddy est exposé (80/443). `db` et `api` ne sont joignables que sur les réseaux Docker internes.

```
Internet ──443──▶ caddy ──▶ web:3000   (app.mondomaine.tld)
                        └─▶ api:4000   (api.mondomaine.tld)
                                 └──▶ db:3306  (réseau interne, non exposé)
Volumes : db_data · uploads · caddy_data · caddy_config
```

---

## 0. Préparer le VPS (LWS)

Hébergeur retenu le 2026-12-10 : **LWS, offre VPS S** — 2 vCore Xeon 3.0 GHz, 4 Go de RAM,
100 Go SSD NVMe, accès root, 9,99 € HT/mois. Datacenters en France, support francophone.
Depuis Cotonou, compter 100 à 150 ms d'aller-retour — imperceptible pour de la saisie.

> **Les 4 Go de RAM sont la contrainte de cette machine.** L'application au repos tient
> largement dedans ; c'est la **construction de l'image** qui serre. Mesuré sur une machine à
> 2 cœurs, comme le VPS S : le `next build` culmine à **3,0 Go**.
>
> Sur un serveur fraîchement installé, où rien d'autre ne tourne, ça passe — il reste environ
> 700 Mo de marge. Le problème vient **aux mises à jour** (§3) : MySQL tourne déjà et occupe sa
> part, les 4 Go sont dépassés, et le noyau tue le build sans explication claire. C'est le swap
> qui sert de filet — LWS le fournit déjà, l'étape suivante ne fait que le vérifier.

> **Ce VPS est un conteneur LXC, pas une machine virtuelle.** Vérifié le 2026-12-10 sur le VPS S
> livré : `systemd-detect-virt` répond `lxc`, `/dev/shm` est dimensionné sur la RAM de la machine
> hôte (111 Go) et `/proc/sys` est en lecture seule. Trois conséquences :
>
> - **Docker fonctionne** — testé, `docker run hello-world` passe. LWS autorise l'imbrication, ce
>   qui n'est pas acquis chez tous les hébergeurs de conteneurs. C'est le point qui décide de
>   toute la procédure, donc à retester si le VPS est réinstallé ou changé d'offre.
> - **`sysctl` est refusé** (`Read-only file system`). Le réglage `vm.swappiness` ci-dessous
>   échouera ; sans effet sur le déploiement, le swap de LWS reste actif.
> - **4 Go de swap sont fournis d'origine**, sans rien avoir à faire.

### Avant tout : repartir d'un système nu

Un VPS livré avec un panneau préinstallé (Plesk, cPanel, ISPConfig) **ne convient pas** : ces
panneaux occupent les ports 80 et 443 dont Caddy a besoin, et leur infogérance retire l'accès root
sans lequel Docker ne s'installe pas. La réinstallation est donc la première étape, pas un recours.

Dans l'espace client LWS, **avant** de réinstaller :

1. **Déposer sa clé SSH.** Sur votre poste, `ssh-keygen -t ed25519 -C "mon-ordinateur"`, puis
   copier le contenu de `~/.ssh/id_ed25519.pub`. Dans le Panel KVM → **Clés SSH** →
   **+ Ajouter une clé SSH**, coller la clé : elle passe en « Auto-installée ».
2. **Réinstaller.** Gestion du VPS → **Administration avancée** → **OS reinstallation**. Choisir
   **Debian 13 « trixie »**, vérifier que la clé SSH est **cochée**, taper `reinstallation` pour
   confirmer, valider.

> La réinstallation **efface tout le disque** — fichiers, bases, certificats. C'est sans
> conséquence sur un serveur neuf ; sur un serveur en service, la sauvegarde hors serveur (§4) est
> ce qui permet de recommencer.

La clé installée à ce moment-là évite toute phase de mot de passe : la connexion se fait
directement, et il n'y a jamais de mot de passe à deviner pour un robot.

**Si l'accès root est refusé**, c'est que l'infogérance LWS est active sur le VPS : elle se
désactive depuis l'espace client. Attention, le chemin inverse n'est pas gratuit — réactiver
l'infogérance impose une nouvelle réinstallation, donc la perte du disque. À décider une fois, au
début.

### Première connexion

```bash
ssh root@<IP_DU_VPS>            # aucun mot de passe demandé, la clé suffit
apt update && apt upgrade -y
```

Contrairement à d'autres hébergeurs, **LWS livre root directement** : pas d'utilisateur
intermédiaire, pas de `sudo` à préfixer. Les commandes de ce document s'exécutent donc telles
quelles.

> **Debian ou Ubuntu ?** Les deux font tourner Docker officiellement, et toute l'application vit
> dans des conteneurs : l'hôte ne sert qu'à les lancer. La préférence pour Debian tient à trois
> détails concrets, pas à un dogme.
>
> 1. **Moins de choses tournent.** Ubuntu embarque `snapd`, qui consomme de la mémoire et du disque
>    et se met à jour sur son propre calendrier. Pour un hôte qui ne fait que porter Docker, c'est
>    de l'encombrement — et un service qui ne tourne pas est un service qu'on n'attaque pas.
> 2. **Le durcissement SSH est plus simple.** Depuis Ubuntu 24.04, SSH démarre par activation de
>    socket : changer son port demande d'éditer `ssh.socket` en plus de `sshd_config`. Un piège de
>    moins avec Debian.
> 3. **Versions plus prévisibles.** Debian ne change rien en cours de cycle.
>
> **Ce qui plaide pour Ubuntu**, pour être honnête : son support court jusqu'en avril 2029, contre
> août 2028 pour Debian 13 (étendu à juin 2030 par l'équipe LTS), et on trouve davantage de
> tutoriels écrits pour elle. Si vous êtes plus à l'aise avec Ubuntu, prenez Ubuntu — l'écart ne
> justifie pas de travailler sur un système qu'on connaît moins bien.
>
> Dans les deux cas, prenez la version **stable en cours**, jamais l'oldstable : Debian 12
> « bookworm » est sortie du support standard en juillet 2026 et ne vit plus que sous LTS.

### Sécuriser avant d'installer quoi que ce soit

Un VPS exposé sur Internet est balayé par des robots dans l'heure qui suit sa livraison. Ces trois
étapes se font **avant** de déployer l'application. La clé SSH étant déjà posée à la
réinstallation, il reste à fermer la porte du mot de passe.

```bash
# 1. Couper l'authentification par mot de passe — vérifiez d'abord que la clé fonctionne,
#    sinon vous vous enfermez dehors. Gardez cette session SSH ouverte le temps du test.
sed -i 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' /etc/ssh/sshd_config
systemctl restart ssh

# 2. Pare-feu : seuls SSH, HTTP et HTTPS entrent.
apt install -y ufw
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp
ufw enable

# 3. Bannir les acharnés, et appliquer les correctifs de sécurité tout seul.
apt install -y fail2ban unattended-upgrades
systemctl enable --now fail2ban
```

> Travailler en root au quotidien n'est pas idéal, mais la clé SSH est ici la seule porte d'entrée :
> la protéger sur votre poste protège le serveur. Elle n'a rien à faire sur une machine partagée.

### Le swap : vérifier avant de créer

4 Go de RAM sans swap, c'est une machine qui tue un process au lieu de ralentir. Mais **LWS en
fournit déjà** : constaté le 2026-12-10 sur un VPS S fraîchement livré, 4 Go de swap étaient
actifs sans rien avoir fait.

```bash
free -h            # chercher la ligne « Swap: » — si elle affiche 4,0 Gi, il n'y a rien à faire
```

Si, et seulement si, la ligne `Swap:` affiche `0B` :

```bash
fallocate -l 4G /swapfile
chmod 600 /swapfile
mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab      # pour qu'il survive au redémarrage
free -h                                              # doit maintenant montrer 4,0 Gi
```

Dans les deux cas, dire au noyau de n'y toucher que sous pression réelle, pour ne pas ralentir
MySQL au quotidien :

```bash
sysctl -w vm.swappiness=10
echo 'vm.swappiness=10' > /etc/sysctl.d/99-swap.conf
```

> Le swap sert de filet pendant le `next build`, pas de RAM supplémentaire au quotidien. Si
> l'application commence à swapper en usage normal, c'est le signe qu'il faut passer à l'offre
> au-dessus, pas ajouter du swap.

### Docker

```bash
curl -fsSL https://get.docker.com | sh
docker compose version                # doit afficher ≥ 2.20
```

### Le disque : 100 Go, à surveiller

Trois choses grossissent : `db_data` (lentement), `uploads` (les photos d'états des lieux, vite)
et `backups` (vite aussi si rien ne les évacue). Le seuil d'alerte raisonnable est **80 Go** :
au-delà, il reste de la marge pour agir sans urgence.

```bash
df -h /                                        # occupation générale
docker system df                               # ce que Docker occupe
du -sh /var/lib/docker/volumes/*               # quel volume grossit
```

Quand le disque se remplit : vérifier d'abord que `backup-db.sh` envoie bien **hors du serveur**
(§4) et purger les archives locales, puis `docker system prune -af` pour les images mortes. Chez
LWS comme ailleurs, le disque s'agrandit en changeant d'offre, pas à chaud — mieux vaut ne pas y
arriver un vendredi soir.

Les sauvegardes quotidiennes offertes par LWS ne couvrent que les VPS **jusqu'à 20 Go** : au-delà,
elles sont en option. De toute façon, une sauvegarde qui reste chez l'hébergeur ne protège pas
d'une erreur de manipulation ni d'un compte compromis — c'est le §4 qui protège.

---

## 1. Prérequis sur le VPS

- Docker Engine + plugin Compose v2 (`docker compose version` ≥ 2.20) — voir §0.
- Des enregistrements DNS **A** pointant sur l'IP du VPS pour chaque nom servi : celui de
  `APP_DOMAIN`, celui de `API_DOMAIN`, et les variantes `www.` et `app.` que le `Caddyfile`
  redirige vers l'adresse principale (retirez de sa première ligne celles que vous n'utilisez
  pas, sinon Caddy réessaiera sans fin d'obtenir leur certificat).
- **Pas d'enregistrement AAAA qui pointe ailleurs.** Un AAAA résiduel — celui que pose un
  hébergeur mutualisé, par exemple — l'emporte sur le A chez tout visiteur en IPv6 : le site
  paraît fonctionner pour les uns et afficher une page de parking pour les autres, ce qui est
  long à diagnostiquer. Supprimez-le, ou faites-le pointer sur l'IPv6 du VPS.
- Ports **80** et **443** ouverts (Let's Encrypt valide via HTTP-01 sur le 80).
- ~2 Go RAM au repos (MySQL + 2 process Node). **Le `next build` monte à 3,0 Go** (mesuré sur
  2 cœurs) : sur une machine de 4 Go, du **swap est indispensable** — LWS en fournit 4 Go
  d'origine, à vérifier au §0.
- Accès sortant vers `fonts.googleapis.com` **au moment du build** : `app/layout.tsx` charge la
  police Inter via `next/font/google`, qui la télécharge pendant la construction de l'image. Sans
  cet accès, le build s'arrête sur `Failed to fetch Inter from Google Fonts`.
- Disque : prévoir la croissance de `db_data` + `uploads` + `backups` (§0).

## 2. Première installation

```bash
git clone <dépôt> /opt/lyko-system
cd /opt/lyko-system

cp .env.prod.example .env
```

Éditer `.env` :

| Variable | Valeur |
|---|---|
| `APP_DOMAIN`, `API_DOMAIN` | les deux sous-domaines (sans `https://`) |
| `ACME_EMAIL` | e-mail pour Let's Encrypt (avis d'expiration) |
| `PUBLIC_APP_URL`, `PUBLIC_API_URL` | `https://` + les domaines ci-dessus |
| `DB_PASSWORD`, `DB_ROOT_PASSWORD` | `openssl rand -base64 24` chacun |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | `openssl rand -base64 48` chacun, **distincts** |

```bash
docker compose -f compose.prod.yml build
docker compose -f compose.prod.yml up -d
docker compose -f compose.prod.yml logs -f caddy   # suivre l'obtention du certificat
```

Au premier `up` :
- `db` s'initialise (utilisateur applicatif `lyko` avec `ALL PRIVILEGES` **sur la seule base `lyko_system`** — aucun privilège global, moindre privilège respecté).
- `api` attend que `db` soit *healthy*, **joue les migrations** (`docker-entrypoint.sh` → `node src/db/migrate.js up`), puis démarre.
- `caddy` obtient les certificats TLS (quelques secondes une fois le DNS propagé).

Vérifs :

```bash
curl -fsS https://api.mondomaine.tld/api/health        # {"status":"ok",...}
curl -fsS https://api.mondomaine.tld/api/health/db     # {"status":"ok",...}
curl -fsSI https://app.mondomaine.tld | grep -i strict-transport-security
```

Puis ouvrir `https://app.mondomaine.tld` et créer le premier compte entreprise (inscription DG).

> **L'inscription envoie un code de vérification par e-mail**, sans lequel le compte reste
> inactif. Si l'envoi échoue (domaine non vérifié chez Resend, clé absente), le compte est créé
> mais inaccessible. Vérifier : `docker compose -f compose.prod.yml logs api | grep -i resend`.

### L'administrateur de la plateforme

Le back-office a son propre compte, séparé de celui du cabinet : table dédiée, clé de signature
distincte, double authentification disponible. Aucun compte n'existe au départ, et un compte DG
n'y donne pas accès.

```bash
cd /opt/lyko-system
docker compose -f compose.prod.yml exec api node scripts/create-platform-admin.js "Nom Prénom" admin@mondomaine.tld
```

Le mot de passe est demandé à l'écran, masqué, et confirmé. Pour un déploiement automatisé, il
peut venir de l'entrée standard :

```bash
printf '%s' "$MDP" | docker compose -f compose.prod.yml exec -T api \
  node scripts/create-platform-admin.js "Nom Prénom" admin@mondomaine.tld
```

> **Ne mettez jamais un mot de passe en argument de commande.** Les arguments d'un processus sont
> lisibles par tous les utilisateurs de la machine via `ps` ; ils restent aussi dans l'historique
> du shell. C'est la raison d'être de ces deux formes.

Relancer la commande sur une adresse existante **remplace le mot de passe** et réactive le
compte : c'est la procédure à suivre en cas d'accès perdu au back-office.

Première connexion : `https://app.mondomaine.tld/<ADMIN_PATH>` (voir la fin de ce document).
**Activer la double authentification immédiatement** — ce compte commande toute la plateforme.

> **Test des certificats sans épuiser le quota Let's Encrypt** : décommenter la ligne
> `acme_ca …staging…` dans `deploy/Caddyfile`, `up -d`, vérifier, recommenter, puis
> `docker compose -f compose.prod.yml restart caddy` (supprimer le volume `caddy_data`
> si un certificat staging a été émis).

## 3. Mises à jour

```bash
cd /opt/lyko-system
git pull
./deploy/backup-db.sh                                   # sauvegarde avant migration
docker compose -f compose.prod.yml build
docker compose -f compose.prod.yml up -d                # recrée uniquement ce qui a changé
docker compose -f compose.prod.yml logs -f api          # vérifier les migrations
```

> **Sur 4 Go, le `build` d'une mise à jour est le moment délicat** : contrairement à la première
> installation, MySQL tourne déjà et occupe sa part. Si le build est tué sans message
> (`Killed`, `exit code 137`), vérifier `dmesg -T | tail` — c'est le noyau qui a manqué de
> mémoire. Le remède, dans l'ordre : s'assurer que le swap du §0 est bien actif (`free -h`), et
> si ça ne suffit pas, arrêter la base le temps du build :
>
> ```bash
> docker compose -f compose.prod.yml stop db api web
> docker compose -f compose.prod.yml build
> docker compose -f compose.prod.yml up -d
> ```
>
> Quelques minutes de coupure, à faire hors heures de bureau. Les sauvegardes du §4 restent la
> seule garantie si quelque chose se passe mal.

- Les **migrations SQL** sont rejouées automatiquement au redémarrage de `api` (idempotent
  via la table `_migrations`).
- Si `PUBLIC_API_URL` change, le rebuild de `web` est **obligatoire** (valeur figée dans le
  bundle client) — `up -d` seul ne suffit pas.

### Migrations : lancer, vérifier, reprendre

Depuis le dossier `backend/` (ou dans le conteneur `api`) :

```bash
npm run db:migrate          # applique les migrations en attente
npm run db:migrate:status   # liste l'état de chacune
```

`status` affiche trois états :

| Marque | Signification |
|---|---|
| `[x]` | appliquée |
| `[ ]` | en attente |
| `[~]` | **interrompue** — certaines instructions sont passées, pas toutes |

Une migration `[~]` se relance simplement avec `npm run db:migrate`, une fois corrigée la cause de
l'échec : le runner reprend à l'instruction qui a échoué et ne rejoue pas celles déjà franchies.

> **Pourquoi ce suivi instruction par instruction ?** MySQL valide le DDL immédiatement : aucun
> ROLLBACK ne défait un `CREATE TABLE`. Une migration qui échoue après avoir créé une table laissait
> donc la base à moitié migrée *et* non enregistrée, et la relance butait sur « Table already
> exists » (constaté le 2026-12-08 sur la migration 155). Le runner enregistre désormais chaque
> instruction franchie dans `_migration_steps`, ce qui rend la reprise automatique.
>
> En contrepartie, **une suite de `INSERT`/`UPDATE` dans une migration doit être rejouable**
> (`NOT EXISTS`, `INSERT IGNORE`…) : annulée, elle est réexécutée entière.

### Redémarrer les services

```bash
docker compose -f compose.prod.yml restart api      # API seule
docker compose -f compose.prod.yml restart db       # base de données
docker compose -f compose.prod.yml ps               # état et santé des conteneurs
```

Hors Docker, si MariaDB tourne en service système :

```bash
systemctl restart mariadb
systemctl status mariadb
```

## 4. Sauvegardes

`deploy/backup-db.sh` fait une sauvegarde **complète** : dump `mysqldump --single-transaction`
de la base, archive des fichiers téléversés (volume `uploads`), puis — selon le `.env` —
chiffrement et envoi **hors du serveur**. Une sauvegarde qui reste sur le même disque que la
base disparaît avec lui (panne, piratage, erreur de manipulation).

### Mise en place (une fois)

1. **Phrase secrète** : `openssl rand -base64 32` → `BACKUP_PASSPHRASE=` dans le `.env`
   (sans espace). **La noter aussi hors du serveur** (gestionnaire de mots de passe, papier
   au coffre) : sans elle les sauvegardes sont illisibles, y compris la copie du `.env`.
2. **Stockage externe** : `apt install -y rclone gnupg`, puis `rclone config` pour créer
   une destination (Backblaze B2, S3, Google Drive, autre serveur en SFTP…). Renseigner
   `BACKUP_REMOTE=nom:dossier` — un dossier **dédié** aux sauvegardes (la rotation y supprime
   tout fichier de plus de 90 jours).
3. **Planifier** sur l'hôte :

```cron
30 2 * * *  cd /opt/lyko-system && ./deploy/backup-db.sh >> /var/log/africa-immo-backup.log 2>&1
0 4 * * 0   cd /opt/lyko-system && ./deploy/restore-test.sh >> /var/log/africa-immo-restore-test.log 2>&1
```

Sans `BACKUP_PASSPHRASE`, la sauvegarde reste locale et en clair (comportement d'origine) ;
`BACKUP_REMOTE` sans `BACKUP_PASSPHRASE` est refusé. Rotation : 14 jours en local, 90 jours
à distance (`BACKUP_RETENTION_DAYS`, `BACKUP_REMOTE_RETENTION_DAYS`).

### Vérifier qu'une sauvegarde est restaurable

`deploy/restore-test.sh` restaure la dernière sauvegarde dans une base jetable
(`<DB_NAME>_restore_test`, jamais la production), compare tables et lignes à la production,
relit l'archive des fichiers, puis supprime la base jetable. Code de sortie non nul = la
sauvegarde n'est pas fiable. À lancer à la main après la mise en place, puis chaque semaine.

### Restauration réelle

```bash
# Récupérer les fichiers si le serveur est perdu : rclone copy nom:dossier backups/
# Base (retirer l'étape gpg si la sauvegarde n'est pas chiffrée) :
gpg --decrypt backups/lyko_system-AAAA-MM-JJ_HHMMSS.sql.gz.gpg | gunzip -c \
  | docker compose -f compose.prod.yml exec -T db mysql -u root -p"$DB_ROOT_PASSWORD" lyko_system
# Fichiers téléversés :
gpg --decrypt backups/uploads-AAAA-MM-JJ_HHMMSS.tar.gz.gpg \
  | docker compose -f compose.prod.yml exec -T api tar xzf - -C /app/uploads
# .env (serveur neuf) :
gpg --decrypt backups/env-AAAA-MM-JJ_HHMMSS.gpg > .env
```

## 5. Suivi des erreurs et disponibilité

Les erreurs serveur (500), les tâches planifiées en échec et les écrans qui plantent chez les
utilisateurs sont enregistrés et affichés dans le **back-office, onglet « Erreurs »**, regroupés
par erreur distincte. Une alerte e-mail part vers `PLATFORM_ADMIN_EMAIL` à chaque erreur
**nouvelle** (ou qui revient après avoir été marquée « Corrigé »).

Limite : si le serveur entier ou la base est hors service, rien ne peut être enregistré ni
envoyé depuis celui-ci. Ajouter une **sonde externe** gratuite (UptimeRobot, Better Stack…)
sur `https://<API_DOMAIN>/api/health`, avec alerte e-mail/SMS, pour être prévenu d'une panne totale.

## 6. Exploitation

| Besoin | Commande |
|---|---|
| État des services | `docker compose -f compose.prod.yml ps` |
| Logs (accès HTTP inclus, format JSON en prod) | `docker compose -f compose.prod.yml logs -f api` |
| État des migrations | `docker compose -f compose.prod.yml exec api node src/db/migrate.js status` |
| Console MySQL | `docker compose -f compose.prod.yml exec db mysql -u lyko -p lyko_system` |
| Redémarrer le proxy | `docker compose -f compose.prod.yml restart caddy` |
| Arrêt complet | `docker compose -f compose.prod.yml down` (garde les volumes) |

## 7. Sécurité — rappels (voir aussi `AVANCEMENT.md` § Étape 12a)

- **Pare-feu hôte** : n'ouvrir que 22 (SSH, idéalement filtré), 80, 443. `db` et `api`
  n'ont **pas** de `ports:` — inutile de les exposer.
- **`.env`** : `chmod 600 .env`, jamais dans Git (déjà couvert par `.gitignore`).
- **HTTPS forcé** : Caddy redirige 80→443 ; HSTS (2 ans, preload) posé par l'appli *et* le proxy.
- **En-têtes** : CSP (prod), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy` — émis par
  l'appli ; Caddy retire l'en-tête `Server`.
- **`/_next/image`** renvoyé en 404 par Caddy (l'appli n'utilise pas l'optimiseur d'images).
- **Rotation des secrets JWT** : changer `JWT_*` dans `.env` puis `up -d api` invalide toutes
  les sessions en cours (déconnexion générale) — à faire en cas de fuite suspectée.
- **Mises à jour d'image** : `docker compose -f compose.prod.yml pull && up -d` régulièrement
  pour `mysql:8.0` et `caddy:2-alpine` ; rebuild pour les correctifs Node/déps applicatives.

## 8. Dépannage

| Symptôme | Piste |
|---|---|
| Caddy boucle sur l'obtention du certificat | DNS pas encore propagé, ou port 80 fermé/pris. `dig +short app.mondomaine.tld` doit renvoyer l'IP du VPS. |
| `api` redémarre en boucle | Voir `logs api` : secret JWT < 32 car., `db` pas prête, ou migration en échec. |
| Front chargé mais appels API en erreur réseau/CORS | `PUBLIC_API_URL` ≠ `API_DOMAIN`, ou `web` pas rebuild après changement. `CORS_ORIGIN` (= `PUBLIC_APP_URL`) doit être exactement l'origine du front. |
| Logos/cachets cassés (403/CORP) | Vérifier que l'API répond bien sur `API_DOMAIN` et que `Cross-Origin-Resource-Policy: cross-origin` est présent sur `/uploads/...`. |
| 502 sur un domaine | Le conteneur cible n'est pas *healthy* : `docker compose -f compose.prod.yml ps`. |

## Vérifications de compatibilité (avant mise en production)

- **MySQL 8.0** : la suite de tests complète (651 tests) passe sur MySQL 8.0 réel et sur MariaDB 10.11. MySQL 8 est plus strict (`ONLY_FULL_GROUP_BY`, dates impossibles refusées) : les filtres de dates côté API sont normalisés (`clampIsoDate`), et le front utilise `monthEnd()` pour les fins de mois.
- **Envoi de photos** : Caddy accepte jusqu'à 25 Mo par requête sur l'API (photos d'états des lieux).
- **Logo des PDF** : le dossier `backend/assets` est inclus dans l'image de l'API.
- Le build du front (`next build`) télécharge la police Inter depuis Google Fonts : il nécessite un accès Internet (normal sur le VPS).

## Adresse secrète du back-office

Par défaut le back-office est à `/admin`. En production, définissez `ADMIN_PATH` dans `.env` (ex. `ADMIN_PATH=gestion-3f9a1c7e2b4d`, généré avec `openssl rand -hex 8`) : il n'est alors joignable qu'à `https://<APP_DOMAIN>/gestion-3f9a1c7e2b4d`, et `/admin` répond « page introuvable ». Changer l'adresse demande seulement `docker compose -f compose.prod.yml up -d web` (pas de rebuild).
C'est une discrétion en plus, pas une protection : le mot de passe et la double authentification (TOTP) du back-office restent obligatoires.
