"""Sauvegarde quotidienne des applications d'Umbrel vers le NAS.

Chaque application donne un zip date dans <destination>/<Application>/. Les bases SQLite
sont copiees avec l'API de sauvegarde de SQLite : la copie est coherente meme si
l'application est en train d'ecrire. Les zips de Radarr, Sonarr, Lidarr, Prowlarr, Bambuddy,
Wallos et Pi-hole ont le format de leur propre fonction de restauration.
"""

import html
import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import tomllib
import urllib.error
import urllib.request
import zipfile
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APPS = Path(os.environ.get("DOSSIER_APPS", "/apps"))
RESEAU = Path(os.environ.get("DOSSIER_RESEAU", "/network"))
DONNEES = Path(os.environ.get("DOSSIER_DONNEES", "/data"))
PIHOLE_URL = os.environ.get("PIHOLE_URL", "http://host.docker.internal:8482")
PORT = int(os.environ.get("PORT", "3000"))
CONFIG = DONNEES / "config.toml"
ETAT = DONNEES / "etat.json"
TEMPORAIRE = DONNEES / "tmp"

NOUVEL_ESSAI = 30 * 60  # secondes entre deux essais apres un echec
DEJA_COMPRESSES = {".dump", ".3mf", ".zip", ".gz", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".mp4", ".mkv", ".avi", ".mp3"}


class Echec(Exception):
    """Erreur attendue, dont le message est montre tel quel sur la page."""


# --- Ecriture des zips ---------------------------------------------------------------


def est_sqlite(fichier: Path) -> bool:
    with fichier.open("rb") as f:
        return f.read(16) == b"SQLite format 3\0"


def copier_base(source: Path, cible: Path) -> None:
    """Copie coherente d'une base SQLite, en service ou non."""

    def copier(origine: Path) -> None:
        cible.unlink(missing_ok=True)
        lecture = sqlite3.connect(f"{origine.as_uri()}?mode=ro", uri=True, timeout=30)
        ecriture = sqlite3.connect(cible)
        try:
            lecture.backup(ecriture)
            # Une base en mode WAL le reste dans la copie : on la rend autonome
            ecriture.execute("PRAGMA journal_mode=DELETE")
            resultat = ecriture.execute("PRAGMA quick_check(1)").fetchone()[0]
        finally:
            ecriture.close()
            lecture.close()
        if resultat != "ok":
            raise sqlite3.DatabaseError(resultat)

    try:
        copier(source)
    except sqlite3.Error:
        # Application arretee sans fermer sa base : son journal doit etre rejoue, ce qui est
        # impossible en lecture seule. On le rejoue sur une copie, controlee par quick_check.
        with tempfile.TemporaryDirectory(dir=TEMPORAIRE) as dossier:
            for suffixe in ("", "-wal", "-journal"):
                fichier = Path(f"{source}{suffixe}")
                if fichier.exists():
                    shutil.copyfile(fichier, f"{dossier}/base{suffixe}")
            sqlite3.connect(f"{dossier}/base").execute("SELECT count(*) FROM sqlite_master").connection.close()
            try:
                copier(Path(dossier) / "base")
            except sqlite3.Error as erreur:
                raise Echec(f"base {source.name} illisible ({erreur})") from erreur


def ajouter(archive: zipfile.ZipFile, source: Path, nom: str) -> None:
    """Ajoute un fichier au zip, en passant par une copie coherente pour une base SQLite."""
    if est_sqlite(source):
        copie = TEMPORAIRE / "base.db"
        try:
            copier_base(source, copie)
            archive.write(copie, nom)
        finally:
            copie.unlink(missing_ok=True)
        return
    methode = zipfile.ZIP_STORED if source.suffix.lower() in DEJA_COMPRESSES else zipfile.ZIP_DEFLATED
    archive.write(source, nom, methode)


