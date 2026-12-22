// Service « smart » : lit l'etat SMART de chaque disque avec smartctl, toutes les 30 minutes,
// et l'ecrit dans /data/smart.json pour le serveur principal. Il tourne dans un conteneur a part,
// le seul de l'app qui a acces aux disques (smartctl doit lire les peripheriques bruts).
// Il sert aussi sur le NAS ZimaOS, seul dans un conteneur : avec SMART_PORT, il publie en
// HTTP l'etat SMART, le contenu de /proc/mdstat (RAID) et la consommation du processeur.
import {execFile} from 'node:child_process'
import {createServer} from 'node:http'
import {copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'

const DONNEES = process.env.DATA_DIR ?? '/data'
const PERIODE_MS = Number(process.env.SMART_PERIODE_MS ?? 30 * 60_000)
const RAPL = process.env.RAPL_DIR ?? '/sys/devices/virtual/powercap/intel-rapl/intel-rapl:0'

// smartctl rend un code de sortie non nul des qu'un indicateur est leve (bits d'etat) :
// on lit quand meme sa sortie JSON.
const smartctl = (args) =>
	new Promise((resoudre) =>
		execFile('smartctl', ['-j', ...args], {timeout: 60_000}, (_erreur, stdout) => {
			try {
				resoudre(JSON.parse(stdout))
			} catch {
				resoudre(null)
			}
		}),
	)

const attribut = (r, id) => r.ata_smart_attributes?.table?.find((a) => a.id === id)?.raw?.value ?? null

function resumer(r, peripherique) {
	const problemes = []
	const passe = r.smart_status?.passed
	if (passe === false) problemes.push('SMART signale une défaillance imminente')

	const realloues = attribut(r, 5)
	const enAttente = attribut(r, 197)
	const illisibles = attribut(r, 198)
	if (realloues > 0) problemes.push(`${realloues} secteur(s) réalloué(s)`)
	if (enAttente > 0) problemes.push(`${enAttente} secteur(s) en attente`)
	if (illisibles > 0) problemes.push(`${illisibles} secteur(s) illisible(s)`)

	const nvme = r.nvme_smart_health_information_log
	if (nvme) {
		if (nvme.critical_warning) problemes.push(`alerte critique NVMe (${nvme.critical_warning})`)
		if (nvme.media_errors > 0) problemes.push(`${nvme.media_errors} erreur(s) de support`)
		if (nvme.percentage_used >= 90) problemes.push(`usure à ${nvme.percentage_used} %`)
	}

	return {
		peripherique: peripherique.name,
		modele: r.model_name ?? r.scsi_model_name ?? peripherique.name,
		serie: r.serial_number ?? null,
		type: nvme ? 'NVMe' : r.rotation_rate > 0 ? 'HDD' : 'SSD',
		etat: passe === false ? 'erreur' : problemes.length ? 'attention' : passe === true ? 'ok' : 'inconnu',
		temperature: r.temperature?.current ?? null,
		heures: r.power_on_time?.hours ?? null,
		usure_pct: nvme?.percentage_used ?? null,
		problemes,
	}
}

// Memoire eMMC (disque systeme du NAS ZimaOS) : smartctl ne la lit pas, mais le noyau publie
// son usure estimee (life_time, par tranches de 10 %) et son etat de fin de vie (pre_eol_info).
const BLOCS = process.env.SYS_BLOCK ?? '/sys/block'
function lireEmmc() {
	const disques = []
	let noms = []
	try {
		noms = readdirSync(BLOCS).filter((n) => /^mmcblk\d+$/.test(n))
	} catch {}
	for (const nom of noms) {
		const lireSys = (f) => {
			try {
				return readFileSync(`${BLOCS}/${nom}/device/${f}`, 'utf8').trim()
			} catch {
				return null
			}
		}
		if (lireSys('type') !== 'MMC') continue
		const usures = (lireSys('life_time') ?? '').split(/\s+/).map((v) => parseInt(v, 16)).filter((v) => v >= 1 && v <= 11)
		const usure = usures.length ? Math.min(100, Math.max(...usures) * 10) : null
		const eol = parseInt(lireSys('pre_eol_info') ?? '', 16)
		const problemes = []
		if (eol === 2) problemes.push('réserve de blocs presque épuisée (80 %)')
		if (eol === 3) problemes.push('réserve de blocs épuisée, remplacement urgent')
		if (usure >= 90) problemes.push(`usure à ${usure} %`)
		let taille = 0
		try {
			taille = Number(readFileSync(`${BLOCS}/${nom}/size`, 'utf8')) * 512
		} catch {}
		disques.push({
			peripherique: `/dev/${nom}`,
			modele: ['eMMC', lireSys('name'), taille && `(${Math.round(taille / 1e9)} Go)`].filter(Boolean).join(' '),
			type: 'eMMC',
			etat: eol === 3 ? 'erreur' : problemes.length ? 'attention' : usures.length || eol === 1 ? 'ok' : 'inconnu',
			temperature: null,
			heures: null,
			usure_pct: usure,
			systeme: true,
			problemes,
		})
	}
	return disques
}

async function lire() {
	const scan = await smartctl(['--scan-open'])
	const disques = []
	for (const peripherique of scan?.devices ?? []) {
		const r = await smartctl(['-H', '-A', '-i', '-d', peripherique.type, peripherique.name])
		if (!r) continue
		if (r.smart_support && r.smart_support.available === false) {
			disques.push({peripherique: peripherique.name, modele: r.model_name ?? peripherique.name, etat: 'inconnu', problemes: ['SMART non pris en charge']})
			continue
		}
		disques.push(resumer(r, peripherique))
	}
	disques.push(...lireEmmc())
	writeFileSync(`${DONNEES}/smart.json.tmp`, JSON.stringify({t: Date.now(), disques}))
	renameSync(`${DONNEES}/smart.json.tmp`, `${DONNEES}/smart.json`)
	console.log(`SMART : ${disques.length} disque(s) lu(s)`)
}

await lire().catch((e) => console.error(`SMART : ${e.message}`))
setInterval(() => lire().catch((e) => console.error(`SMART : ${e.message}`)), PERIODE_MS)

// Consommation du processeur (compteur Intel RAPL, lisible par root seulement), moyenne sur 15 s.
const energie = () => ({uj: Number(readFileSync(`${RAPL}/energy_uj`, 'utf8')), ms: performance.now()})
let avant = null
function puissance() {
	try {
		const apres = energie()
		if (avant) {
			let ecart = apres.uj - avant.uj
			if (ecart < 0) ecart += Number(readFileSync(`${RAPL}/max_energy_range_uj`, 'utf8'))
			const watts = ecart / 1000 / (apres.ms - avant.ms)
			writeFileSync(`${DONNEES}/puissance.json.tmp`, JSON.stringify({t: Date.now(), watts}))
			renameSync(`${DONNEES}/puissance.json.tmp`, `${DONNEES}/puissance.json`)
		}
		avant = apres
	} catch (erreur) {
		if (avant !== false) console.error(`Consommation indisponible : ${erreur.message}`)
		avant = false
	}
}
puissance()
setInterval(() => avant !== false && puissance(), 15_000)

// Disques montes sur la machine et leur remplissage, si la racine de l'hote est montee sur /host
// (meme methode que le serveur d'Accueil sur Umbrel). Sert pour le NAS.
const HOTE = process.env.HOST_ROOT ?? '/host'
function disquesMontes() {
	if (!existsSync(`${HOTE}/proc/1/mounts`)) return null
	const vus = new Map()
	for (const ligne of readFileSync(`${HOTE}/proc/1/mounts`, 'utf8').split('\n')) {
		const [peripherique, point] = ligne.split(' ')
		if (!/^\/dev\/(sd|nvme|mmcblk|hd|vd|md|mapper\/)/.test(peripherique ?? '')) continue
		const chemin = point.replace(/\\040/g, ' ')
		if (/^\/boot/.test(chemin)) continue
		if (vus.has(peripherique) && vus.get(peripherique).length <= chemin.length) continue
		vus.set(peripherique, chemin)
	}
	const disques = []
	for (const [peripherique, chemin] of vus) {
		try {
			const d = statfsSync(`${HOTE}${chemin}`)
			const total = d.blocks * d.bsize
			if (total < 1e9) continue
			const nom = peripherique.split('/').pop()
			let externe = false
			try {
				externe = realpathSync(`${HOTE}/sys/class/block/${nom}`).includes('/usb')
			} catch {}
			disques.push({
				nom: chemin === '/' ? 'Système' : chemin.split('/').pop() || chemin,
				chemin,
				peripherique,
				externe,
				pct: 100 * (1 - (d.bavail * d.bsize) / total),
				total_go: total / 1e9,
			})
		} catch {}
	}
	// Racine en overlay (ZimaOS) : la partition de l'eMMC interne porte le systeme
	if (!disques.some((d) => d.chemin === '/')) {
		const systeme = disques.find((d) => !d.externe && /^\/dev\/mmcblk/.test(d.peripherique))
		if (systeme) systeme.nom = 'Système'
	}
	return disques.sort((a, b) => a.externe - b.externe || b.total_go - a.total_go)
}

// Sauvegardes natives de ZimaOS (service icewhale-files-backup) : base SQLite backup.db.
// On la copie (avec son journal WAL, qui contient les derniers changements) puis on lit la copie :
// la base d'origine n'est jamais ouverte, ni modifiee. Les identifiants ne sont pas lus.
let cacheSauvegardes = {t: 0, valeur: null}

// Date de la derniere copie d'apres les fichiers de la destination : le ctime d'un fichier
// change quand la sauvegarde l'ecrit, meme si elle garde la date de modification d'origine.
// Parcours limite et garde 30 min en memoire (le disque peut etre lent).
const cacheCopies = new Map()
function derniereCopie(dossier) {
	const deja = cacheCopies.get(dossier)
	if (deja && Date.now() - deja.t < 30 * 60_000) return deja.valeur
	let plusRecent = 0
	let vus = 0
	const pile = [dossier]
	while (pile.length && vus < 100_000) {
		const courant = pile.pop()
		let entrees = []
		try {
			entrees = readdirSync(courant, {withFileTypes: true})
		} catch {
			continue
		}
		for (const e of entrees) {
			vus++
			const chemin = `${courant}/${e.name}`
			if (e.isDirectory()) pile.push(chemin)
			else if (e.isFile())
				try {
					plusRecent = Math.max(plusRecent, lstatSync(chemin).ctimeMs)
				} catch {}
		}
	}
	const valeur = plusRecent || null
	cacheCopies.set(dossier, {t: Date.now(), valeur})
	return valeur
}
async function sauvegardesZima() {
	if (Date.now() - cacheSauvegardes.t < 60_000) return cacheSauvegardes.valeur
	cacheSauvegardes.t = Date.now()
	const base = ['/var/lib/casaos', '/var/lib/icewhale', '/var/lib/zimaos']
		.map((d) => `${HOTE}${d}/backup.db`)
		.find((f) => existsSync(f))
	if (!base) return (cacheSauvegardes.valeur = null)
	const dossier = mkdtempSync(`${tmpdir()}/sauvegardes-`)
	try {
		const {DatabaseSync} = await import('node:sqlite')
		for (const suffixe of ['', '-wal', '-shm']) if (existsSync(base + suffixe)) copyFileSync(base + suffixe, `${dossier}/backup.db${suffixe}`)
		const db = new DatabaseSync(`${dossier}/backup.db`)
		const date = (v) => {
			if (!v || /^1970/.test(v)) return null
			const t = Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(v) ? v.replace(' ', 'T') : `${v.replace(' ', 'T')}Z`)
			return Number.isFinite(t) ? t : null
		}
		const appareils = new Map(db.prepare('select device_id, name, type, sub_type from devices').all().map((a) => [a.device_id, a]))
		const erreurs = new Map(db.prepare('select subtask_id, count(*) as n from task_errors group by subtask_id').all().map((e) => [e.subtask_id, e.n]))
		const lignes = db
			.prepare(
				`select t.id, t.name, t.source, t.device_id, t.total_files, t.total_size,
					s.id as sous_id, s.target, s.target_device_id, s.status, s.progress, s.xferred_files, s.xferred_size,
					s.error_message, s.schedule_type, s.updated_at
				from tasks t join sub_tasks s on s.task_id = t.id order by t.id`,
			)
			.all()
		db.close()
		const nomAppareil = (id) => {
			const a = appareils.get(id)
			return a ? (a.type === 'Cloud' ? a.sub_type || 'Cloud' : a.name) : id
		}
		cacheSauvegardes.valeur = lignes.map((l) => {
			// Destination : un disque branche se monte sous /media/<nom> ; s'il est absent, il est debranche.
			const racine = String(l.target ?? '').match(/^\/media\/[^/]+/)?.[0]
			const appareil = appareils.get(l.target_device_id)
			const externe = !appareil || /usb|external/i.test(`${appareil.type} ${appareil.sub_type ?? ''}`)
			const presente = racine ? existsSync(`${HOTE}${racine}`) : null
			const derniere = date(l.updated_at)
			return {
			nom: l.name && l.name !== l.device_id ? l.name : nomAppareil(l.device_id),
			cible_externe: externe,
			cible_presente: presente,
			derniere_copie: !derniere && presente && existsSync(`${HOTE}${l.target}`) ? derniereCopie(`${HOTE}${l.target}`) : null,
			source: l.source,
			cible: l.target,
			cible_appareil: nomAppareil(l.target_device_id),
			statut: l.status,
			progression: l.progress,
			fichiers: l.total_files,
			fichiers_copies: l.xferred_files,
			taille: l.total_size,
			planification: l.schedule_type,
			derniere,
			erreur: l.error_message || null,
			erreurs_fichiers: erreurs.get(l.sous_id) ?? 0,
			}
		})
	} catch (erreur) {
		console.error(`Sauvegardes ZimaOS illisibles : ${erreur.message}`)
		cacheSauvegardes.valeur = {erreur: erreur.message}
	} finally {
		rmSync(dossier, {recursive: true, force: true})
	}
	return cacheSauvegardes.valeur
}

