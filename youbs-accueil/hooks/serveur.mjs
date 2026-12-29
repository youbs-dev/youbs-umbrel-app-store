// Accueil : page d'accueil de la maison, une seule page a quatre onglets, sans mot de passe.
// Ce dossier hooks/ est recopie par Umbrel a chaque mise a jour (contrairement a data/) :
// tout le code de l'app est donc ici. Umbrel ne l'execute pas, c'est le conteneur qui le lance.
import {createServer} from 'node:http'
import {copyFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync} from 'node:fs'
import {extname, join, normalize} from 'node:path'
import {load} from './js-yaml.mjs'
import * as sources from './sources.mjs'
import * as debit from './debit.mjs'
import * as medias from './medias.mjs'
import * as fichiers from './fichiers.mjs'

const PORT = Number(process.env.PORT ?? 3000)
const DONNEES = process.env.DATA_DIR ?? '/data'
const ICI = new URL('.', import.meta.url).pathname
const PUBLIC = join(ICI, 'public')
const FICHIER_CONFIG = `${DONNEES}/config.yaml`
const FICHIER_HISTORIQUE = `${DONNEES}/historique.json`
const FICHIER_VUES = `${DONNEES}/alertes-vues.json`

// ---------- Alertes marquees « vues » ----------
// Une alerte vue est masquee du bandeau tant que son texte ne change pas : les compteurs
// (secteurs, nombre de mises a jour...) font partie du texte, donc une aggravation la fait
// revenir. Une alerte vue qui disparait plus d'une heure est oubliee.
let vues = {}
try {
	vues = JSON.parse(readFileSync(FICHIER_VUES, 'utf8'))
} catch {}
function sauverVues() {
	try {
		writeFileSync(`${FICHIER_VUES}.tmp`, JSON.stringify(vues))
		renameSync(`${FICHIER_VUES}.tmp`, FICHIER_VUES)
	} catch (erreur) {
		console.error(`Alertes vues non enregistrées : ${erreur.message}`)
	}
}
function marquerVues(textes, vu) {
	for (const texte of textes) {
		if (vu) vues[texte] = {depuis: Date.now(), presente: Date.now()}
		else delete vues[texte]
	}
	sauverVues()
}
function lireCorps(requete) {
	return new Promise((resoudre) => {
		let corps = ''
		requete.on('data', (morceau) => {
			if (corps.length < 100_000) corps += morceau
		})
		requete.on('end', () => {
			try {
				resoudre(JSON.parse(corps || '{}'))
			} catch {
				resoudre({})
			}
		})
	})
}

// ---------- Configuration, relue a chaud ----------

// Ecrit la configuration de depart si elle manque. Sans droit d'ecriture (dossier pas encore
// prepare par le service smart), l'app demarre quand meme avec la config par defaut et reessaie.
function ecrireConfigDepart() {
	if (existsSync(FICHIER_CONFIG)) return true
	try {
		copyFileSync(join(ICI, 'config-defaut.yaml'), FICHIER_CONFIG)
		console.log(`Configuration de départ écrite dans ${FICHIER_CONFIG}`)
		return true
	} catch (erreur) {
		console.error(`config.yaml non écrit (${erreur.message}) : configuration par défaut utilisée`)
		return false
	}
}
ecrireConfigDepart()

let config = {}
let configDate = 0
let configErreur = null
function chargerConfig() {
	if (!ecrireConfigDepart()) {
		if (!configDate) config = load(readFileSync(join(ICI, 'config-defaut.yaml'), 'utf8'))
		configErreur = 'config.yaml ne peut pas être écrit dans le dossier data (voir le journal de l\'app)'
		return
	}
	try {
		const date = statSync(FICHIER_CONFIG).mtimeMs
		if (date === configDate) return
		config = load(readFileSync(FICHIER_CONFIG, 'utf8')) ?? {}
		configDate = date
		configErreur = null
		console.log('Configuration chargée')
	} catch (erreur) {
		configErreur = `config.yaml illisible : ${erreur.message}`
		console.error(configErreur)
	}
}
chargerConfig()

const infra = () => config.infrastructure ?? {}
const seuils = () => ({temperature_cpu: 80, disque_plein: 85, memoire_pleine: 90, ...infra().seuils})

// ---------- Collecte ----------

const cartes = {umbrel: null, zimaos: null, homeassistant: null, pihole: null}
let services = {umbrel: null, zimaos: null, erreur: null}

