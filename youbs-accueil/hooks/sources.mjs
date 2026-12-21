// Lecture de l'etat de chaque source. Chaque fonction renvoie une carte :
// {etat: 'ok' | 'attention' | 'erreur', mesures: {...}, alertes: [{niveau, texte}], ...}
// Une source injoignable renvoie une carte en erreur au lieu de lever une exception.
import {readFileSync, readdirSync, realpathSync, statfsSync} from 'node:fs'

const HWMON = process.env.HWMON_DIR ?? '/sys/class/hwmon'
const PROC = process.env.PROC_DIR ?? '/proc'
const DONNEES = process.env.DATA_DIR ?? '/data'
// Racine de l'hote montee en lecture seule : sert seulement a lister les disques et
// a lire leur espace libre (statfs). Aucun fichier de l'hote n'est lu.
const HOTE = process.env.HOST_ROOT ?? '/host'
const RAPL = process.env.RAPL_DIR ?? `${HOTE}/sys/devices/virtual/powercap/intel-rapl/intel-rapl:0`
const DELAI_MS = 8000

const lire = (chemin) => readFileSync(chemin, 'utf8').trim()

async function requete(url, options = {}) {
	const reponse = await fetch(url, {...options, signal: AbortSignal.timeout(DELAI_MS)})
	if (!reponse.ok) throw new Error(`${reponse.status} ${reponse.statusText} sur ${new URL(url).pathname}`)
	return reponse
}
const json = async (url, options) => (await requete(url, options)).json()

function essayer(mesure) {
	try {
		return mesure()
	} catch {
		return null
	}
}

// Etat de la carte d'apres ses alertes : la plus grave l'emporte.
function carte(donnees) {
	const alertes = donnees.alertes ?? []
	const etat = alertes.some((a) => a.niveau === 'erreur')
		? 'erreur'
		: alertes.some((a) => a.niveau === 'attention')
			? 'attention'
			: 'ok'
	return {etat, maj: Date.now(), ...donnees, alertes}
}

const enErreur = (nom, erreur, extra = {}) =>
	carte({nom, ...extra, mesures: {}, alertes: [{niveau: 'erreur', texte: `${nom} injoignable : ${erreur.message ?? erreur}`}]})

function seuils(nom, mesures, s) {
	const alertes = []
	if (mesures.temperature != null && mesures.temperature >= s.temperature_cpu)
		alertes.push({niveau: 'attention', texte: `${nom} : processeur à ${Math.round(mesures.temperature)} °C`})
	if (mesures.memoire != null && mesures.memoire >= s.memoire_pleine)
		alertes.push({niveau: 'attention', texte: `${nom} : mémoire utilisée à ${Math.round(mesures.memoire)} %`})
	for (const disque of mesures.disques ?? [])
		if (disque.pct >= s.disque_plein)
			alertes.push({niveau: 'attention', texte: `${nom} : ${disque.nom} rempli à ${Math.round(disque.pct)} %`})
	return alertes
}

// ---------- Umbrel : lu directement sur la machine ----------

function temperatureLocale() {
	for (const puce of readdirSync(HWMON)) {
		const dossier = `${HWMON}/${puce}`
		const nom = essayer(() => lire(`${dossier}/name`))
		if (nom !== 'coretemp' && nom !== 'k10temp') continue
		for (const fichier of readdirSync(dossier)) {
			if (!/^temp\d+_label$/.test(fichier)) continue
			const label = lire(`${dossier}/${fichier}`)
			if (!label.startsWith('Package') && label !== 'Tctl') continue
			return Number(lire(`${dossier}/${fichier.replace('_label', '_input')}`)) / 1000
		}
	}
	return null
}

function tempsCpu() {
	const [user, nice, system, idle, iowait, irq, softirq, steal] = lire(`${PROC}/stat`)
		.split('\n')[0].split(/\s+/).slice(1).map(Number)
	const inactif = idle + iowait
	return {inactif, total: inactif + user + nice + system + irq + softirq + steal}
}

const energie = () => ({uj: Number(lire(`${RAPL}/energy_uj`)), ms: performance.now()})

// Repli sans acces a l'hote : le disque du dossier de donnees, qui est celui des apps.
function disqueDonnees() {
	const d = statfsSync(DONNEES)
	const total = d.blocks * d.bsize
	return [{nom: 'Disque des apps', pct: 100 * (1 - (d.bavail * d.bsize) / total), total_go: total / 1e9}]
}