def ajouter_dossier(archive: zipfile.ZipFile, racine: Path, prefixe: str = "", exclus: tuple = ()) -> None:
    """Ajoute un dossier entier. `exclus` : chemins relatifs a `racine`, avec / comme separateur."""

    def interdit(erreur: OSError):
        if not isinstance(erreur, FileNotFoundError):
            raise erreur

    for courant, dossiers, fichiers in os.walk(racine, onerror=interdit):
        relatif = Path(courant).relative_to(racine)
        dossiers[:] = sorted(d for d in dossiers if (relatif / d).as_posix() not in exclus)
        if not dossiers and not fichiers and prefixe + relatif.as_posix() != ".":
            archive.mkdir((prefixe + relatif.as_posix()).removesuffix("/."))
        for nom in sorted(fichiers):
            chemin = Path(courant) / nom
            if (relatif / nom).as_posix() in exclus or not chemin.is_file() or chemin.is_symlink():
                continue
            # Journaux de SQLite : leur contenu est deja dans la copie de la base
            if re.search(r"-(wal|shm|journal)$", nom) and Path(re.sub(r"-(wal|shm|journal)$", "", str(chemin))).exists():
                continue
            try:
                ajouter(archive, chemin, prefixe + (relatif / nom).as_posix())
            except FileNotFoundError:
                continue  # supprime par l'application pendant la sauvegarde


# --- Une recette par application -------------------------------------------------------


def recette_arr(base: str):
    def sauver(app: Path, archive: zipfile.ZipFile) -> None:
        config = app / "data/config"
        ajouter(archive, config / base, base)
        ajouter(archive, config / "config.xml", "config.xml")

    return sauver


def bambuddy(app: Path, archive: zipfile.ZipFile) -> None:
    racine = app / "data/data"
    ajouter(archive, racine / "bambuddy.db", "bambuddy.db")
    if (racine / ".mfa_encryption_key").is_file():
        ajouter(archive, racine / ".mfa_encryption_key", ".mfa_encryption_key")
    # Memes dossiers que la sauvegarde integree de Bambuddy
    noms = ("archive", "virtual_printer", "plate_calibration", "icons", "projects", "overlay-branding")
    presents = [nom for nom in noms if (racine / nom).is_dir()]
    for nom in presents:
        ajouter_dossier(archive, racine / nom, f"{nom}/")
    manifeste = {
        "format": 1,
        "captured_dirs": presents,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "database": "sqlite",
    }
    archive.writestr("manifest.json", json.dumps(manifeste, indent=2) + "\n")


def jellyfin(app: Path, archive: zipfile.ZipFile) -> None:
    # Images, miniatures et caches : recrees par Jellyfin, et souvent plusieurs Go
    exclus = ("cache", "log", ".cache", "data/transcodes", "data/metadata", "data/trickplay",
              "data/backups", "data/data/SQLiteBackups")
    ajouter_dossier(archive, app / "data/config", "config/", exclus)


def mealie(app: Path, archive: zipfile.ZipFile) -> None:
    ajouter_dossier(archive, app / "data", "", ("backups", ".temp", "mealie.log"))


def moneymatter(app: Path, archive: zipfile.ZipFile) -> None:
    # Base PostgreSQL : l'app MoneyMatter en fait elle-meme une copie toutes les heures
    copie = app / "data/dump/moneymatter.dump"
    try:
        age = time.time() - copie.stat().st_mtime
    except FileNotFoundError:
        raise Echec("copie de la base absente : mettez MoneyMatter à jour en 0.36.3.1 ou plus") from None
    if age > 3 * 3600:
        raise Echec(f"la copie de la base date de {age / 3600:.0f} h : MoneyMatter est-il démarré ?")
    ajouter(archive, copie, "moneymatter.dump")
    ajouter_dossier(archive, app / "data/attachments", "attachments/")


def wallos(app: Path, archive: zipfile.ZipFile) -> None:
    ajouter(archive, app / "data/db/wallos.db", "wallos.db")
    ajouter_dossier(archive, app / "data/logos", "logos/")


