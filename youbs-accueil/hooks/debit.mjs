// Test de debit avec Speedtest CLI d'Ookla (gratuit pour un usage personnel).
// Le programme est telecharge au premier test dans le dossier de donnees de l'app.
import {execFile} from 'node:child_process'
import {existsSync, mkdirSync, readFileSync, writeFileSync, renameSync} from 'node:fs'
import {promisify} from 'node:util'

const executer = promisify(execFile)
const DONNEES = process.env.DATA_DIR ?? '/data'
const DOSSIER = `${DONNEES}/speedtest`
const PROGRAMME = `${DOSSIER}/speedtest`
const RESULTATS = `${DONNEES}/debit.json`
const VERSION = '1.2.0'
const CONSERVATION_MS = 30 * 24 * 3600 * 1000
const ARCHITECTURES = {x64: 'x86_64', arm64: 'aarch64'}

let resultats = []
try {
	resultats = JSON.parse(readFileSync(RESULTATS, 'utf8'))
} catch {}

export const etat = {enCours: false, erreur: null, prochain: null}

async function installer() {
	if (existsSync(PROGRAMME)) return
	const arch = ARCHITECTURES[process.arch]
	if (!arch) throw new Error(`processeur ${process.arch} non pris en charge`)
	mkdirSync(DOSSIER, {recursive: true})
	const url = `https://install.speedtest.net/app/cli/ookla-speedtest-${VERSION}-linux-${arch}.tgz`
	console.log(`Téléchargement de Speedtest CLI : ${url}`)
	const reponse = await fetch(url)
	if (!reponse.ok) throw new Error(`téléchargement de Speedtest CLI : ${reponse.status}`)
	writeFileSync(`${DOSSIER}/speedtest.tgz`, Buffer.from(await reponse.arrayBuffer()))
	await executer('tar', ['-xzf', `${DOSSIER}/speedtest.tgz`, '-C', DOSSIER, 'speedtest'])
}

function enregistrer() {
	const limite = Date.now() - CONSERVATION_MS
	resultats = resultats.filter((r) => r.t >= limite)
	writeFileSync(`${RESULTATS}.tmp`, JSON.stringify(resultats))
	renameSync(`${RESULTATS}.tmp`, RESULTATS)
}

export async function tester() {
	if (etat.enCours) return
	etat.enCours = true
	try {
		await installer()
		const {stdout} = await executer(
			PROGRAMME,
			['--accept-license', '--accept-gdpr', '--format=json', '--progress=no'],
			{timeout: 120_000, env: {...process.env, HOME: DOSSIER}},
		)
		const r = JSON.parse(stdout)
		// bandwidth est en octets par seconde
		resultats.push({
			t: Date.now(),
			descendant: (r.download.bandwidth * 8) / 1e6,
			montant: (r.upload.bandwidth * 8) / 1e6,
			latence: r.ping.latency,
			gigue: r.ping.jitter,
			serveur: `${r.server?.name ?? ''} (${r.server?.location ?? ''})`,
			octets: (r.download.bytes ?? 0) + (r.upload.bytes ?? 0),
		})
		enregistrer()
		etat.erreur = null
	} catch (erreur) {
		etat.erreur = erreur.message
		console.error(`Test de débit en échec : ${erreur.message}`)
	} finally {
		etat.enCours = false
	}
}

// Premier test a l'heure ronde suivante (plus une minute au hasard), puis toutes les N heures.
let minuterie = null
let frequenceActuelle = null
export function planifier(config) {
	const frequence = config?.actif === false ? null : (config?.frequence_h ?? 4)
	if (frequence === frequenceActuelle) return
	frequenceActuelle = frequence
	clearTimeout(minuterie)
	etat.prochain = null
	if (!frequence) return
	const programmer = () => {
		const periode = frequence * 3600 * 1000
		const dernier = resultats.at(-1)?.t ?? 0
		let prochain = Math.max(Date.now() + 60_000, dernier + periode)
		prochain = Math.ceil(prochain / 3600_000) * 3600_000 + Math.floor(Math.random() * 10) * 60_000
		etat.prochain = prochain
		minuterie = setTimeout(async () => {
			await tester()
			programmer()
		}, prochain - Date.now())
	}
	programmer()
}

export function resume(config) {
	const derniers = resultats.slice(-1)[0] ?? null
	const abonnement = config?.abonnement_mbps ?? {}
	const port = config?.port_reseau_mbps ?? Infinity
	const plafond = {
		descendant: Math.min(abonnement.descendant ?? Infinity, port),
		montant: Math.min(abonnement.montant ?? Infinity, port),
	}
	const pct = config?.alerte_sous_pct ?? 50
	const sept = resultats.filter((r) => r.t >= Date.now() - 7 * 24 * 3600 * 1000)
	const alertes = []
	const lents = resultats.slice(-2)
	if (
		lents.length === 2 &&
		Number.isFinite(plafond.descendant) &&
		lents.every((r) => r.descendant < (plafond.descendant * pct) / 100)
	)
		alertes.push({niveau: 'attention', texte: `Débit internet sous ${pct} % du maximum sur les deux derniers tests`})
	if (etat.erreur) alertes.push({niveau: 'attention', texte: `Test de débit en échec : ${etat.erreur}`})
	return {
		nom: 'Débit internet',
		etat: alertes.length ? 'attention' : 'ok',
		maj: derniers?.t ?? null,
		mesures: {dernier: derniers, plafond, enCours: etat.enCours, prochain: etat.prochain},
		// Tout l'historique garde (30 jours) : la page choisit la periode affichee (24 h, 7 j, 30 j)
		historique: resultats.map((r) => ({t: r.t, descendant: r.descendant, montant: r.montant, latence: r.latence ?? null})),
		alertes,
	}
}
