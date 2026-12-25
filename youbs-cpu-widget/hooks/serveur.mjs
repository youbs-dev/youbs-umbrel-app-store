// Mesures du processeur pour le widget umbrelOS. Aucune dependance.
// Ce fichier est dans hooks/ car une mise a jour d'Umbrel ne recopie que
// docker-compose.yml, umbrel-app.yml et hooks/. Umbrel ne l'execute pas :
// c'est le conteneur qui le lance.
import {createServer} from 'node:http'
import {readFileSync, readdirSync} from 'node:fs'

const HWMON = process.env.HWMON_DIR ?? '/sys/class/hwmon'
const RAPL = process.env.RAPL_DIR ?? '/host/rapl/intel-rapl:0'
const PROC = process.env.PROC_DIR ?? '/proc'
const PORT = Number(process.env.PORT ?? 3000)
const PERIODE_MS = Number(process.env.PERIODE_MS ?? 5000)

const lire = (chemin) => readFileSync(chemin, 'utf8').trim()

// Renvoie null au lieu d'echouer : une mesure absente n'empeche pas les autres.
const erreurs = new Set()
function essayer(nom, mesure) {
	try {
		const valeur = mesure()
		erreurs.delete(nom)
		return valeur
	} catch (erreur) {
		if (!erreurs.has(nom)) console.error(`${nom} indisponible : ${erreur.message}`)
		erreurs.add(nom)
		return null
	}
}

// Capteur coretemp d'Intel, « Package id 0 » : le processeur entier.
function temperature() {
	for (const puce of readdirSync(HWMON)) {
		const dossier = `${HWMON}/${puce}`
		if (lire(`${dossier}/name`) !== 'coretemp') continue
		for (const fichier of readdirSync(dossier)) {
			if (!/^temp\d+_label$/.test(fichier)) continue
			if (!lire(`${dossier}/${fichier}`).startsWith('Package')) continue
			return Number(lire(`${dossier}/${fichier.replace('_label', '_input')}`)) / 1000
		}
	}
	throw new Error('capteur coretemp introuvable')
}

const energie = () => ({uj: Number(lire(`${RAPL}/energy_uj`)), ms: performance.now()})

// Le compteur RAPL est cumulatif et repart de zero apres max_energy_range_uj.
function watts(avant, apres) {
	let ecart = apres.uj - avant.uj
	if (ecart < 0) ecart += Number(lire(`${RAPL}/max_energy_range_uj`))
	return ecart / 1000 / (apres.ms - avant.ms)
}

function tempsCpu() {
	const [user, nice, system, idle, iowait, irq, softirq, steal] = lire(`${PROC}/stat`)
		.split('\n')[0].split(/\s+/).slice(1).map(Number)
	const inactif = idle + iowait
	return {inactif, total: inactif + user + nice + system + irq + softirq + steal}
}

const mesures = {temperature: null, watts: null, charge: null}
let energieAvant = essayer('Consommation', energie)
let cpuAvant = essayer('Charge', tempsCpu)

function mesurer() {
	mesures.temperature = essayer('Temperature', temperature)

	const energieApres = essayer('Consommation', energie)
	mesures.watts = energieAvant && energieApres ? watts(energieAvant, energieApres) : null
	energieAvant = energieApres

	const cpuApres = essayer('Charge', tempsCpu)
	const total = cpuAvant && cpuApres ? cpuApres.total - cpuAvant.total : 0
	mesures.charge = total > 0 ? 100 * (1 - (cpuApres.inactif - cpuAvant.inactif) / total) : null
	cpuAvant = cpuApres
}

const nombre = (valeur, decimales = 0) =>
	valeur === null || valeur === undefined
		? '–'
		: valeur.toLocaleString('fr-FR', {minimumFractionDigits: decimales, maximumFractionDigits: decimales})

const elements = () => [
	{title: 'Charge', text: nombre(mesures.charge), subtext: '%'},
	{title: 'Température', text: nombre(mesures.temperature), subtext: '°C'},
	{title: 'Puissance', text: nombre(mesures.watts, 1), subtext: 'W'},
]

// Meme presentation que les widgets Storage et Memory d'umbrelOS.
const widget = () => ({
	type: 'text-with-progress',
	// refresh est obligatoire dans la reponse : umbrelOS le lit ici.
	refresh: '5s',
	link: '/utilisation',
	title: 'CPU',
	text: `${nombre(mesures.charge)} %`,
	progressLabel: `${nombre(mesures.temperature)} °C · ${nombre(mesures.watts, 1)} W`,
	progress: Number(((mesures.charge ?? 0) / 100).toFixed(2)),
})

// umbrelOS ouvre toujours le lien d'un widget d'application dans un nouvel
// onglet, sur le port de l'application. Cette page affiche « Utilisation en
// direct » dans l'onglet d'Umbrel puis se ferme. Sans acces a cet onglet, elle
// y va elle-meme.
const utilisation = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>Utilisation en direct</title>
<style>body{background:#111}</style></head><body><script>
const cible = location.protocol + '//' + location.hostname + '/?dialog=live-usage&live-usage-tab=cpu'
if (window.opener) {
	window.opener.location.href = cible
	window.close()
} else {
	location.replace(cible)
}
</script></body></html>`

const page = () => `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="refresh" content="5"><title>Widget CPU</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111;color:#eee;font:16px system-ui}
dl{display:grid;grid-template-columns:1fr 1fr;gap:32px 48px}dt{color:#aaa}dd{margin:4px 0 0;font-size:36px}
small{font-size:18px;color:#aaa}</style></head><body><dl>${elements()
	.map((e) => `<div><dt>${e.title}</dt><dd>${e.text} <small>${e.subtext}</small></dd></div>`)
	.join('')}</dl></body></html>`

createServer((requete, reponse) => {
	if (requete.url === '/widgets/cpu') {
		reponse.setHeader('content-type', 'application/json; charset=utf-8')
		reponse.end(JSON.stringify(widget()))
	} else if (requete.url === '/utilisation') {
		reponse.setHeader('content-type', 'text/html; charset=utf-8')
		reponse.end(utilisation)
	} else if (requete.url === '/') {
		reponse.setHeader('content-type', 'text/html; charset=utf-8')
		reponse.end(page())
	} else {
		reponse.statusCode = 404
		reponse.end()
	}
}).listen(PORT, () => console.log(`Widget CPU sur le port ${PORT}`))

setTimeout(mesurer, Math.min(1000, PERIODE_MS))
setInterval(mesurer, PERIODE_MS)