def pihole(app: Path, archive: Path) -> None:
    """Export Teleporter de Pi-hole, avec le mot de passe que Pi-hole reserve a sa ligne de commande."""

    def appel(methode: str, chemin: str, sid: str | None = None, corps: dict | None = None) -> bytes:
        entetes = {"content-type": "application/json"}
        if sid:
            entetes["X-FTL-SID"] = sid
        donnees = json.dumps(corps).encode() if corps is not None else None
        requete = urllib.request.Request(PIHOLE_URL + chemin, donnees, entetes, method=methode)
        with urllib.request.urlopen(requete, timeout=120) as reponse:
            return reponse.read()

    try:
        mot_de_passe = (app / "data/pihole/cli_pw").read_text().strip()
    except FileNotFoundError:
        raise Echec("Pi-hole est arrêté, ou son option webserver.api.cli_pw est désactivée") from None
    try:
        session = json.loads(appel("POST", "/api/auth", corps={"password": mot_de_passe}))["session"]
        sid = session.get("sid")
        try:
            archive.write_bytes(appel("GET", "/api/teleporter", sid))
        finally:
            if sid:
                appel("DELETE", "/api/auth", sid)
    except urllib.error.HTTPError as erreur:
        raise Echec(f"Pi-hole refuse l'export (erreur {erreur.code})") from erreur
    except (urllib.error.URLError, TimeoutError) as erreur:
        raise Echec(f"Pi-hole ne répond pas sur {PIHOLE_URL}") from erreur


# Nom du sous-dossier sur le NAS -> (identifiants Umbrel possibles, recette)
APPLICATIONS = {
    "Bambuddy": (("youbs-bambuddy",), bambuddy),
    "Jellyfin": (("jellyfin",), jellyfin),
    "Lidarr": (("youbs-lidarr", "lidarr"), recette_arr("lidarr.db")),
    "Mealie": (("mealie",), mealie),
    "MoneyMatter": (("youbs-moneymatter",), moneymatter),
    "PiHole": (("youbs-pihole",), pihole),
    "Prowlarr": (("youbs-prowlarr", "prowlarr"), recette_arr("prowlarr.db")),
    "Radarr": (("youbs-radarr", "radarr"), recette_arr("radarr.db")),
    "Sonarr": (("youbs-sonarr", "sonarr"), recette_arr("sonarr.db")),
    "Wallos": (("wallos",), wallos),
}


def dossier_app(nom: str) -> Path | None:
    for identifiant in APPLICATIONS[nom][0]:
        if (APPS / identifiant / "umbrel-app.yml").is_file():
            return APPS / identifiant
    return None


# --- Configuration, destination, etat ---------------------------------------------------


def lire_config() -> dict:
    config = tomllib.loads(CONFIG.read_text())
    heure = re.fullmatch(r"([01]?\d|2[0-3]):([0-5]\d)", str(config.get("heure", "03:30")))
    if not heure:
        raise Echec('config.toml : "heure" doit ressembler à "03:30"')
    applications = config.get("applications", {})
    inconnues = set(applications) - set(APPLICATIONS)
    if inconnues:
        raise Echec(f"config.toml : application inconnue : {', '.join(sorted(inconnues))}")
    garder = {nom: applications.get(nom, {}).get("garder", config.get("garder", 7)) for nom in APPLICATIONS}
    if any(type(n) is not int or n < 1 for n in garder.values()):
        raise Echec('config.toml : "garder" doit être un nombre entier, 1 au minimum')
    return {
        "heure": (int(heure[1]), int(heure[2])),
        "dossier": str(config.get("dossier", "")).strip(),
        "garder": garder,
        "actives": [nom for nom in APPLICATIONS if applications.get(nom, {}).get("actif", True)],
    }


