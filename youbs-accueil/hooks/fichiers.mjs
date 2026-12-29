// Onglet Fichiers maison : derniers documents modifies dans Paperless-ngx et derniers medias
// ajoutes a Jellyfin. L'app ne fait que lire. Le jeton et la cle restent ici, cote serveur.
import http from 'node:http'
import https from 'node:https'
import {base, carte, date, enErreur, lire} from './medias.mjs'

const nombre = (v) => Math.min(Math.max(Math.trunc(Number(v)) || 10, 1), 50)
const nonConfigure = (cle, nom, quoi) => ({cle, nom, etat: null, info: `À configurer : ${quoi} dans config.yaml`})

// ---------- Paperless-ngx ----------

// fetch ignore l'en-tete Host : cette lecture passe donc par node:http
function lireAvecHote(adresse, headers) {
	const {protocol, pathname} = new URL(adresse)
	return new Promise((resoudre, rejeter) => {
		const requete = (protocol === 'https:' ? https : http).get(adresse, {headers, signal: AbortSignal.timeout(8000)}, (reponse) => {
			const morceaux = []
			reponse.on('data', (m) => morceaux.push(m))
			reponse.on('error', rejeter)
			reponse.on('end', () => {
				const code = reponse.statusCode
				if (code === 401 || code === 403) return rejeter(new Error(`clé d'API refusée (${code}) sur ${pathname}`))
				if (code === 400) return rejeter(new Error(`nom d'hôte ${headers.host} refusé (400) : mettre dans « lien » l'adresse utilisée dans le navigateur`))
				if (code !== 200) return rejeter(new Error(`${code} ${reponse.statusMessage} sur ${pathname}`))
				try {
					resoudre(JSON.parse(Buffer.concat(morceaux).toString('utf8')))
				} catch {
					rejeter(new Error(`réponse illisible sur ${pathname}`))
				}
			})
		})
		requete.on('error', rejeter)
	})
}

export async function paperless(config, limite) {
	const nom = config.nom ?? 'Paperless'
	const lien = base(config.lien ?? config.url)
	if (!config.url || !config.jeton) return nonConfigure('paperless', nom, 'url et jeton (partie fichiers_maison > paperless)')
	try {
		// Seulement les champs affiches : ni le contenu ni les notes des documents ne sont demandes
		const champs = 'id,title,added,modified'
		const adresse = `${base(config.url)}/api/documents/?ordering=-modified&page_size=${limite}&fields=${champs}`
		const headers = {authorization: `Token ${config.jeton}`, accept: 'application/json'}
		// Si PAPERLESS_URL ou PAPERLESS_ALLOWED_HOSTS est regle, Paperless refuse (400) les autres noms, dont
		// host.docker.internal : on se presente alors avec le nom du lien, celui utilise dans le navigateur.
		const reponse = await lire(adresse, {headers}).catch((erreur) => {
			if (erreur.statut !== 400) throw erreur
			return lireAvecHote(adresse, {...headers, host: new URL(lien).host})
		})
		return carte({
			cle: 'paperless',
			nom,
			lien,
			total: reponse.count ?? null,
			elements: (reponse.results ?? []).map((d) => {
				const ajoute = date(d.added)
				const modifie = date(d.modified)
				return {
					titre: d.title || `Document ${d.id}`,
					// Paperless enregistre un document en plusieurs fois : juste apres l'ajout, il est encore « ajoute »
					detail: ajoute && modifie && modifie - ajoute > 10 * 60_000 ? 'modifié' : 'ajouté',
					t: modifie ?? ajoute,
					lien: `${lien}/documents/${encodeURIComponent(d.id)}/details`,
				}
			}),
		})
	} catch (erreur) {
		return enErreur('paperless', nom, lien, erreur)
	}
}

// ---------- Jellyfin (meme adresse et meme cle que l'onglet Medias) ----------

const TYPES = {Movie: 'film', Episode: 'épisode', MusicAlbum: 'album', MusicVideo: 'clip', Video: 'vidéo', AudioBook: 'livre audio', Book: 'livre'}
const numero = (e) =>
	e.ParentIndexNumber != null && e.IndexNumber != null
		? `S${String(e.ParentIndexNumber).padStart(2, '0')}E${String(e.IndexNumber).padStart(2, '0')}`
		: null

// Une saison ajoutee d'un coup ne doit pas remplir la liste : une ligne par serie et par jour
export function regrouper(items) {
	const groupes = new Map()
	for (const i of items) {
		const t = date(i.DateCreated)
		const cle = i.Type === 'Episode' && i.SeriesId ? `${i.SeriesId} ${t ? new Date(t).toDateString() : ''}` : i.Id
		if (groupes.has(cle)) groupes.get(cle).episodes.push(i)
		else groupes.set(cle, {premier: i, t, episodes: [i]})
	}
	return [...groupes.values()].map(({premier: i, t, episodes}) => {
		if (i.Type !== 'Episode')
			return {id: i.Id, t, titre: i.Name, detail: [TYPES[i.Type] ?? i.Type, i.AlbumArtist, i.ProductionYear].filter(Boolean).join(' · ')}
		if (episodes.length > 1) return {id: i.SeriesId, t, titre: i.SeriesName ?? i.Name, detail: `${episodes.length} épisodes`}
		return {id: i.Id, t, titre: i.SeriesName ?? i.Name, detail: ['épisode', numero(i), i.SeriesName && i.Name].filter(Boolean).join(' · ')}
	})
}

export async function jellyfin(config, limite) {
	const nom = config.nom ?? 'Jellyfin'
	const lien = base(config.lien ?? config.url)
	if (!config.url || !config.cle_api) return nonConfigure('jellyfin', nom, 'url et cle_api (partie medias > jellyfin)')
	try {
		const parametres = new URLSearchParams({
			recursive: 'true',
			sortBy: 'DateCreated',
			sortOrder: 'Descending',
			includeItemTypes: Object.keys(TYPES).join(','),
			excludeLocationTypes: 'Virtual', // sans les episodes annonces mais absents du disque
			fields: 'DateCreated',
			enableImages: 'false',
			enableUserData: 'false',
			enableTotalRecordCount: 'false',
			limit: '300',
		})
		const reponse = await lire(`${base(config.url)}/Items?${parametres}`, {
			headers: {authorization: `MediaBrowser Token="${config.cle_api}"`, accept: 'application/json'},
		})
		return carte({
			cle: 'jellyfin',
			nom,
			lien,
			elements: regrouper(reponse.Items ?? [])
				.slice(0, limite)
				.map(({id, ...e}) => ({...e, lien: `${lien}/web/#/details?id=${encodeURIComponent(id)}`})),
		})
	} catch (erreur) {
		return enErreur('jellyfin', nom, lien, erreur)
	}
}

// ---------- Collecte de l'onglet ----------

export async function collecter(config = {}, medias = {}) {
	const limite = nombre(config.nombre)
	const cartes = await Promise.all([paperless(config.paperless ?? {}, limite), jellyfin(medias.jellyfin ?? {}, limite)])
	return {maj: Date.now(), cartes}
}
