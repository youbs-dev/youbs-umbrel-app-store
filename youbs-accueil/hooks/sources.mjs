// Lecture de l'etat de chaque source. Chaque fonction renvoie une carte :
// {etat: 'ok' | 'attention' | 'erreur', mesures: {...}, alertes: [{niveau, texte}], ...}
// Une source injoignable renvoie une carte en erreur au lieu de lever une exception.
import {existsSync, readFileSync, readdirSync, realpathSync, statfsSync} from 'node:fs'
import {load} from './js-yaml.mjs'

const HWMON = process.env.HWMON_DIR ?? '/sys/class/hwmon'
const PROC = process.env.PROC_DIR ?? '/proc'
const DONNEES = process.env.DATA_DIR ?? '/data'
// Racine de l'hote montee en lecture seule : sert seulement a lister les disques et
// a lire leur espace libre (statfs). Aucun fichier de l'hote n'est lu.
const HOTE = process.env.HOST_ROOT ?? '/host'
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
	// Apres le calcul des alertes, qui parcourt toute la sante des disques
	if (donnees.mesures?.disques?.length) {
		// Le disque systeme toujours en premier, puis les autres dans leur ordre (internes, puis externes)
		donnees.mesures.disques.sort((a, b) => (b.nom === 'Système') - (a.nom === 'Système'))
		rattacherSante(donnees.mesures)
	}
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
			peripherique,
			externe,
			pct: 100 * (1 - (d.bavail * d.bsize) / total),
			total_go: total / 1e9,
		})
	}
	if (!disques.length) throw new Error('aucun disque trouvé')
	return fusionnerParDisque(disques).sort((a, b) => a.externe - b.externe || b.total_go - a.total_go)
}

// Disque physique d'une partition : nvme0n1p2 -> nvme0n1, mmcblk0p8 -> mmcblk0, sdb1 -> sdb.
const disquePhysique = (peripherique) =>
	/\/(nvme\d+n\d+|mmcblk\d+)p\d+$/.test(peripherique) ? peripherique.replace(/p\d+$/, '') : /\/[shv]d[a-z]+\d+$/.test(peripherique) ? peripherique.replace(/\d+$/, '') : peripherique

// umbrelOS decoupe son disque en plusieurs partitions (system, data...) : on n'affiche qu'une
// barre par disque physique, avec le remplissage cumule. Le nom de la partition principale
// (la plus grande) est garde, « Système » si le disque porte aussi le systeme.
function fusionnerParDisque(volumes) {
	const parDisque = new Map()
	for (const v of volumes) {
		const cle = disquePhysique(v.peripherique)
		if (!parDisque.has(cle)) parDisque.set(cle, [])
		parDisque.get(cle).push(v)
	}
	return [...parDisque.values()].map((parties) => {
		if (parties.length === 1) return parties[0]
		parties.sort((a, b) => b.total_go - a.total_go)
		const total = parties.reduce((n, v) => n + v.total_go, 0)
		const utilise = parties.reduce((n, v) => n + (v.pct / 100) * v.total_go, 0)
		const systeme = parties.some((v) => v.chemin === '/' || /^system$/i.test(v.nom))
		return {
			...parties[0],
			nom: systeme ? 'Système' : parties[0].nom,
			chemin: parties.map((v) => v.chemin).join(', '),
			pct: (100 * utilise) / total,
			total_go: total,
			parties: parties.map(({nom, chemin, pct, total_go}) => ({nom, chemin, pct, total_go})),
		}
	})
}

let cpuAvant = essayer(tempsCpu)

export function umbrel(config, s) {
	const nom = config.nom ?? 'Umbrel'
	const mesures = {}

	const cpuApres = essayer(tempsCpu)
	if (cpuAvant && cpuApres && cpuApres.total > cpuAvant.total)
		mesures.cpu = 100 * (1 - (cpuApres.inactif - cpuAvant.inactif) / (cpuApres.total - cpuAvant.total))
	cpuAvant = cpuApres

	// Le compteur RAPL n'est lisible que par root : c'est le service smart qui le lit.
	const puissance = essayer(() => JSON.parse(lire(`${DONNEES}/puissance.json`)))
	if (puissance && Date.now() - puissance.t < 60_000) mesures.watts = puissance.watts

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
	const sante = santeLocale(config)
	mesures.sante = sante.disques
	mesures.raid = sante.raid
	mesures.sante_info = sante.info

	const uptime = essayer(() => Number(lire(`${PROC}/uptime`).split(' ')[0]))
	if (uptime != null) mesures.uptime_s = uptime

	mesures.sauvegardes = sauvegardesUmbrel(config.sauvegardes ?? {})
	const alertesSauvegardes = (mesures.sauvegardes ?? [])
		.filter((b) => b.probleme)
		.map((b) => ({niveau: b.etat, texte: `${nom} : sauvegarde ${b.nom.replace(/^Vers/, 'vers')} (${b.detail}), ${b.probleme}`}))

	occupationRaid(mesures)
	return carte({nom, lien: config.lien, mesures, alertes: [...seuils(nom, mesures, s), ...alertesSante(nom, mesures), ...alertesSauvegardes]})
}