// Tous les disques physiques montes sur l'hote, externes compris (USB), un par partition.
function disquesHote() {
	const montages = lire(`${HOTE}/proc/1/mounts`).split('\n').map((l) => l.split(' '))
	const vus = new Map()
	for (const [peripherique, point] of montages) {
		if (!/^\/dev\/(sd|nvme|mmcblk|hd|vd|md|mapper\/)/.test(peripherique)) continue
		const chemin = point.replace(/\\040/g, ' ')
		if (/^\/boot/.test(chemin)) continue
		// Une meme partition est souvent montee a plusieurs endroits : on garde le chemin le plus court.
		if (vus.has(peripherique) && vus.get(peripherique).length <= chemin.length) continue
		vus.set(peripherique, chemin)
	}
	const disques = []
	for (const [peripherique, chemin] of vus) {
		const d = statfsSync(`${HOTE}${chemin}`)
		const total = d.blocks * d.bsize
		if (total < 1e9) continue
		const nomPeriph = peripherique.split('/').pop()
		const externe = Boolean(essayer(() => realpathSync(`${HOTE}/sys/class/block/${nomPeriph}`).includes('/usb')))
		disques.push({
			nom: chemin === '/' ? 'Système' : chemin.split('/').pop() || chemin,
			chemin,
			externe,
			pct: 100 * (1 - (d.bavail * d.bsize) / total),
			total_go: total / 1e9,
		})
	}
	if (!disques.length) throw new Error('aucun disque trouvé')
	return disques.sort((a, b) => a.externe - b.externe || b.total_go - a.total_go)
}

let cpuAvant = essayer(tempsCpu)
let energieAvant = essayer(energie)

export function umbrel(config, s) {
	const nom = config.nom ?? 'Umbrel'
	const mesures = {}

	const cpuApres = essayer(tempsCpu)
	if (cpuAvant && cpuApres && cpuApres.total > cpuAvant.total)
		mesures.cpu = 100 * (1 - (cpuApres.inactif - cpuAvant.inactif) / (cpuApres.total - cpuAvant.total))
	cpuAvant = cpuApres

	const energieApres = essayer(energie)
	if (energieAvant && energieApres) {
		let ecart = energieApres.uj - energieAvant.uj
		if (ecart < 0) ecart += Number(essayer(() => lire(`${RAPL}/max_energy_range_uj`)) ?? 0)
		mesures.watts = ecart / 1000 / (energieApres.ms - energieAvant.ms)
	}
	energieAvant = energieApres

	mesures.temperature = essayer(temperatureLocale)

	const memoire = essayer(() => {
		const infos = lire(`${PROC}/meminfo`)
		const ko = (cle) => Number(infos.match(new RegExp(`^${cle}:\\s+(\\d+)`, 'm'))[1])
		return {total: ko('MemTotal') * 1024, libre: ko('MemAvailable') * 1024}
	})
	if (memoire) {
		mesures.memoire = 100 * (1 - memoire.libre / memoire.total)
		mesures.memoire_go = (memoire.total - memoire.libre) / 1e9
		mesures.memoire_total_go = memoire.total / 1e9
	}

	mesures.disques = essayer(disquesHote) ?? essayer(disqueDonnees) ?? []

	const uptime = essayer(() => Number(lire(`${PROC}/uptime`).split(' ')[0]))
	if (uptime != null) mesures.uptime_s = uptime

	return carte({nom, lien: config.lien, mesures, alertes: seuils(nom, mesures, s)})
}

// ---------- ZimaOS : via Glances ----------

