"""Inventaire de composants électroniques : API + interface web."""
import base64
import json
import logging
import mimetypes
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urljoin

import httpx
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import ai
import extras
import sources
from store import (DATASHEETS_DIR, FIELDS, IMAGE_TYPES, MAX_PHOTO, PHOTOS_DIR, STATIC_DIR, db, delete_photos,
                   get_low_stock_threshold, get_setting, is_public_url, is_remote, load_photo, log_movement,
                   referenced_photos, remember, row_to_dict, save_photo)


def mask_key(key):
    return key[:6] + "…" + key[-4:] if len(key) > 12 else "…" + key[-2:]


def connector_to_dict(row):
    d = dict(row)
    d["enabled"] = bool(d["enabled"])
    d["web_search"] = bool(d["web_search"])
    d["limits"] = bool(ai.PROVIDERS.get(d["provider"], {}).get("limits"))
    d["api_key"] = mask_key(d["api_key"])
    d["provider_label"] = ai.PROVIDERS.get(d["provider"], {}).get("label", d["provider"])
    return d


def connector_label(c):
    return ai.PROVIDERS.get(c["provider"], {}).get("label", c["provider"])


def active_connectors():
    """Connecteurs utilisés pour l'identification, dans l'ordre (le suivant sert de secours)."""
    with db() as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM connectors WHERE enabled=1 ORDER BY id")]
    if not rows and os.environ.get("ANTHROPIC_API_KEY"):
        rows = [{"provider": "claude", "model": ai.PROVIDERS["claude"]["default_model"],
                 "api_key": os.environ["ANTHROPIC_API_KEY"]}]
    return rows


def can_search(c):
    """Le connecteur a-t-il accès à la recherche web (IA compatible et recherche non désactivée) ?"""
    return bool(ai.PROVIDERS.get(c["provider"], {}).get("web_search")) and bool(c.get("web_search", 1))


class Component(BaseModel):
    name: str
    part_number: str | None = None
    manufacturer: str | None = None
    category: str | None = None
    package: str | None = None
    description: str | None = None
    quantity: int = 1
    location: str | None = None
    datasheet_url: str | None = None
    manufacturer_url: str | None = None
    notes: str | None = None
    photos: list[str] = []
    specs: dict = {}

    def db_values(self):
        photos = [p if is_remote(p) else Path(p).name for p in self.photos]
        values = {**self.model_dump(), "photos": json.dumps(photos),
                  "photo": photos[0] if photos else None,
                  "specs": json.dumps(self.specs, ensure_ascii=False)}
        return [values[f] for f in FIELDS]


class IdentifyIn(BaseModel):
    photos: list[str]


class ImageSearchIn(BaseModel):
    name: str | None = None
    part_number: str | None = None
    manufacturer: str | None = None
    package: str | None = None
    category: str | None = None
    use_ai: bool = False


class UrlIn(BaseModel):
    url: str


class Settings(BaseModel):
    low_stock_threshold: int | None = None
    mouser_api_key: str | None = None  # "" pour supprimer la clé


class ConnectorIn(BaseModel):
    provider: str
    model: str | None = None
    api_key: str
    web_search: bool = True
    max_tokens: int | None = Field(None, ge=500, le=32000)


class ConnectorPatch(BaseModel):
    enabled: bool


logger = logging.getLogger("uvicorn.error")

app = FastAPI(title="Lab Inventory")


@app.get("/api/settings")
def read_settings():
    connectors = active_connectors()
    mouser_key = get_setting("mouser_api_key")
    return {"ai_ready": bool(connectors),
            "ai_web_search": any(can_search(c) for c in connectors),
            "api_key_from_env": bool(os.environ.get("ANTHROPIC_API_KEY")),
            "mouser_key": mask_key(mouser_key) if mouser_key else None,
            "low_stock_threshold": get_low_stock_threshold()}


@app.put("/api/settings")
def write_settings(s: Settings):
    with db() as conn:
        if s.low_stock_threshold is not None:
            conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('low_stock_threshold', ?)",
                         (str(max(0, s.low_stock_threshold)),))
        if s.mouser_api_key is not None:
            key = s.mouser_api_key.strip()
            if key:
                try:  # vérifie la clé avant de l'enregistrer
                    sources.mouser_search("NE555", key, records=1)
                except Exception as e:
                    raise HTTPException(400, f"Clé Mouser refusée : {e}")
                conn.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('mouser_api_key', ?)", (key,))
            else:
                conn.execute("DELETE FROM settings WHERE key='mouser_api_key'")
    return read_settings()