// ---------- Sante des disques (SMART et RAID) ----------

// RAID logiciel Linux (mdadm), lu dans /proc/mdstat de l'hote.
export function lireMdstat(texte) {
	const grappes = []
	let courante = null
	for (const ligne of texte.split('\n')) {
		const entete = ligne.match(/^(md\w+)\s*:\s*(\S+)\s+(?:\(\S+\)\s+)?(raid\d+|linear|raid10)?\s*(.*)$/)
		if (entete) {
			courante = {nom: entete[1], actif: entete[2] === 'active', niveau: entete[3] ?? null, membres: entete[4].split(/\s+/).filter(Boolean).map((m) => m.replace(/\[\d+\]/, ''))}
			grappes.push(courante)
			continue
		}
		if (!courante) continue
		const etat = ligne.match(/\[(\d+)\/(\d+)\]\s+\[([U_]+)\]/)
		if (etat) Object.assign(courante, {prevus: Number(etat[1]), presents: Number(etat[2]), carte: etat[3]})
		const reconstruction = ligne.match(/(recovery|resync|reshape|check)\s*=\s*([\d.]+)%/)
		if (reconstruction) courante.reconstruction = {type: reconstruction[1], pct: Number(reconstruction[2])}
	}
	return grappes.map((g) => ({
		...g,
		etat: !g.actif || (g.presents != null && g.presents < g.prevus) ? 'erreur' : g.reconstruction ? 'attention' : 'ok',
		membres_hs: g.membres.filter((m) => m.includes('(F)')).map((m) => m.replace('(F)', '')),
	}))
}

// Boitier RAID USB Orico : sa puce ne laisse voir a Linux qu'un disque virtuel. L'etat reel
// (RAID et SMART de chaque disque) est lu par l'app PSMQTT, seule autorisee a parler a la puce,
// qui l'ecrit dans un fichier JSON lu ici.
const ORICO = process.env.ORICO_ETAT ?? `${HOTE}/home/umbrel/umbrel/app-data/youbs-psmqtt/data/etat/orico.json`
const VOLUME_VIRTUEL = /H\/W RAID|USB3\.0 DISK/i

// Le numero de port de la puce ne suit pas l'ordre des tiroirs : emplacements (config.yaml) donne
// l'emplacement physique de chaque port ; sans lui, on affiche le port.
function boitierOrico(emplacements) {
	const emplacement = (port) => {
		const nom = String(emplacements[port] ?? '').trim()
		return nom ? nom[0].toUpperCase() + nom.slice(1) : `Port ${port}`
	}
	const etat = essayer(() => JSON.parse(lire(ORICO)))
	if (!etat) return null
	const ancien = Date.now() - etat.t > 45 * 60_000
	const disques = (etat.disques ?? []).map((d) => {
		const problemes = []
		if (d.sante !== 'OK') problemes.push('SMART signale une défaillance')
		if (d.realloues > 0) problemes.push(`${d.realloues} secteur(s) réalloué(s)`)
		if (d.en_attente > 0) problemes.push(`${d.en_attente} secteur(s) en attente`)
		if (d.non_corrigibles > 0) problemes.push(`${d.non_corrigibles} secteur(s) illisible(s)`)
		return {
			peripherique: `Orico, port ${d.port}`,
			modele: (d.modele ?? 'Disque').replace(/^WDC\s+/, ''),
			modele_complet: d.modele ?? null,
			emplacement: emplacement(d.port),
			serie: d.serie ?? null,
			type: 'HDD',
			etat: d.sante !== 'OK' ? 'erreur' : problemes.length ? 'attention' : 'ok',
			temperature: d.temperature,
			heures: d.heures,
			problemes,
		}
	})
	const r = etat.raid
	const raid = {
		nom: 'Orico',
		description: r?.nom ?? null,
		niveau: r?.niveau ?? null,
		prevus: r?.nb_disques ?? null,
		presents: r?.disques?.length ?? null,
		carte: r?.etat ?? 'Introuvable',
		membres: (r?.disques ?? []).map(emplacement),
		membres_hs: [],
		etat: !r ? 'erreur' : etat.raid_normal ? 'ok' : /reconstruction|extension|sauvegarde/i.test(r.etat) ? 'attention' : 'erreur',
	}
	if (raid.etat === 'attention') raid.reconstruction = {type: r.etat, pct: null}
	return {disques, raid, info: ancien ? 'Boîtier Orico : dernière lecture il y a plus de 45 min' : null}
}