async function collecter() {
	chargerConfig()
	const i = infra()
	const s = seuils()
	debit.planifier(i.debit_internet)
	cartes.umbrel = sources.umbrel(i.umbrel ?? {}, s)
	const [zima, ha, ph, kuma] = await Promise.all([
		i.zimaos ? sources.zimaos(i.zimaos, s) : null,
		i.homeassistant ? sources.homeassistant(i.homeassistant) : null,
		i.pihole ? sources.pihole(i.pihole) : null,
		i.uptime_kuma
			? sources.uptimeKuma(i.uptime_kuma, i.zimaos?.lien ?? i.zimaos?.glances).catch((erreur) => ({erreur: erreur.message}))
			: null,
	])
	cartes.zimaos = zima
	cartes.homeassistant = ha
	cartes.pihole = ph
	services = kuma?.erreur
		? {umbrel: null, zimaos: null, erreur: `Uptime Kuma injoignable : ${kuma.erreur}`}
		: {umbrel: kuma?.umbrel ?? null, zimaos: kuma?.zimaos ?? null, erreur: null}
}

// ---------- Historique : un point par minute, garde N heures ----------

let historique = []
try {
	historique = JSON.parse(readFileSync(FICHIER_HISTORIQUE, 'utf8'))
} catch {}

function echantillonner() {
	const point = {t: Date.now()}
	for (const [cle, carte] of Object.entries(cartes)) {
		if (!carte?.mesures) continue
		const m = carte.mesures
		point[cle] = {cpu: m.cpu ?? null, memoire: m.memoire ?? null, temperature: m.temperature ?? null, watts: m.watts ?? null}
		if (cle === 'pihole') point[cle] = {requetes: m.requetes ?? null, pct_bloquees: m.pct_bloquees ?? null}
	}
	const limite = Date.now() - (infra().historique_h ?? 6) * 3600 * 1000
	historique.push(point)
	historique = historique.filter((p) => p.t >= limite)
}

function sauverHistorique() {
	try {
		writeFileSync(`${FICHIER_HISTORIQUE}.tmp`, JSON.stringify(historique))
		renameSync(`${FICHIER_HISTORIQUE}.tmp`, FICHIER_HISTORIQUE)
	} catch (erreur) {
		console.error(`Historique non enregistré : ${erreur.message}`)
	}
}

// ---------- Reponse de l'API ----------

function etatInfra() {
	const listeServices = (cle) => {
		const liste = services[cle]
		if (!liste) return null
		const ordre = {erreur: 0, attention: 1, maintenance: 2, ok: 3}
		return [...liste].sort((a, b) => ordre[a.etat] - ordre[b.etat] || a.nom.localeCompare(b.nom, 'fr'))
	}
	const serveurs = [
		cartes.umbrel && {
			...cartes.umbrel,
			cle: 'umbrel',
			services: listeServices('umbrel'),
			applications: sources.fusionnerApplications(sources.applicationsUmbrel(), services.umbrel),
		},
		cartes.zimaos && {...cartes.zimaos, cle: 'zimaos', services: listeServices('zimaos')},
		cartes.homeassistant && {...cartes.homeassistant, cle: 'homeassistant'},
	].filter(Boolean)
	const reseau = {
		pihole: cartes.pihole,
		debit: infra().debit_internet?.actif === false ? null : debit.resume(infra().debit_internet),
	}

	const alertes = [
		...(configErreur ? [{niveau: 'erreur', texte: configErreur}] : []),
		...(services.erreur ? [{niveau: 'erreur', texte: services.erreur}] : []),
		...serveurs.flatMap((c) => c.alertes),
		...(reseau.pihole?.alertes ?? []),
		...(reseau.debit?.alertes ?? []),
	]
	for (const [cle, liste] of Object.entries(services)) {
		if (!Array.isArray(liste)) continue
		const nomServeur = cartes[cle]?.nom ?? cle
		for (const m of liste)
			if (m.etat === 'erreur') alertes.push({niveau: 'erreur', texte: `${nomServeur} : ${m.nom} ne répond pas`})
	}
	alertes.sort((a, b) => (a.niveau === 'erreur' ? 0 : 1) - (b.niveau === 'erreur' ? 0 : 1))
	// Source (le serveur ou le service) et detail, pour regrouper le bandeau
	const maintenant = Date.now()
	let change = false
	for (const a of alertes) {
		const i = a.texte.indexOf(' : ')
		a.source = i > 0 ? a.texte.slice(0, i) : 'Accueil'
		a.detail = i > 0 ? a.texte.slice(i + 3) : a.texte
		if (vues[a.texte]) {
			a.vue = true
			vues[a.texte].presente = maintenant
		}
	}
	for (const [texte, v] of Object.entries(vues))
		if (maintenant - v.presente > 3600_000) {
			delete vues[texte]
			change = true
		}
	if (change) sauverVues()

	return {
		maj: Date.now(),
		rafraichissement_s: infra().rafraichissement_s ?? 15,
		alertes,
		serveurs,
		reseau,
		liens: {uptime_kuma: infra().uptime_kuma?.lien ?? null},
		historique,
	}
}