export async function zimaos(config, s) {
	const nom = config.nom ?? 'ZimaOS'
	if (!config.glances) return enErreur(nom, 'adresse de Glances absente de la config', {lien: config.lien})
	const base = `${config.glances.replace(/\/$/, '')}/api/${config.api ?? 4}`
	try {
		const [cpu, mem, fs, sensors, uptime, conteneurs] = await Promise.all([
			json(`${base}/cpu`),
			json(`${base}/mem`),
			json(`${base}/fs`),
			json(`${base}/sensors`).catch(() => []),
			json(`${base}/uptime`).catch(() => null),
			json(`${base}/containers`).catch(() => null),
		])
		const temperatures = sensors.filter((c) => c.type === 'temperature_core' && typeof c.value === 'number')
		const mesures = {
			cpu: cpu.total,
			memoire: mem.percent,
			memoire_go: mem.used / 1e9,
			memoire_total_go: mem.total / 1e9,
			temperature: temperatures.length ? Math.max(...temperatures.map((c) => c.value)) : null,
			disques: fs
				.filter((d) => d.size > 1e9)
				.map((d) => ({nom: d.mnt_point, pct: d.percent, total_go: d.size / 1e9})),
		}
		// Glances donne « 12 days, 4:03:11 » : converti en secondes.
		const u = typeof uptime === 'string' ? uptime.match(/(?:(\d+) days?, )?(\d+):(\d+):(\d+)/) : null
		if (u) mesures.uptime_s = Number(u[1] ?? 0) * 86400 + Number(u[2]) * 3600 + Number(u[3]) * 60 + Number(u[4])

		const masques = new Set(config.conteneurs_masques ?? [])
		const liste = Array.isArray(conteneurs) ? conteneurs : (conteneurs?.containers ?? null)
		const services = liste
			?.filter((c) => !masques.has(c.name))
			.map((c) => ({
				nom: c.name,
				etat: /running|healthy/i.test(c.status) ? 'ok' : 'erreur',
				statut: c.status,
				cpu: c.cpu_percent ?? c.cpu?.total ?? null,
				memoire_mo: (c.memory_usage ?? c.memory?.usage ?? 0) / 1e6,
			}))
		const alertes = seuils(nom, mesures, s)
		const STATUTS = {exited: 'arrêté', dead: 'mort', restarting: 'redémarre en boucle', paused: 'en pause', created: 'jamais démarré'}
		for (const service of services ?? []) {
			service.statut = STATUTS[service.statut] ?? service.statut
			if (service.etat === 'erreur') alertes.push({niveau: 'erreur', texte: `${nom} : conteneur ${service.nom} ${service.statut}`})
		}
		return carte({nom, lien: config.lien, mesures, conteneurs: services, alertes})
	} catch (erreur) {
		return enErreur(nom, erreur, {lien: config.lien})
	}
}

// ---------- Home Assistant : API REST ----------

export async function homeassistant(config) {
	const nom = config.nom ?? 'Home Assistant'
	if (!config.url || !config.jeton) return enErreur(nom, 'adresse ou jeton absent de la config', {lien: config.url})
	const base = config.url.replace(/\/$/, '')
	const options = {headers: {authorization: `Bearer ${config.jeton}`}}
	try {
		const [infos, etats] = await Promise.all([json(`${base}/api/config`, options), json(`${base}/api/states`, options)])
		const parId = new Map(etats.map((e) => [e.entity_id, e]))
		const valeur = (id) => {
			const n = Number(parId.get(id)?.state)
			return id && Number.isFinite(n) ? n : null
		}
		const majs = etats
			.filter((e) => e.entity_id.startsWith('update.') && e.state === 'on')
			.map((e) => e.attributes.friendly_name ?? e.entity_id)
		const indisponibles = etats.filter((e) => e.state === 'unavailable' && !e.entity_id.startsWith('update.'))
		const seuilPile = config.pile_faible ?? 20
		const piles = etats
			.filter((e) => e.attributes.device_class === 'battery' && Number(e.state) < seuilPile)
			.map((e) => `${e.attributes.friendly_name ?? e.entity_id} (${e.state} %)`)
		const entites = config.entites ?? {}
		const mesures = {
			version: infos.version,
			cpu: valeur(entites.cpu),
			memoire: valeur(entites.memoire),
			temperature: valeur(entites.temperature),
			mises_a_jour: majs,
			indisponibles: indisponibles.length,
			piles_faibles: piles,
		}
		const alertes = []
		if (majs.length) alertes.push({niveau: 'attention', texte: `${nom} : ${majs.length} mise(s) à jour en attente`})
		if (piles.length) alertes.push({niveau: 'attention', texte: `${nom} : ${piles.length} pile(s) faible(s)`})
		return carte({nom, lien: config.url, mesures, alertes})
	} catch (erreur) {
		return enErreur(nom, erreur, {lien: config.url})
	}
}