function santeLocale(config) {
	const resultat = {disques: null, raid: null, info: null}
	const smart = essayer(() => JSON.parse(lire(`${DONNEES}/smart.json`)))
	if (smart) {
		resultat.disques = smart.disques
		if (Date.now() - smart.t > 2 * 3600_000) resultat.info = 'Dernière lecture SMART il y a plus de 2 h'
	} else resultat.info = 'Lecture SMART pas encore disponible'
	const mdstat = essayer(() => lire(`${HOTE}/proc/mdstat`))
	if (mdstat) resultat.raid = lireMdstat(mdstat)
	const orico = boitierOrico(config.orico_emplacements ?? {})
	if (orico) {
		// Le disque virtuel du boitier est remplace par ses vrais disques.
		const virtuel = (resultat.disques ?? []).find((d) => VOLUME_VIRTUEL.test(d.modele ?? ''))
		resultat.disques = (resultat.disques ?? []).filter((d) => d !== virtuel)
		resultat.raid = [...(resultat.raid ?? []), {...orico.raid, peripherique: virtuel?.peripherique ?? null, disques: orico.disques}]
		resultat.info = [resultat.info, orico.info].filter(Boolean).join(' · ') || null
	}
	return grouperRaid(resultat)
}

// Taches de la sauvegarde native de ZimaOS, lues par le conteneur SMART du NAS dans backup.db.
// Une tache manuelle n'a pas de rythme : on previent seulement quand elle date de plus d'un mois.
function sauvegardesZimaos(taches, config) {
	const limiteH = config.alerte_h ?? 48
	const limiteManuelleJ = config.alerte_manuelle_j ?? 30
	const court = (chemin) => String(chemin ?? '').split('/').filter(Boolean).slice(-2).join('/')
	const taches_ = taches.map((t) => {
		const manuelle = t.planification === 'manual'
		// ZimaOS ne note pas toujours la fin d'une tache (date a 1970) : on se rabat sur la date
		// de la derniere copie vue dans les fichiers de la destination.
		const reussie = t.derniere ?? t.derniere_copie ?? null
		const ageH = reussie ? (Date.now() - reussie) / 3600_000 : null
		const enCours = /run|progress|sync|copy/i.test(t.statut ?? '')
		const pct = t.fichiers ? Math.floor((100 * t.fichiers_copies) / t.fichiers) : null
		let etat = 'ok'
		let probleme = null
		if (enCours) etat = 'maintenance'
		else if (/fail|error/i.test(t.statut ?? '')) [etat, probleme] = ['erreur', `échec${t.erreur ? ` : ${t.erreur}` : ''}`]
		else if (t.statut === 'stopped' && t.fichiers_copies < t.fichiers)
			[etat, probleme] = ['attention', `arrêtée à ${pct} % (${t.fichiers_copies} fichiers sur ${t.fichiers})`]
		else if (!reussie) [etat, probleme] = ['attention', 'jamais terminée']
		else if (!manuelle && ageH > limiteH) [etat, probleme] = ['attention', `dernière sauvegarde il y a plus de ${limiteH} h`]
		else if (manuelle && ageH > limiteManuelleJ * 24) [etat, probleme] = ['attention', `dernière sauvegarde il y a plus de ${limiteManuelleJ} jours`]
		if (!probleme && t.erreurs_fichiers > 0) [etat, probleme] = ['attention', `${t.erreurs_fichiers} fichier(s) en erreur`]
		const destination = t.cible_externe ? `disque externe ${t.cible_appareil}` : t.cible_appareil
		return {
			nom: t.nom,
			detail: [
				`vers ${destination} · ${court(t.cible)}`,
				t.cible_externe && t.cible_presente === false && 'débranché',
				t.cible_externe && t.cible_presente && 'branché',
				manuelle ? 'manuelle' : t.planification,
				!t.derniere && t.derniere_copie && 'date lue sur le disque',
			]
				.filter(Boolean)
				.join(' · '),
			reussie,
			en_cours: enCours,
			progression: enCours ? t.progression : null,
			externe: Boolean(t.cible_externe),
			etat,
			probleme,
		}
	})
	// Les sauvegardes vers un disque externe d'abord
	return taches_.sort((a, b) => b.externe - a.externe)
}

