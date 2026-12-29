# Store communautaire Umbrel « youbs »

Dépôt **public**. Chaque dossier `youbs-<nom>/` à la racine est une app installable sur umbrelOS.
Le serveur cible est un Umbrel x86_64. Répondre et écrire les textes d'app en français.

## Structure

- `youbs-<nom>/umbrel-app.yml` : fiche de l'app (version, port, description, notes de version).
- `youbs-<nom>/docker-compose.yml` : services.
- `youbs-<nom>/hooks/` : scripts `pre-start` / `post-start` et, pour certaines apps, leur code.
- `youbs-<nom>/data/` : arborescence initiale (`.gitkeep`), jamais de vraies données.
- `src/lab-inventory/`, `src/suivi-prix/` : apps maison (Python 3.12, FastAPI, page `static/index.html`).
- `src/watcharr/` : correctifs appliqués à Watcharr. Lire `src/watcharr/README.md` avant d'y toucher.
- `youbs-accueil/hooks/`, `youbs-cpu-widget/hooks/` : code Node (`.mjs`). `youbs-sauvegardes/hooks/` : Python.

Ne lis que le dossier de l'app concernée. Évite d'ouvrir en entier `src/*/static/index.html`,
`youbs-accueil/hooks/js-yaml.mjs` (bibliothèque tierce) et les polices : cherche dedans avec grep.

## Mettre à jour une app

1. Lire les notes de version officielles : changements cassants, migrations, correctifs de sécurité.
2. `docker-compose.yml` : nouveau tag sur **tous** les services de l'app. Si l'image a un `@sha256:`,
   le remplacer par celui du nouveau tag. Ne jamais garder l'ancien ni en inventer un.
3. `umbrel-app.yml` : `version` et `releaseNotes` (lien vers la version).
4. `README.md` : version dans le tableau.
5. Message de commit : `youbs-<nom>: v1.2.3 -> v1.2.4`, avec `(securite)` si c'est un correctif de sécurité.

Pour les apps maison, `version` dans `umbrel-app.yml` et le tag d'image du compose doivent être identiques :
le workflow GitHub construit l'image avec ce numéro à chaque push sur `main`.

## Ajouter une app

- `id` = nom du dossier, commençant par `youbs-`.
- `port` : unique dans le dépôt. Vérifier avec `grep -h '^port:' youbs-*/umbrel-app.yml | sort -k2 -n`,
  et regarder aussi les ports publiés dans les `docker-compose.yml`.
- `app_proxy` : `APP_HOST: <id>_<service>_1` et `APP_PORT` = port interne. Pas d'`app_proxy` si l'app est en
  `network_mode: host` (exemple : `youbs-pihole`).
- Images épinglées sur une version précise, jamais `:latest`.
- Données sous `${APP_DATA_DIR}/data`, secrets dérivés de `${APP_SEED}` ou `${APP_PASSWORD}`.
- Fichiers de l'app en `1000:1000` quand l'image le permet, `TZ=Europe/Paris`.
- Ajouter l'app au tableau du `README.md`.

## Pièges connus

- **Une mise à jour Umbrel ne recopie que `docker-compose.yml`, `umbrel-app.yml` et `hooks/`.** Un nouveau
  fichier placé ailleurs n'arrive pas sur une app déjà installée : le mettre dans `hooks/`, ou le copier ou le
  générer depuis `hooks/pre-start` (exemples : `youbs-psmqtt`, `youbs-wger`).
- Les hooks doivent être exécutables, relançables sans dégât, et ne pas écraser une configuration que
  l'utilisateur a pu modifier (exemple : `youbs-headscale/hooks/pre-start`).
- Une app appelée par un client externe (mobile, autre service) est bloquée par la connexion Umbrel. Ouvrir
  seulement le chemin utile avec `PROXY_AUTH_WHITELIST: "/api/*"`. `PROXY_AUTH_ADD: "false"` retire toute la
  protection : à réserver aux apps qui ont leur propre connexion, et à signaler.
- `youbs-dawarich` doit laisser `/api/*` accessible sans connexion Umbrel : l'app Android Scénic Trajets y
  envoie ses trajets.
- Changer un port ou un chemin de volume casse les installations existantes : demander avant.

## Vérifier avant de terminer

```bash
python3 - <<'PY'
import glob, re, yaml
readme = open("README.md", encoding="utf-8").read()
ports = {}
for f in sorted(glob.glob("youbs-*/umbrel-app.yml")):
    d = f.split("/")[0]
    a = yaml.safe_load(open(f, encoding="utf-8"))
    yaml.safe_load(open(f"{d}/docker-compose.yml", encoding="utf-8"))
    if a["id"] != d: print(d, ": id différent du dossier")
    if a["port"] in ports: print(d, ": port déjà pris par", ports[a["port"]])
    ports[a["port"]] = d
    m = re.search(rf"`{d}` \| (\S+)", readme)
    if not m or m[1] != str(a["version"]): print(d, ": README à mettre à jour", a["version"])
print(len(ports), "apps vérifiées")
PY
```

Il faut le paquet PyYAML. Pour une app maison, vérifier aussi `python3 -m py_compile src/<app>/*.py`.

## Règles

- Jamais de clé, mot de passe ou jeton dans le dépôt, même en exemple.
- Une app par commit, sans reformater le reste.
- Demander avant de pousser sur `main` : le store installé sur Umbrel suit cette branche.