// ---------- Pi-hole v6 ----------

let sessionPihole = null

async function sidPihole(base, motDePasse) {
	if (sessionPihole && sessionPihole.fin > Date.now()) return sessionPihole.sid
	const reponse = await json(`${base}/api/auth`, {
		method: 'POST',
		headers: {'content-type': 'application/json'},
		body: JSON.stringify({password: motDePasse}),
	})
	if (!reponse.session?.valid) throw new Error('mot de passe refusé')
	sessionPihole = {sid: reponse.session.sid, fin: Date.now() + (reponse.session.validity - 30) * 1000}
	return sessionPihole.sid
}

export async function pihole(config) {
	const nom = 'Pi-hole'
	const lien = config.url ? `${config.url.replace(/\/$/, '')}/admin` : null
	if (!config.url) return enErreur(nom, 'adresse absente de la config')
	const base = config.url.replace(/\/$/, '')
	try {
		const appel = async (chemin) => {
			const sid = config.mot_de_passe ? await sidPihole(base, config.mot_de_passe) : null
			return json(`${base}${chemin}`, {headers: sid ? {'x-ftl-sid': sid} : {}})
		}
		let resume
		try {
			resume = await appel('/api/stats/summary')
		} catch (erreur) {
			// Session expiree cote Pi-hole : une nouvelle tentative avec une nouvelle session.
			sessionPihole = null
			resume = await appel('/api/stats/summary')
		}
		const blocage = await appel('/api/dns/blocking').catch(() => null)
		const mesures = {
			requetes: resume.queries?.total,
			bloquees: resume.queries?.blocked,
			pct_bloquees: resume.queries?.percent_blocked,
			clients: resume.clients?.active,
			domaines_bloques: resume.gravity?.domains_being_blocked,
			blocage: blocage?.blocking ?? null,
		}
		const alertes = []
		if (mesures.blocage && mesures.blocage !== 'enabled')
			alertes.push({niveau: 'erreur', texte: `Pi-hole : blocage ${mesures.blocage === 'disabled' ? 'désactivé' : mesures.blocage}`})
		return carte({nom, lien, mesures, alertes})
	} catch (erreur) {
		return enErreur(nom, erreur, {lien})
	}
}

// ---------- Uptime Kuma : etat des services ----------

const ETATS_KUMA = {0: 'erreur', 1: 'ok', 2: 'attention', 3: 'maintenance'}

function lireMetriques(texte) {
	const moniteurs = new Map()
	for (const ligne of texte.split('\n')) {
		const m = ligne.match(/^(monitor_status|monitor_response_time)\{(.*)\}\s+(\S+)$/)
		if (!m) continue
		const etiquettes = Object.fromEntries([...m[2].matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((e) => [e[1], e[2]]))
		const id = etiquettes.monitor_id ?? etiquettes.monitor_name
		const moniteur = moniteurs.get(id) ?? {nom: etiquettes.monitor_name, url: etiquettes.monitor_url, hote: etiquettes.monitor_hostname}
		if (m[1] === 'monitor_status') moniteur.etat = ETATS_KUMA[Number(m[3])] ?? 'attention'
		else moniteur.reponse_ms = Number(m[3])
		moniteurs.set(id, moniteur)
	}
	return [...moniteurs.values()].filter((m) => m.etat)
}

// Renvoie {umbrel: [...], zimaos: [...]} ou une erreur. Un moniteur va dans la carte
// ZimaOS si son adresse contient celle du NAS.
export async function uptimeKuma(config, adresseNas) {
	if (!config.url || !config.cle_api) throw new Error('adresse ou clé d\'API absente de la config')
	const base = config.url.replace(/\/$/, '')
	const auth = Buffer.from(`:${config.cle_api}`).toString('base64')
	const texte = await (await requete(`${base}/metrics`, {headers: {authorization: `Basic ${auth}`}})).text()
	const nas = adresseNas ? new URL(adresseNas).hostname : null
	const groupes = {umbrel: [], zimaos: []}
	for (const moniteur of lireMetriques(texte)) {
		const cible = `${moniteur.url ?? ''} ${moniteur.hote ?? ''}`
		groupes[nas && cible.includes(nas) ? 'zimaos' : 'umbrel'].push(moniteur)
	}
	return groupes
}