// Version lisible dans le nom d'image d'un conteneur (« linuxserver/jellyfin:10.10.3 » -> 10.10.3)
function versionImage(image) {
	const nom = Array.isArray(image) ? image[0] : image
	const tag = typeof nom === 'string' ? nom.split('@')[0].match(/:([^/:]+)$/)?.[1] : null
	return tag && !/^(latest|stable|main|master|release)$/i.test(tag) ? tag : null
}

// Peripheriques SMART possibles pour un membre de RAID :
// sdb1 -> /dev/sdb, nvme2n1 ou nvme2n1p1 -> /dev/nvme2 (controleur, nom donne par smartctl) ou /dev/nvme2n1.
function peripheriquesMembre(membre) {
	const nom = membre.replace(/\(F\)$/, '')
	const nvme = nom.match(/^(nvme\d+)(n\d+)?(p\d+)?$/)
	if (nvme) return [`/dev/${nvme[1]}`, nvme[2] ? `/dev/${nvme[1]}${nvme[2]}` : null].filter(Boolean)
	const mmc = nom.match(/^(mmcblk\d+)(p\d+)?$/)
	if (mmc) return [`/dev/${mmc[1]}`]
	return [`/dev/${nom}`, `/dev/${nom.replace(/\d+$/, '')}`]
}

// Range sous chaque RAID logiciel les disques SMART qui le composent.
function grouperRaid(sante) {
	if (!sante.raid?.length || !sante.disques?.length) return sante
	const restants = [...sante.disques]
	for (const g of sante.raid) {
		if (g.disques) continue
		const peripheriques = new Set(g.membres.flatMap(peripheriquesMembre))
		g.disques = restants.filter((d) => peripheriques.has(d.peripherique))
		for (const d of g.disques) restants.splice(restants.indexOf(d), 1)
	}
	return {...sante, disques: restants}
}