// ---------- Serveur HTTP ----------

const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml'}

function envoyerJson(reponse, code, donnees) {
	reponse.writeHead(code, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'})
	reponse.end(JSON.stringify(donnees))
}

function envoyerFichier(reponse, chemin) {
	const fichier = normalize(join(PUBLIC, chemin))
	if (!fichier.startsWith(PUBLIC) || !existsSync(fichier) || !statSync(fichier).isFile()) {
		reponse.writeHead(404)
		return reponse.end('Introuvable')
	}
	reponse.writeHead(200, {'content-type': `${TYPES[extname(fichier)] ?? 'application/octet-stream'}; charset=utf-8`})
	reponse.end(readFileSync(fichier))
}

// ---------- Onglet Medias : collecte toutes les 30 s ----------

let etatMedias = null
let enCollecteMedias = false
async function collecterMedias() {
	if (enCollecteMedias) return
	enCollecteMedias = true
	try {
		etatMedias = await medias.collecter(config.medias ?? {})
	} catch (erreur) {
		console.error(`Médias : ${erreur.message}`)
	} finally {
		enCollecteMedias = false
	}
}

// ---------- Onglet Fichiers maison : collecte a l'ouverture, gardee une minute ----------

let etatFichiers = null
let collecteFichiers = null
function lireFichiers() {
	if (etatFichiers && Date.now() - etatFichiers.maj < 60_000) return etatFichiers
	chargerConfig()
	collecteFichiers ??= fichiers
		.collecter(config.fichiers_maison ?? {}, config.medias ?? {})
		.then((etat) => (etatFichiers = etat))
		.finally(() => (collecteFichiers = null))
	return collecteFichiers
}

createServer(async (requete, reponse) => {
	const {pathname} = new URL(requete.url, 'http://local')
	try {
		// Anciennes adresses par profil (/p/<id>, /api/p/<id>/...) : meme contenu qu'a la racine
		const chemin = pathname.replace(/^\/api\/p\/[^/]+(?=\/)/, '/api')
		if (chemin === '/api/infrastructure') return envoyerJson(reponse, 200, etatInfra())
		if (chemin === '/api/medias') {
			if (!etatMedias) await collecterMedias()
			return envoyerJson(reponse, 200, {...etatMedias, erreur_config: configErreur})
		}
		if (chemin === '/api/fichiers') return envoyerJson(reponse, 200, {...(await lireFichiers()), erreur_config: configErreur})
		if (chemin === '/api/reseau') {
			chargerConfig()
			const {lien, lien_https} = config.homelable ?? {}
			return envoyerJson(reponse, 200, {lien: lien || null, lien_https: lien_https || null, erreur_config: configErreur})
		}
		if ((chemin === '/api/alertes/vues' || chemin === '/api/alertes/revoir') && requete.method === 'POST') {
			const corps = await lireCorps(requete)
			const actives = etatInfra().alertes.map((a) => a.texte)
			const textes = corps.tout ? actives : [String(corps.texte ?? '')].filter((t) => actives.includes(t) || vues[t])
			marquerVues(textes, chemin === '/api/alertes/vues')
			return envoyerJson(reponse, 200, {ok: true})
		}
		if (chemin === '/api/debit/tester' && requete.method === 'POST') {
			debit.tester()
			return envoyerJson(reponse, 202, {lance: true})
		}
		if (chemin.startsWith('/api/')) return envoyerJson(reponse, 404, {erreur: 'Introuvable'})
		if (pathname.startsWith('/p/')) {
			reponse.writeHead(302, {location: '/'})
			return reponse.end()
		}
		if (pathname === '/') return envoyerFichier(reponse, 'index.html')
		return envoyerFichier(reponse, pathname)
	} catch (erreur) {
		console.error(erreur)
		envoyerJson(reponse, 500, {erreur: erreur.message})
	}
}).listen(PORT, () => console.log(`Accueil sur le port ${PORT}`))

// Premiere collecte rapide pour que la charge CPU ait deux mesures a comparer.
setTimeout(collecter, 1000)
let enCollecte = false
setInterval(async () => {
	if (enCollecte) return
	enCollecte = true
	try {
		await collecter()
	} finally {
		enCollecte = false
	}
}, (infra().rafraichissement_s ?? 15) * 1000)
setInterval(echantillonner, 60_000)
setTimeout(collecterMedias, 2000)
setInterval(collecterMedias, 30_000)
setInterval(sauverHistorique, 5 * 60_000)
for (const signal of ['SIGTERM', 'SIGINT'])
	process.on(signal, () => {
		sauverHistorique()
		process.exit(0)
	})