def trouver_destination(voulu: str) -> Path:
    """Dossier du NAS ou ecrire. Il doit etre dans un partage monte : sinon on remplirait le disque d'Umbrel."""
    if voulu:
        relatif = re.sub(r"^/?network/", "", voulu, flags=re.IGNORECASE).strip("/")
        dossier = RESEAU / relatif
        if ".." in Path(relatif).parts:
            raise Echec("config.toml : dossier refusé")
        montes = [p for p in (dossier, *dossier.parents) if RESEAU in p.parents and os.path.ismount(p)]
        if not montes:
            raise Echec(f"le partage du NAS n'est pas connecté ({voulu})")
        if not dossier.is_dir():
            raise Echec(f"dossier introuvable sur le NAS : {voulu}")
        return dossier
    partages = [p for p in sorted(RESEAU.glob("*/*")) if os.path.ismount(p)]
    if not partages:
        raise Echec("aucun partage du NAS connecté : ajoutez-le dans l'app Fichiers d'Umbrel, partie Réseau")
    trouves = []
    for partage in partages:
        candidats = [partage / c for c in ("Backup/Appli", "Appli", "Storage/Backup/Appli")]
        trouves += [c for c in ([partage] if partage.name == "Appli" else candidats) if c.is_dir()]
    if not trouves:
        noms = ", ".join(str(p.relative_to(RESEAU)) for p in partages)
        raise Echec(f"pas de dossier Backup/Appli dans les partages connectés ({noms}) : indiquez-le dans config.toml")
    # Un meme dossier peut etre visible par plusieurs partages ; deux dossiers differents, non
    if len({(d.stat().st_mtime_ns, tuple(sorted(os.listdir(d)))) for d in trouves}) > 1:
        noms = ", ".join(f"/Network/{d.relative_to(RESEAU)}" for d in trouves)
        raise Echec(f"plusieurs dossiers possibles, indiquez le bon dans config.toml : {noms}")
    return trouves[0]


verrou = threading.Lock()
reveil = threading.Event()
etat = {"apps": {}, "destination": None, "erreur": None, "en_cours": None}


def noter(**valeurs) -> None:
    with verrou:
        etat.update(valeurs)
        temporaire = ETAT.with_suffix(".part")
        temporaire.write_text(json.dumps({"apps": etat["apps"]}, indent=2))
        temporaire.replace(ETAT)


# --- Sauvegarde ----------------------------------------------------------------------


def sauvegarder(nom: str, app: Path, destination: Path, garder: int) -> dict:
    dossier = destination / nom
    dossier.mkdir(exist_ok=True)
    motif = re.compile(rf"{nom}_auto_\d{{4}}-\d\d-\d\d_\d\d-\d\d-\d\d\.zip")
    for reste in dossier.glob(f".{nom}_auto_*.part"):
        reste.unlink()
    fichier = dossier / f"{nom}_auto_{datetime.now():%Y-%m-%d_%H-%M-%S}.zip"
    partiel = dossier / f".{fichier.name}.part"
    recette = APPLICATIONS[nom][1]
    try:
        if recette is pihole:
            recette(app, partiel)
        else:
            with zipfile.ZipFile(partiel, "w", zipfile.ZIP_DEFLATED, strict_timestamps=False) as archive:
                recette(app, archive)
        # Relecture complete depuis le NAS avant de donner son nom definitif au fichier
        with zipfile.ZipFile(partiel) as archive:
            abime = archive.testzip()
            if abime or not archive.namelist():
                raise Echec(f"zip abîmé sur le NAS ({abime or 'vide'})")
        partiel.rename(fichier)
    except BaseException:
        try:
            partiel.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    # Seulement les fichiers crees par cette app : les sauvegardes faites a la main restent
    anciens = sorted(f for f in dossier.iterdir() if motif.fullmatch(f.name))[:-garder]
    for ancien in anciens:
        ancien.unlink()
    return {"fichier": fichier.name, "taille": fichier.stat().st_size}