// Range la sante des disques sous chaque volume monte : le RAID (md0, boitier Orico) ou le disque
// qui porte la partition. Un disque qui porte plusieurs volumes apparait sous chacun.
// Ce qui ne porte aucun volume reste dans mesures.sante et mesures.raid.
function rattacherSante(mesures) {
	const utilises = new Set()
	for (const v of mesures.disques) {
		if (!v.peripherique) continue
		const nom = v.peripherique.replace(/^\/dev\//, '')
		const candidats = new Set([v.peripherique, ...peripheriquesMembre(nom)])
		const raid = (mesures.raid ?? []).filter((g) => `/dev/${g.nom}` === v.peripherique || (g.peripherique && candidats.has(g.peripherique)))
		const disques = raid.length ? [] : (mesures.sante ?? []).filter((d) => candidats.has(d.peripherique))
		if (!raid.length && !disques.length) continue
		v.sante = {raid, disques}
		for (const x of [...raid, ...disques]) utilises.add(x)
	}
	if (mesures.sante) mesures.sante = mesures.sante.filter((d) => !utilises.has(d))
	if (mesures.raid) mesures.raid = mesures.raid.filter((g) => !utilises.has(g))
}

// Ajoute au RAID l'occupation du volume monte dessus (/dev/md0 -> Storage).
function occupationRaid(mesures) {
	for (const g of mesures.raid ?? []) {
		const volume = (mesures.disques ?? []).find((d) => d.peripherique === `/dev/${g.nom}` || d.peripherique?.endsWith(`/${g.nom}`))
		if (volume) g.occupation = {nom: volume.nom, pct: volume.pct, total_go: volume.total_go}
	}
}

function alertesSante(nom, mesures) {
	const alertes = []
	for (const d of [...(mesures.sante ?? []), ...(mesures.raid ?? []).flatMap((g) => g.disques ?? [])]) {
		if (d.etat === 'erreur' || d.etat === 'attention')
			alertes.push({niveau: d.etat, texte: `${nom} : disque ${d.emplacement ? `Orico ${d.emplacement.toLowerCase()} (${d.modele}${d.serie ? `, n° ${d.serie}` : ''})` : `${d.modele}${d.peripherique?.startsWith('/dev') ? ` (${d.peripherique})` : ''}`} : ${d.problemes.join(', ')}`})
	}
	for (const g of mesures.raid ?? []) {
		if (g.etat === 'erreur')
			alertes.push({niveau: 'erreur', texte: `${nom} : RAID ${g.nom} ${/^[A-ZÉ]/.test(g.carte ?? '') ? g.carte.toLowerCase() : 'dégradé'}${g.membres_hs?.length ? ` (${g.membres_hs.join(', ')} en panne)` : ''}`})
		else if (g.reconstruction)
			alertes.push({niveau: 'attention', texte: `${nom} : RAID ${g.nom} ${g.reconstruction.type.toLowerCase()}${g.reconstruction.pct != null ? `, ${g.reconstruction.pct} %` : ''}`})
	}
	return alertes
}

// Glances : plugin raid (format pymdstat) et plugin smart, s'ils sont actifs sur le NAS.
function santeGlances(raid, smart) {
	const grappes = raid && typeof raid === 'object' && !Array.isArray(raid)
		? Object.entries(raid).map(([nomGrappe, g]) => {
				const prevus = Number(g.available ?? 0)
				const presents = Number(g.used ?? 0)
				const carteRaid = g.config ?? null
				const degrade = g.status !== 'active' || presents < prevus || (carteRaid ?? '').includes('_')
				return {nom: nomGrappe, niveau: g.type ?? null, actif: g.status === 'active', prevus, presents, carte: carteRaid,
					membres: Object.keys(g.components ?? {}), membres_hs: [], etat: degrade ? 'erreur' : 'ok'}
			})
		: null
	const disques = smart && typeof smart === 'object' && !Array.isArray(smart)
		? Object.entries(smart).map(([peripherique, d]) => {
				const attributs = Object.values(d).filter((a) => a && typeof a === 'object')
				const brut = (nomAttr) => Number(attributs.find((a) => a.name === nomAttr)?.raw ?? 0)
				const problemes = []
				if (brut('Reallocated_Sector_Ct') > 0) problemes.push(`${brut('Reallocated_Sector_Ct')} secteur(s) réalloué(s)`)
				if (brut('Current_Pending_Sector') > 0) problemes.push(`${brut('Current_Pending_Sector')} secteur(s) en attente`)
				if (brut('Offline_Uncorrectable') > 0) problemes.push(`${brut('Offline_Uncorrectable')} secteur(s) illisible(s)`)
				return {peripherique, modele: d.DeviceName ?? peripherique, etat: problemes.length ? 'attention' : 'ok',
					temperature: brut('Temperature_Celsius') || null, heures: brut('Power_On_Hours') || null, problemes}
			})
		: null
	return {raid: grappes, disques}
}

// ---------- ZimaOS : via Glances ----------

// Glances tourne dans un conteneur : il voit aussi les fichiers montes par Docker
// (/etc/hosts...) et les systemes de fichiers virtuels. On ne garde que les vrais disques,
// une fois chacun (le chemin le plus court pour une meme partition).
const FS_VIRTUELS = new Set(['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'proc', 'sysfs', 'cgroup2', 'nsfs', 'fuse.lxcfs'])
function disquesGlances(fs) {
	const parDisque = new Map()
	for (const d of fs) {
		if (FS_VIRTUELS.has(d.fs_type) || d.size < 1e9) continue
		if (/^\/(etc|proc|sys|dev|run)(\/|$)/.test(d.mnt_point)) continue
		const cle = d.device_name ?? d.mnt_point
		const deja = parDisque.get(cle)
		if (!deja || d.mnt_point.length < deja.mnt_point.length) parDisque.set(cle, d)
	}
	return [...parDisque.values()]
		.map((d) => ({
			nom: d.mnt_point.replace(/^\/rootfs(?=\/|$)/, '') || '/',
			externe: /^\/(rootfs\/)?media\//.test(d.mnt_point),
			pct: d.percent,
			total_go: d.size / 1e9,
		}))
		.sort((a, b) => a.externe - b.externe || b.total_go - a.total_go)
}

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
		const [raid, smart] = await Promise.all([json(`${base}/raid`).catch(() => null), json(`${base}/smart`).catch(() => null)])
		const temperatures = sensors.filter((c) => c.type === 'temperature_core' && typeof c.value === 'number')
		const mesures = {
			cpu: cpu.total,
			memoire: mem.percent,
			memoire_go: mem.used / 1e9,
			memoire_total_go: mem.total / 1e9,
			temperature: temperatures.length ? Math.max(...temperatures.map((c) => c.value)) : null,
			disques: disquesGlances(fs),
		}
		// Glances donne « 12 days, 4:03:11 » : converti en secondes.
		const u = typeof uptime === 'string' ? uptime.match(/(?:(\d+) days?, )?(\d+):(\d+):(\d+)/) : null
		// Sante des disques : le conteneur SMART d'Accueil sur le NAS s'il est configure, sinon Glances.
		const dossierApplis = config.sauvegardes?.applications ?? '/media/Storage/Backup/Appli'
		const serviceSmart = config.sante
			? await json(`${config.sante.replace(/\/?$/, '/')}${dossierApplis ? `?applis=${encodeURIComponent(dossierApplis)}` : ''}`).catch((e) => ({erreur: e.message}))
			: null
		if (serviceSmart && !serviceSmart.erreur) {
			const groupe = grouperRaid({disques: serviceSmart.disques, raid: serviceSmart.mdstat ? lireMdstat(serviceSmart.mdstat) : null})
			mesures.sante = groupe.disques
			mesures.raid = groupe.raid?.length ? groupe.raid : null
			if (serviceSmart.puissance && Date.now() - serviceSmart.puissance.t < 60_000) mesures.watts = serviceSmart.puissance.watts
			// Remplissage des disques vu depuis la machine elle-meme, plus fiable que Glances en conteneur
			if (serviceSmart.montages?.length) mesures.disques = serviceSmart.montages
			if (!serviceSmart.disques) mesures.sante_info = 'Lecture SMART pas encore disponible'
			if (Array.isArray(serviceSmart.sauvegardes)) mesures.sauvegardes = sauvegardesZimaos(serviceSmart.sauvegardes, config.sauvegardes ?? {})
			const applis = serviceSmart.sauvegardes_applis
			if (Array.isArray(applis)) {
				const limiteJ = config.sauvegardes?.alerte_applications_j ?? 8
				mesures.sauvegardes_applis = {
					dossier: dossierApplis,
					limite_j: limiteJ,
					liste: applis.map((a) => ({
						...a,
						etat: !a.t ? 'attention' : Date.now() - a.t > limiteJ * 86400_000 ? 'attention' : 'ok',
					})),
				}
			} else if (applis?.erreur) mesures.sauvegardes_applis = {dossier: dossierApplis, erreur: applis.erreur, liste: []}
		} else {
			const sante = santeGlances(raid, smart)
			mesures.sante = sante.disques?.length ? sante.disques : null
			mesures.raid = sante.raid?.length ? sante.raid : null
			mesures.sante_info = serviceSmart?.erreur
				? `Conteneur SMART du NAS injoignable : ${serviceSmart.erreur}`
				: mesures.sante ? null : 'SMART non disponible : installer le conteneur SMART d\'Accueil sur le NAS'
		}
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
				version: versionImage(c.image),
			}))
		occupationRaid(mesures)
		const alertes = [
			...seuils(nom, mesures, s),
			...alertesSante(nom, mesures),
			...(mesures.sauvegardes ?? []).filter((b) => b.probleme).map((b) => ({niveau: b.etat, texte: `${nom} : sauvegarde ${b.nom}, ${b.probleme}`})),
		]
		const applisAnciennes = (mesures.sauvegardes_applis?.liste ?? []).filter((a) => a.etat !== 'ok').map((a) => a.nom)
		if (applisAnciennes.length)
			alertes.push({
				niveau: 'attention',
				texte: `${nom} : sauvegarde d'application de plus de ${mesures.sauvegardes_applis.limite_j} jours : ${applisAnciennes.join(', ')}`,
			})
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