// Sauvegardes d'applications rangees un sous-dossier par application (ex. /media/Storage/Backup/Appli) :
// pour chacune, le fichier le plus recent, sa taille, et le nombre de sauvegardes gardees.
// Seuls les dossiers sous /media sont lus. Resultat garde 10 min.
const cacheApplis = new Map()
function sauvegardesApplis(dossier) {
	if (!/^\/media\/[^]+$/.test(dossier) || dossier.includes('..')) return {erreur: 'dossier refusé (doit être sous /media)'}
	const deja = cacheApplis.get(dossier)
	if (deja && Date.now() - deja.t < 10 * 60_000) return deja.valeur
	let valeur
	try {
		valeur = readdirSync(`${HOTE}${dossier}`, {withFileTypes: true})
			.filter((e) => e.isDirectory() && !e.name.startsWith('.'))
			.map((e) => {
				const racine = `${HOTE}${dossier}/${e.name}`
				let recent = null
				let nombre = 0
				let total = 0
				let vus = 0
				const pile = [[racine, 0]]
				while (pile.length && vus < 20_000) {
					const [courant, profondeur] = pile.pop()
					let entrees = []
					try {
						entrees = readdirSync(courant, {withFileTypes: true})
					} catch {
						continue
					}
					for (const f of entrees) {
						vus++
						const chemin = `${courant}/${f.name}`
						if (f.isDirectory() && profondeur < 4) pile.push([chemin, profondeur + 1])
						else if (f.isFile())
							try {
								const st = lstatSync(chemin)
								nombre++
								total += st.size
								if (!recent || st.mtimeMs > recent.t) recent = {t: st.mtimeMs, fichier: chemin.slice(racine.length + 1), taille: st.size}
							} catch {}
					}
				}
				return {nom: e.name, t: recent?.t ?? null, fichier: recent?.fichier ?? null, taille: recent?.taille ?? null, nombre, taille_totale: total}
			})
			.sort((a, b) => a.nom.localeCompare(b.nom, 'fr'))
	} catch (erreur) {
		valeur = {erreur: erreur.code === 'ENOENT' ? `dossier ${dossier} introuvable` : erreur.message}
	}
	cacheApplis.set(dossier, {t: Date.now(), valeur})
	return valeur
}