def passage(tout: bool) -> None:
    """Sauvegarde les applications dont c'est l'heure, ou toutes si `tout`."""
    try:
        config = lire_config()
    except (Echec, tomllib.TOMLDecodeError, OSError) as erreur:
        return noter(erreur=str(erreur))
    maintenant = datetime.now()
    echeance = maintenant.replace(hour=config["heure"][0], minute=config["heure"][1], second=0, microsecond=0)
    if echeance > maintenant:
        echeance -= timedelta(days=1)
    installees = {nom: app for nom in config["actives"] if (app := dossier_app(nom))}
    a_faire = []
    for nom in installees:
        suivi = etat["apps"].get(nom, {})
        en_retard = suivi.get("reussite", 0) < echeance.timestamp()
        recent = suivi.get("erreur") and time.time() - suivi.get("essai", 0) < NOUVEL_ESSAI
        if tout or (en_retard and not recent):
            a_faire.append(nom)
    noter(installees=list(installees), heure="{:02d}:{:02d}".format(*config["heure"]))
    try:
        destination = trouver_destination(config["dossier"])
        noter(erreur=None, destination=f"/Network/{destination.relative_to(RESEAU)}")
    except (Echec, OSError) as erreur:
        if etat["erreur"] != str(erreur):
            print(f"Destination : {erreur}")
        return noter(erreur=str(erreur), destination=None)

    for nom in a_faire:
        noter(en_cours=nom)
        debut = time.time()
        suivi = {**etat["apps"].get(nom, {}), "essai": debut}
        try:
            suivi.update(sauvegarder(nom, installees[nom], destination, config["garder"][nom]))
            suivi.update(reussite=debut, duree=time.time() - debut, erreur=None)
            print(f"{nom} : {suivi['fichier']} ({suivi['taille']} octets, {suivi['duree']:.0f} s)")
        except Exception as erreur:  # une application en echec ne doit pas empecher les autres
            suivi["erreur"] = str(erreur) if isinstance(erreur, Echec) else f"{type(erreur).__name__} : {erreur}"
            print(f"{nom} : ÉCHEC, {suivi['erreur']}")
        noter(apps={**etat["apps"], nom: suivi}, en_cours=None)


def boucle() -> None:
    tout = False
    while True:
        try:
            passage(tout)
        except Exception as erreur:
            print(f"Erreur inattendue : {type(erreur).__name__} : {erreur}")
            etat.update(erreur=f"{type(erreur).__name__} : {erreur}", en_cours=None)
        tout = reveil.wait(60)
        reveil.clear()


# --- Page web ------------------------------------------------------------------------

STYLE = """
:root{color-scheme:light dark;--f:#f4f6fa;--c:#fff;--t:#1b2540;--g:#5d6780;--b:#dfe4ee;--a:#2f6fde;--ok:#1f8a55;--ko:#c0392b}
@media(prefers-color-scheme:dark){:root{--f:#121828;--c:#1b2540;--t:#e8ecf5;--g:#9aa5bf;--b:#2c3857;--a:#6ea8fe;--ok:#4cc88a;--ko:#ff8a7a}}
*{box-sizing:border-box}body{margin:0;background:var(--f);color:var(--t);font:16px/1.5 system-ui,sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px}header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
h1{font-size:26px;margin:0}p{color:var(--g);margin:6px 0 20px;overflow-wrap:anywhere}
button{font:inherit;font-weight:600;padding:10px 18px;border:0;border-radius:10px;background:var(--a);color:var(--f);cursor:pointer}button:disabled{opacity:.5;cursor:default}
ul{list-style:none;margin:0;padding:0;background:var(--c);border:1px solid var(--b);border-radius:14px}
li{padding:14px 18px;border-top:1px solid var(--b)}li:first-child{border:0}
.l{display:flex;justify-content:space-between;gap:12px}.n{font-weight:600}.d{color:var(--g);font-size:14px;overflow-wrap:anywhere}
.ok{color:var(--ok)}.ko{color:var(--ko)}.alerte{border:1px solid var(--ko);border-radius:12px;padding:12px 16px;color:var(--ko);margin-bottom:20px}
"""