// ---------- Applications d'Umbrel : version installee et version du store ----------
// Umbrel garde une copie locale de chaque store d'apps (app-stores/) : on compare la version
// de chaque app installee (app-data/<id>/umbrel-app.yml) a celle de son store, sans appel exterieur.
const UMBREL = process.env.UMBREL_HOTE ?? `${HOTE}/home/umbrel/umbrel`
let cacheApps = {t: 0, apps: null}

function manifeste(chemin) {
	const m = essayer(() => load(readFileSync(chemin, 'utf8')))
	return m && typeof m === 'object' ? m : null
}

export function applicationsUmbrel() {
	if (Date.now() - cacheApps.t < 5 * 60_000) return cacheApps.apps
	let apps = null
	try {
		const stores = essayer(() => readdirSync(`${UMBREL}/app-stores`)) ?? []
		apps = []
		for (const id of readdirSync(`${UMBREL}/app-data`)) {
			const installe = manifeste(`${UMBREL}/app-data/${id}/umbrel-app.yml`)
			if (!installe?.version) continue
			let nouvelle = null
			for (const store of stores) {
				const chemin = `${UMBREL}/app-stores/${store}/${id}/umbrel-app.yml`
				if (!existsSync(chemin)) continue
				const disponible = manifeste(chemin)
				if (disponible?.version && String(disponible.version) !== String(installe.version)) nouvelle = String(disponible.version)
				break
			}
			apps.push({id, nom: installe.name ?? id, version: String(installe.version), nouvelle, port: installe.port ?? null})
		}
	} catch (erreur) {
		console.error(`Applications Umbrel illisibles : ${erreur.message}`)
	}
	cacheApps = {t: Date.now(), apps}
	return apps
}