const PORT = Number(process.env.SMART_PORT ?? 0)
if (PORT) {
	const lireJson = (fichier) => {
		try {
			return JSON.parse(readFileSync(`${DONNEES}/${fichier}`, 'utf8'))
		} catch {
			return null
		}
	}
	createServer(async (requete, reponse) => {
		const adresse = new URL(requete.url, 'http://local')
		if (adresse.pathname !== '/') {
			reponse.statusCode = 404
			return reponse.end()
		}
		const dossierApplis = adresse.searchParams.get('applis')
		const smart = lireJson('smart.json')
		reponse.setHeader('content-type', 'application/json; charset=utf-8')
		reponse.end(
			JSON.stringify({
				t: smart?.t ?? null,
				disques: smart?.disques ?? null,
				mdstat: existsSync('/proc/mdstat') ? readFileSync('/proc/mdstat', 'utf8') : null,
				puissance: lireJson('puissance.json'),
				sauvegardes: await sauvegardesZima(),
				sauvegardes_applis: dossierApplis ? sauvegardesApplis(dossierApplis) : null,
				montages: (() => {
					try {
						return disquesMontes()
					} catch {
						return null
					}
				})(),
			}),
		)
	}).listen(PORT, () => console.log(`État SMART publié sur le port ${PORT}`))
}