class CategoryIn(BaseModel):
    name: str


def category_names():
    with db() as conn:
        return [r["name"] for r in conn.execute("SELECT name FROM categories ORDER BY name COLLATE NOCASE")]


def clean_category_name(name: str) -> str:
    name = " ".join(name.split())
    if not name:
        raise HTTPException(400, "Le nom de la catégorie est vide.")
    if name.lower() == "sans catégorie":
        raise HTTPException(400, "« Sans catégorie » est réservé aux composants sans catégorie.")
    return name


@app.get("/api/categories")
def list_categories():
    """Catégories avec le nombre de composants de chacune."""
    with db() as conn:
        rows = conn.execute(
            "SELECT c.id, c.name, COUNT(p.id) AS count FROM categories c "
            "LEFT JOIN components p ON p.category = c.name COLLATE NOCASE "
            "GROUP BY c.id ORDER BY c.name COLLATE NOCASE").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/categories")
def create_category(c: CategoryIn):
    name = clean_category_name(c.name)
    with db() as conn:
        try:
            conn.execute("INSERT INTO categories (name) VALUES (?)", (name,))
        except sqlite3.IntegrityError:
            raise HTTPException(409, f"La catégorie « {name} » existe déjà.")
    return list_categories()


@app.put("/api/categories/{cat_id}")
def rename_category(cat_id: int, c: CategoryIn):
    """Renomme la catégorie et met à jour les composants qui l'utilisent."""
    name = clean_category_name(c.name)
    with db() as conn:
        row = conn.execute("SELECT name FROM categories WHERE id=?", (cat_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Catégorie introuvable")
        try:
            conn.execute("UPDATE categories SET name=? WHERE id=?", (name, cat_id))
        except sqlite3.IntegrityError:
            raise HTTPException(409, f"La catégorie « {name} » existe déjà.")
        conn.execute("UPDATE components SET category=? WHERE category=? COLLATE NOCASE", (name, row["name"]))
    return list_categories()


@app.delete("/api/categories/{cat_id}")
def delete_category(cat_id: int):
    """Supprime la catégorie ; ses composants passent en « Sans catégorie »."""
    with db() as conn:
        row = conn.execute("SELECT name FROM categories WHERE id=?", (cat_id,)).fetchone()
        if row:
            conn.execute("UPDATE components SET category=NULL WHERE category=? COLLATE NOCASE", (row["name"],))
            conn.execute("DELETE FROM categories WHERE id=?", (cat_id,))
    return list_categories()


@app.get("/api/providers")
def list_providers():
    return [{"id": k, **v} for k, v in ai.PROVIDERS.items()]


@app.get("/api/connectors")
def list_connectors():
    with db() as conn:
        return [connector_to_dict(r) for r in conn.execute("SELECT * FROM connectors ORDER BY id")]


@app.post("/api/connectors")
def create_connector(c: ConnectorIn):
    if c.provider not in ai.PROVIDERS:
        raise HTTPException(400, "Fournisseur d'IA inconnu.")
    if not c.api_key.strip():
        raise HTTPException(400, "Clé API manquante.")
    model = (c.model or "").strip() or ai.PROVIDERS[c.provider]["default_model"]
    with db() as conn:
        limits = ai.PROVIDERS[c.provider].get("limits")
        conn.execute("INSERT INTO connectors (provider, model, api_key, web_search, max_tokens) VALUES (?, ?, ?, ?, ?)",
                     (c.provider, model, c.api_key.strip(), int(c.web_search) if limits else 1,
                      (c.max_tokens or ai.DEFAULT_MAX_TOKENS) if limits else None))
    return list_connectors()


@app.patch("/api/connectors/{cid}")
def update_connector(cid: int, p: ConnectorPatch):
    with db() as conn:
        if not conn.execute("UPDATE connectors SET enabled=? WHERE id=?", (int(p.enabled), cid)).rowcount:
            raise HTTPException(404, "Connecteur introuvable")
    return list_connectors()


@app.delete("/api/connectors/{cid}")
def delete_connector(cid: int):
    with db() as conn:
        conn.execute("DELETE FROM connectors WHERE id=?", (cid,))
    return list_connectors()


@app.get("/api/stats")
def stats():
    """Chiffres du tableau de bord."""
    threshold = get_low_stock_threshold()
    with db() as conn:
        totals = conn.execute(
            "SELECT COUNT(*) AS refs, COALESCE(SUM(quantity), 0) AS pieces, "
            "COUNT(DISTINCT NULLIF(location, '')) AS locations, "
            "SUM(CASE WHEN COALESCE(datasheet_url, '') = '' THEN 1 ELSE 0 END) AS no_datasheet "
            "FROM components").fetchone()
        by_category = conn.execute(
            "SELECT COALESCE(NULLIF(category, ''), 'Sans catégorie') AS category, "
            "COUNT(*) AS refs, SUM(quantity) AS pieces FROM components "
            "GROUP BY 1 ORDER BY refs DESC, category").fetchall()
        low_stock = conn.execute(
            "SELECT * FROM components WHERE quantity <= ? ORDER BY quantity, name LIMIT 10",
            (threshold,)).fetchall()
        low_stock_count = conn.execute(
            "SELECT COUNT(*) FROM components WHERE quantity <= ?", (threshold,)).fetchone()[0]
        recent = conn.execute(
            "SELECT * FROM components ORDER BY created_at DESC, id DESC LIMIT 5").fetchall()
    return {**dict(totals),
            "no_datasheet": totals["no_datasheet"] or 0,
            "low_stock_threshold": threshold,
            "low_stock_count": low_stock_count,
            "by_category": [dict(r) for r in by_category],
            "low_stock": [row_to_dict(r) for r in low_stock],
            "recent": [row_to_dict(r) for r in recent]}


@app.post("/api/photos")
async def upload_photos(photos: list[UploadFile] = File(...)):
    """Enregistre une ou plusieurs photos ; elles seront rattachées au composant à l'enregistrement."""
    names = []
    for photo in photos:
        data = await photo.read()
        if len(data) > MAX_PHOTO:
            raise HTTPException(413, "Photo trop lourde (5 Mo max).")
        names.append(save_photo(data, photo.content_type))
    return {"photos": names}


@app.post("/api/identify")
async def identify(body: IdentifyIn):
    """Renvoie une fiche pré-remplie par l'IA à partir des photos déjà envoyées (non encore sauvegardée)."""
    connectors = active_connectors()
    if not connectors:
        raise HTTPException(400, "Aucune IA configurée : ajoutez un connecteur dans les Paramètres.")
    local = [p for p in body.photos if not is_remote(p)]
    if not local:
        raise HTTPException(400, "Aucune photo prise avec l'appareil à analyser.")
    images = [load_photo(p) for p in local[:5]]
    errors = []
    for c in connectors:  # en cas d'échec, on essaie le connecteur actif suivant
        try:
            result = await run_in_threadpool(ai.identify, images, c["provider"], c["model"], c["api_key"],
                                             category_names(), bool(c.get("web_search", 1)), c.get("max_tokens"))
        except Exception as e:
            errors.append(f"{connector_label(c)} : {e}")
            # La réponse reste un 200 : sans cette ligne, l'échec n'apparaît pas dans les journaux du conteneur.
            logger.warning("Identification impossible avec %s (%s) : %s", connector_label(c), c["model"], e)
            continue
        no_search = ", sans recherche web" if result.pop("no_web_search", False) else ""
        cost = result.pop("cost_usd", None)
        cost = f", {cost:.4f} $".replace(".", ",") if cost is not None else ""
        result["ai_provider"] = f"{connector_label(c)} ({c['model']}{no_search}{cost})"
        return result
    return {"error": " / ".join(errors)}


def download_image(url: str, min_size: int = 3000):
    """Télécharge une image proposée ; renvoie le nom du fichier enregistré, ou None si ce n'est pas une image valable."""
    try:
        with httpx.Client(timeout=15, headers={"User-Agent": sources.UA}) as client:
            for _ in range(4):  # redirections suivies à la main pour vérifier chaque adresse
                if not is_public_url(url):
                    return None
                with client.stream("GET", url) as r:
                    if r.is_redirect:
                        url = urljoin(url, r.headers.get("location", ""))
                        continue
                    media_type = r.headers.get("content-type", "").split(";")[0].strip().lower()
                    if r.status_code != 200 or media_type not in IMAGE_TYPES:
                        return None
                    data = b""
                    for chunk in r.iter_bytes():
                        data += chunk
                        if len(data) > MAX_PHOTO:
                            return None
                    if len(data) < min_size:  # icônes, pixels de suivi…
                        return None
                    return save_photo(data, media_type)
    except httpx.HTTPError:
        return None
    return None


def save_data_url(url: str):
    """Image collée sous forme « data:image/…;base64,… » (miniatures copiées depuis Google Images)."""
    try:
        header, payload = url.split(",", 1)
        media_type = header[5:].split(";")[0].lower()
        if media_type not in IMAGE_TYPES or ";base64" not in header:
            return None
        data = base64.b64decode(payload, validate=False)
    except ValueError:
        return None
    return save_photo(data, media_type) if 500 < len(data) <= MAX_PHOTO else None


@app.post("/api/photos/from-url")
async def photo_from_url(body: UrlIn):
    """Importe une image à partir de son adresse (copiée depuis Google Images, un site fabricant…)."""
    url = body.url.strip()
    photo = save_data_url(url) if url.startswith("data:") else await run_in_threadpool(download_image, url, 500)
    if not photo:
        raise HTTPException(400, "Impossible de récupérer une image à cette adresse. Copiez l'adresse de l'image "
                                 "elle-même (appui long sur l'image, « Copier l'adresse de l'image »).")
    return {"photo": photo}


def mouser_key():
    return get_setting("mouser_api_key")


@app.post("/api/mouser/lookup")
async def mouser_lookup(body: ImageSearchIn):
    """Informations Mouser pour compléter une fiche : référence exacte, fabricant, datasheet, description."""
    key = mouser_key()
    if not key:
        raise HTTPException(400, "Ajoutez une clé API Mouser dans les Paramètres.")
    if not (body.part_number or body.name):
        raise HTTPException(400, "Indiquez au moins le nom ou la référence du composant.")
    try:
        p = await run_in_threadpool(sources.mouser_best_part, body.part_number, body.name, key)
    except Exception as e:
        raise HTTPException(502, f"Mouser : {e}")
    if not p:
        raise HTTPException(404, "Aucun produit correspondant chez Mouser.")
    return {"part_number": p.get("ManufacturerPartNumber"), "manufacturer": p.get("Manufacturer"),
            "datasheet_url": p.get("DataSheetUrl") or None, "description": p.get("Description"),
            "product_url": p.get("ProductDetailUrl"), "image": p.get("ImagePath")}


def fetch_candidates(candidates, source, keep_remote=False):
    """Copie localement les images proposées ; celles que le site refuse de servir restent en lien si keep_remote."""
    urls = list(dict.fromkeys(c["url"] for c in candidates))[:10]
    info = {c["url"]: c for c in candidates}
    with ThreadPoolExecutor(max_workers=6) as pool:
        files = list(pool.map(lambda u: download_image(u, 1000), urls))
    images = []
    for u, f in zip(urls, files):
        if f or keep_remote:
            images.append({"photo": f or u, "url": u, "page": info[u].get("page"),
                           "title": info[u].get("title"), "source": source})
    return images


@app.post("/api/image-suggestions")
async def image_suggestions(body: ImageSearchIn):
    """Cherche des photos du composant : Mouser (clé gratuite), Wikimedia Commons, et l'IA si demandé."""
    query = (body.part_number or body.name or "").strip()
    if not query:
        raise HTTPException(400, "Indiquez au moins le nom ou la référence du composant.")
    images, notes = [], []

    def run(label, finder, keep_remote=False):
        try:
            found = finder()
        except Exception as e:
            notes.append(f"{label} : erreur ({e})")
            return
        got = fetch_candidates(found, label, keep_remote) if found else []
        images.extend(got)
        notes.append(f"{label} : {len(got)} image(s)")

    key = mouser_key()
    if key:
        # Mouser bloque souvent les téléchargements depuis un serveur : on garde alors le lien, affiché par le navigateur.
        await run_in_threadpool(run, "Mouser", lambda: sources.mouser_images(body.part_number, body.name, key), True)
    else:
        notes.append("Mouser : clé non configurée")

    def wiki():
        found = sources.wikimedia_images(query)
        if not found and body.name and body.name != query:
            found = sources.wikimedia_images(body.name)
        return found
    await run_in_threadpool(run, "Wikimedia", wiki)

    if body.use_ai:
        desc = "\n".join(f"- {label} : {value}" for label, value in [
            ("Nom", body.name), ("Référence", body.part_number), ("Fabricant", body.manufacturer),
            ("Boîtier", body.package), ("Catégorie", body.category)] if value)
        connectors = [c for c in active_connectors() if can_search(c)]
        if not connectors:
            notes.append("IA : aucune IA avec recherche web active")
        for c in connectors:  # premier connecteur qui répond ; les suivants servent de secours
            before = len(images)
            await run_in_threadpool(run, connector_label(c),
                                    lambda c=c: ai.find_images(desc, c["provider"], c["model"], c["api_key"],
                                                                c.get("max_tokens")))
            if len(images) > before:
                break
    return {"images": images, "notes": notes}


@app.get("/api/components")
def list_components(q: str = "", category: str = "", location: str = "", low_stock: bool = False):
    sql = "SELECT * FROM components WHERE 1=1"
    args = []
    if q:
        sql += " AND (name LIKE ? OR part_number LIKE ? OR manufacturer LIKE ? OR description LIKE ? OR location LIKE ?)"
        args += [f"%{q}%"] * 5
    if category == "Sans catégorie":
        sql += " AND COALESCE(category, '') = ''"
    elif category:
        sql += " AND category = ?"
        args.append(category)
    if location == "Sans emplacement":
        sql += " AND COALESCE(location, '') = ''"
    elif location:
        sql += " AND location = ? COLLATE NOCASE"
        args.append(location)
    if low_stock:
        sql += " AND quantity <= ?"
        args.append(get_low_stock_threshold())
    sql += " ORDER BY updated_at DESC"
    with db() as conn:
        return [row_to_dict(r) for r in conn.execute(sql, args)]


@app.get("/api/components/{cid}")
def get_component(cid: int):
    with db() as conn:
        row = conn.execute("SELECT * FROM components WHERE id=?", (cid,)).fetchone()
    if not row:
        raise HTTPException(404, "Composant introuvable")
    return row_to_dict(row)


@app.post("/api/components")
def create_component(c: Component):
    with db() as conn:
        cur = conn.execute(
            f"INSERT INTO components ({', '.join(FIELDS)}) VALUES ({', '.join('?' * len(FIELDS))})",
            c.db_values())
        cid = cur.lastrowid
        remember(conn, "categories", c.category)
        remember(conn, "locations", c.location)
        log_movement(conn, cid, c.quantity, c.quantity, "Ajout à l'inventaire")
    return get_component(cid)


@app.put("/api/components/{cid}")
def update_component(cid: int, c: Component):
    old = get_component(cid)
    with db() as conn:
        conn.execute(
            f"UPDATE components SET {', '.join(f + '=?' for f in FIELDS)}, "
            "updated_at=CURRENT_TIMESTAMP WHERE id=?", c.db_values() + [cid])
        remember(conn, "categories", c.category)
        remember(conn, "locations", c.location)
        log_movement(conn, cid, c.quantity - old["quantity"], c.quantity, "Correction dans la fiche")
    delete_photos(set(old["photos"]) - referenced_photos())  # photos retirées de la fiche
    return get_component(cid)


@app.delete("/api/components/{cid}")
def delete_component(cid: int):
    old = get_component(cid)
    with db() as conn:
        conn.execute("DELETE FROM components WHERE id=?", (cid,))
        conn.execute("DELETE FROM movements WHERE component_id=?", (cid,))
        conn.execute("UPDATE project_items SET component_id=NULL WHERE component_id=?", (cid,))
    delete_photos(set(old["photos"]) - referenced_photos())
    if old.get("datasheet_file"):
        (DATASHEETS_DIR / Path(old["datasheet_file"]).name).unlink(missing_ok=True)
    return {"ok": True}


@app.get("/photos/{name}")
def get_photo(name: str):
    path = PHOTOS_DIR / Path(name).name
    if not path.exists():
        raise HTTPException(404)
    return FileResponse(path)


app.include_router(extras.router)

mimetypes.add_type("font/woff2", ".woff2")
mimetypes.add_type("application/manifest+json", ".webmanifest")


class Static(StaticFiles):
    """Fichiers de l'interface ; la page est toujours revalidée pour qu'une mise à jour de l'app soit vue tout de suite."""
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if path in ("", ".", "index.html", "sw.js"):
            response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", Static(directory=STATIC_DIR, html=True), name="static")