// Sauvegardes d'umbrelOS (fonction Sauvegardes officielle, kopia) : umbreld note dans umbrel.yaml
// chaque destination (backups.repositories) et l'heure de sa derniere sauvegarde reussie
// (lastBackup). Il sauvegarde toutes les heures (pas de « prochaine » affichee) et previent lui-meme au-dela de 24 h sans succes.
// Seuls le chemin et la date sont lus, jamais le mot de passe.
export function sauvegardesUmbrel(config = {}) {
	const etat = essayer(() => load(readFileSync(`${UMBREL}/umbrel.yaml`, 'utf8')))
	const depots = etat?.backups?.repositories
	if (!Array.isArray(depots) || !depots.length) return null
	const limiteH = config.alerte_h ?? 24
	return depots.map((d) => {
		const chemin = String(d.path ?? '')
		const morceaux = chemin.split('/').filter(Boolean)
		const lieu = /^network$/i.test(morceaux[0] ?? '') ? 'NAS' : /^external$/i.test(morceaux[0] ?? '') ? 'disque externe' : null
		const reussie = Number.isFinite(d.lastBackup) ? d.lastBackup : null
		const ageH = reussie ? (Date.now() - reussie) / 3600_000 : null
		let etatSauvegarde = 'ok'
		let probleme = null
		if (!reussie) [etatSauvegarde, probleme] = ['attention', 'aucune sauvegarde réussie pour le moment']
		else if (ageH > limiteH) [etatSauvegarde, probleme] = ['erreur', `aucune sauvegarde réussie depuis plus de ${limiteH} h`]
		return {
			nom: lieu === 'NAS' ? 'Vers le NAS' : lieu ? 'Vers le disque externe' : `Vers ${morceaux.at(-1) ?? chemin}`,
			detail: morceaux.slice(lieu ? 1 : 0).join('/'),
			chemin,
			reussie,
			etat: etatSauvegarde,
			probleme,
		}
	})
}

// Fusionne les apps d'un serveur et les moniteurs Uptime Kuma : un moniteur est rattache a l'app
// dont le port apparait dans son adresse, ou dont le nom est le meme.
export function fusionnerApplications(apps, moniteurs) {
	const simple = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
	const liste = (apps ?? []).map((a) => ({...a}))
	const restants = []
	for (const m of moniteurs ?? []) {
		const port = (m.url ?? '').match(/:(\d+)(\/|$)/)?.[1]
		const app =
			liste.find((a) => !a.surveillance && port && String(a.port) === port) ??
			liste.find((a) => !a.surveillance && simple(a.nom) === simple(m.nom))
		if (app) app.surveillance = m
		else restants.push(m)
	}
	return [...liste, ...restants.map((m) => ({nom: m.nom, surveillance: m}))]
}

// ---------- Home Assistant : API REST ----------

// Sauvegardes automatiques de Home Assistant (integration Backup) : capteurs horodates
// « derniere reussie », « derniere tentative » et « prochaine », reconnus en anglais ou en francais.
function sauvegardesHA(etats, config) {
	const capteurs = etats.filter((e) => /^sensor\.(backup|sauvegarde)/.test(e.entity_id))
	if (!capteurs.length) return null
	const date = (re) => {
		const e = capteurs.find((c) => c.attributes.device_class === 'timestamp' && re.test(`${c.entity_id} ${c.attributes.friendly_name ?? ''}`))
		const t = e && Date.parse(e.state)
		return Number.isFinite(t) ? t : null
	}
	const reussie = date(/success|r[ée]ussie/i)
	const tentative = date(/attempt|tentative/i)
	const prochaine = date(/next|prochaine/i)
	const etatManager = capteurs.find((c) => /manager|gestionnaire|state|[ée]tat/i.test(c.entity_id) && c.attributes.device_class !== 'timestamp')?.state
	const limiteH = config.alerte_h ?? 48
	const ageH = reussie ? (Date.now() - reussie) / 3600_000 : null
	const echec = tentative && (!reussie || tentative > reussie + 60_000) && etatManager !== 'create_backup' && etatManager !== 'in_progress'
	let etat = 'ok'
	let probleme = null
	if (!reussie) [etat, probleme] = ['erreur', 'aucune sauvegarde réussie']
	else if (echec) [etat, probleme] = ['erreur', 'la dernière tentative a échoué']
	else if (ageH > limiteH) [etat, probleme] = ['attention', `dernière sauvegarde il y a plus de ${limiteH} h`]
	return {
		nom: 'Sauvegarde automatique',
		reussie,
		tentative,
		prochaine,
		en_cours: /create|progress|en cours/i.test(etatManager ?? ''),
		etat,
		probleme,
	}
}