def taille(octets: float) -> str:
    for unite in ("o", "Ko", "Mo", "Go"):
        if octets < 1000 or unite == "Go":
            return f"{octets:.0f} {unite}" if unite in ("o", "Ko") else f"{octets:.1f} {unite}".replace(".", ",")
        octets /= 1000


def page() -> str:
    with verrou:
        vue = json.loads(json.dumps(etat))
    lignes = []
    for nom in vue.get("installees", []):
        suivi = vue["apps"].get(nom, {})
        if vue["en_cours"] == nom:
            statut = "<span>en cours…</span>"
        elif suivi.get("erreur"):
            statut = '<span class="ko">échec</span>'
        elif suivi.get("reussite"):
            statut = '<span class="ok">sauvegardée</span>'
        else:
            statut = "<span>en attente</span>"
        details = []
        if suivi.get("reussite"):
            quand = datetime.fromtimestamp(suivi["reussite"])
            details.append(f"Dernière réussite le {quand:%d/%m/%Y à %H:%M} · {taille(suivi['taille'])} · {html.escape(suivi['fichier'])}")
        if suivi.get("erreur"):
            details.append(f'<span class="ko">{html.escape(suivi["erreur"])}</span>')
        lignes.append(
            f'<li><div class="l"><span class="n">{nom}</span>{statut}</div>'
            + "".join(f'<div class="d">{d}</div>' for d in details) + "</li>"
        )
    alerte = f'<div class="alerte">{html.escape(vue["erreur"])}</div>' if vue["erreur"] else ""
    resume = f"Chaque jour à {vue.get('heure', '…')}" + (f", dans {html.escape(vue['destination'])}" if vue["destination"] else "")
    bloque = " disabled" if vue["en_cours"] else ""
    liste = f"<ul>{''.join(lignes)}</ul>" if lignes else "<p>Aucune application à sauvegarder n'est installée.</p>"
    return (
        '<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
        f'<meta http-equiv="refresh" content="{3 if vue["en_cours"] else 30}"><title>Sauvegardes</title><style>{STYLE}</style>'
        f'<main><header><h1>Sauvegardes</h1><form method="post" action="/lancer"><button{bloque}>Tout sauvegarder</button></form></header>'
        f"<p>{resume}</p>{alerte}{liste}</main></html>"
    )


class Page(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/":
            return self.send_error(404)
        corps = page().encode()
        self.send_response(200)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(corps)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(corps)

    def do_POST(self):
        # Refuse un envoi declenche par un autre site
        if self.path != "/lancer" or self.headers.get("sec-fetch-site", "same-origin") != "same-origin":
            return self.send_error(403)
        if not etat["en_cours"]:
            reveil.set()
            time.sleep(0.5)  # le temps que la page affiche "en cours"
        self.send_response(303)
        self.send_header("location", "/")
        self.end_headers()

    def log_message(self, *_):
        pass


def main() -> None:
    shutil.rmtree(TEMPORAIRE, ignore_errors=True)
    TEMPORAIRE.mkdir(parents=True)
    if not CONFIG.exists():
        shutil.copyfile(Path(__file__).with_name("config-defaut.toml"), CONFIG)
        os.chown(CONFIG, 1000, 1000)
    try:
        etat["apps"] = json.loads(ETAT.read_text())["apps"]
    except (OSError, ValueError, KeyError):
        pass
    threading.Thread(target=boucle, daemon=True).start()
    print(f"Sauvegardes : page sur le port {PORT}")
    ThreadingHTTPServer(("", PORT), Page).serve_forever()


if __name__ == "__main__":
    main()
