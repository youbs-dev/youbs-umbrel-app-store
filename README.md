# youbs's app — Umbrel Community App Store

App store communautaire pour umbrelOS, pour installer des applications absentes du store officiel.

## Applications

| App | ID | Version |
| --- | --- | --- |
| Watcharr | `youbs-watcharr` | 4.3.0.1 |
| Dawarich | `youbs-dawarich` | 1.26.2 |
| Bambuddy | `youbs-bambuddy` | 1.4.1 |
| Rclone Seedbox | `youbs-rclone` | 1.76.1.1 |
| wger | `youbs-wger` | 2.7.1 |
| Lab Inventory | `youbs-lab-inventory` | 0.9.4 |
| Headscale (+ Headplane) | `youbs-headscale` | 0.29.9 |
| Tailscale (Headscale) | `youbs-tailscale` | 1.106.6 |
| Pi-hole (eno1) | `youbs-pihole` | 2026.12.0 |
| Radarr | `youbs-radarr` | 7.0.3 |
| Sonarr | `youbs-sonarr` | 4.0.20.3014-1 |
| Lidarr | `youbs-lidarr` | 3.1.6.5079 |
| Prowlarr | `youbs-prowlarr` | 3.1.0.5799 |
| Carbure | `youbs-carbure` | 1.14.0 |
| Suivi de prix | `youbs-suivi-prix` | 0.4.0 |
| MoneyMatter | `youbs-moneymatter` | 0.36.3.1 |
| OpenTAKServer | `youbs-opentakserver` | 1.8.4 |
| Notesnook (serveur de synchro) | `youbs-notesnook` | 1.0-beta.38 |
| UniFi Network | `youbs-unifi` | 10.6.111 |
| Pingvin Share X | `youbs-pingvin-share-x` | 2.3.0 |
| File Browser (partage) | `youbs-filebrowser` | 2.63.23 |
| Overlook | `youbs-overlook` | 0.9.0 |
| HolyArrs | `youbs-holyarrs` | 1.4.14 |
| Valet | `youbs-valet` | 0.10.0 |
| Bield | `youbs-bield` | 0.11.0 |
| Staaash | `youbs-staaash` | 2.2.3 |
| Homepage | `youbs-homepage` | 2.10.0 |
| Widget CPU | `youbs-cpu-widget` | 1.0.0 |
| Accueil (test) | `youbs-accueil` | 0.1.29 |
| Sauvegardes | `youbs-sauvegardes` | 0.1.0 |
| Homelable | `youbs-homelable` | 4.0.0.1 |
| Pocket ID | `youbs-pocket-id` | 3.3.0 |
| PSMQTT | `youbs-psmqtt` | 2.6.1.8 |

## Ajouter ce store dans Umbrel

Dans umbrelOS : App Store > menu `...` > Community App Stores, puis ajouter :

```
https://github.com/youbs-dev/youbs-umbrel-app-store
```

## Ajouter une application

1. Créer un dossier `youbs-<nom-app>/` (l'ID de l'app doit commencer par `youbs-`).
2. Y placer `umbrel-app.yml` (fiche de l'app) et `docker-compose.yml`.
3. Dans le compose, `app_proxy.environment.APP_HOST` doit valoir `<id-app>_<service>_1` et `APP_PORT` le port interne du conteneur.
4. Stocker les données sous `${APP_DATA_DIR}` et dériver les secrets de `${APP_SEED}`.
5. Épingler les images sur une version précise (pas de `:latest`).

## Applications développées ici

Le code source des apps Lab Inventory et Suivi de prix se trouve dans `src/lab-inventory/` et `src/suivi-prix/`. À chaque modification
sur `main`, le workflow `Image lab-inventory` construit l'image `ghcr.io/youbs-dev/lab-inventory`
avec le tag de la version indiquée dans `youbs-lab-inventory/umbrel-app.yml`. Pour publier une nouvelle
version : modifier le code, augmenter `version` dans `umbrel-app.yml` et le tag de l'image dans `docker-compose.yml`.

Suivi de prix suit le même principe : le workflow `Image suivi-prix` construit `ghcr.io/youbs-dev/suivi-prix`
avec le tag de la version indiquée dans `youbs-suivi-prix/umbrel-app.yml`.