// Capteurs de l'integration System Monitor, reconnus par leur nom (anglais ou francais) :
// leurs identifiants dependent de la langue de Home Assistant a leur creation.
function systemMonitor(etats) {
	const capteurs = etats
		.filter((e) => /^sensor\.system_monitor/.test(e.entity_id) && Number.isFinite(Number(e.state)))
		.map((e) => ({
			nom: (e.attributes.friendly_name ?? '').replace(/^System Monitor\s*/i, ''),
			unite: e.attributes.unit_of_measurement ?? '',
			classe: e.attributes.device_class ?? '',
			valeur: Number(e.state),
		}))
	const trouver = (test) => capteurs.find(test)?.valeur ?? null
	const resultat = {
		trouve: capteurs.length > 0,
		cpu: trouver((c) => c.unite === '%' && /processor use|utilisation du processeur/i.test(c.nom)),
		memoire: trouver((c) => c.unite === '%' && /memory usage|utilisation de la m[ée]moire/i.test(c.nom)),
		temperature: trouver((c) => c.classe === 'temperature' && /processor|processeur/i.test(c.nom)),
	}
	// Disques : « Disk usage /media » (%), « Disk use /media » et « Disk free /media » (Gio) ;
	// en francais « Utilisation du disque / », « Espace utilisé / » et « Espace libre / »
	const chemin = (nom) => nom.match(/\s(\/\S*)$/)?.[1] ?? null
	const parChemin = new Map()
	for (const c of capteurs) {
		const ch = chemin(c.nom)
		if (!ch || !/disk|disque|espace/i.test(c.nom)) continue
		if (!parChemin.has(ch)) parChemin.set(ch, {})
		const d = parChemin.get(ch)
		const go = /gib|gio/i.test(c.unite) ? c.valeur * 1.073741824 : /gb|go/i.test(c.unite) ? c.valeur : /tib|tio/i.test(c.unite) ? c.valeur * 1099.511627776 : null
		if (c.unite === '%') d.pct = c.valeur
		else if (go != null && /free|libre/i.test(c.nom)) d.libre_go = go
		else if (go != null) d.utilise_go = go
	}
	resultat.disques = [...parChemin]
		.map(([ch, d]) => {
			const total = d.libre_go != null && d.utilise_go != null ? d.libre_go + d.utilise_go : null
			const pct = d.pct ?? (total ? (100 * d.utilise_go) / total : null)
			return pct == null ? null : {nom: ch === '/' ? 'Système' : ch.split('/').pop(), chemin: ch, pct, total_go: total}
		})
		.filter(Boolean)
	return resultat
}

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
		// Entites de mise a jour : Home Assistant, ses modules complementaires, certaines integrations
		const applications = etats
			.filter((e) => e.entity_id.startsWith('update.') && e.attributes.installed_version)
			.map((e) => ({
				nom: (e.attributes.title || e.attributes.friendly_name || e.entity_id).replace(/\s+(update|mise à jour)$/i, '').replace(/^mise à jour\s+(de\s+)?/i, ''),
				version: String(e.attributes.installed_version),
				nouvelle: e.state === 'on' && e.attributes.latest_version ? String(e.attributes.latest_version) : null,
				en_cours: e.attributes.in_progress === true || Number.isFinite(e.attributes.in_progress),
			}))
		const seuilPile = config.pile_faible ?? 20
		const piles = etats
			.filter((e) => e.attributes.device_class === 'battery' && Number(e.state) < seuilPile)
			.map((e) => `${e.attributes.friendly_name ?? e.entity_id} (${e.state} %)`)
		const entites = config.entites ?? {}
		const sm = systemMonitor(etats)
		const sauvegarde = sauvegardesHA(etats, config.sauvegardes ?? {})
		const choisir = (cle) => valeur(entites[cle]) ?? sm[cle]
		const mesures = {
			version: infos.version,
			cpu: choisir('cpu'),
			memoire: choisir('memoire'),
			temperature: choisir('temperature'),
			disques: sm.disques,
			sauvegardes: sauvegarde ? [sauvegarde] : null,
			info: sm.trouve ? null : 'Processeur, mémoire et disques : ajouter l\'intégration System Monitor dans Home Assistant',
			mises_a_jour: majs,
			piles_faibles: piles,
		}
		const alertes = []
		if (majs.length) alertes.push({niveau: 'attention', texte: `${nom} : ${majs.length} mise(s) à jour en attente`})
		if (piles.length) alertes.push({niveau: 'attention', texte: `${nom} : ${piles.length} pile(s) faible(s)`})
		if (sauvegarde?.probleme) alertes.push({niveau: sauvegarde.etat, texte: `${nom} : sauvegarde, ${sauvegarde.probleme}`})
		return carte({nom, lien: config.url, mesures, alertes, applications})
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
