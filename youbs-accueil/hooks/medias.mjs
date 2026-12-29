// Onglet Medias : administration d'Immich (NAS), Jellyfin et Music Assistant (Umbrel).
// L'app ne fait que lire. Les cles d'API restent ici, cote serveur.
const DELAI_MS = 8000

export async function lire(url, options = {}) {
	let reponse
	try {
		reponse = await fetch(url, {...options, signal: AbortSignal.timeout(DELAI_MS)})
	} catch (erreur) {
		// « fetch failed » seul ne dit rien : on donne l'adresse et la cause (port ferme, nom inconnu...)
		const cause = erreur.cause?.code ?? erreur.cause?.message ?? erreur.name
		const texte = {ECONNREFUSED: 'port fermé', ENOTFOUND: 'nom introuvable', EHOSTUNREACH: 'machine injoignable', TimeoutError: 'pas de réponse en 8 s'}[cause] ?? cause
		throw new Error(`${new URL(url).host} : ${texte}`)
	}
	if (reponse.status === 401 || reponse.status === 403)
		throw new Error(`clé d'API refusée (${reponse.status}) sur ${new URL(url).pathname}`)
	if (!reponse.ok)
		throw Object.assign(new Error(`${reponse.status} ${reponse.statusText} sur ${new URL(url).pathname}`), {statut: reponse.status})
	return reponse.json()
}

export const base = (url) => String(url ?? '').replace(/\/+$/, '')
export const date = (v) => (v ? Date.parse(v) || null : null)
const JOUR = 86_400_000

export function carte(donnees) {
	const alertes = donnees.alertes ?? []
	const etat = alertes.some((a) => a.niveau === 'erreur') ? 'erreur' : alertes.some((a) => a.niveau === 'attention') ? 'attention' : 'ok'
	return {etat, maj: Date.now(), ...donnees, alertes}
}
export const enErreur = (cle, nom, lien, erreur) =>
	carte({cle, nom, lien, alertes: [{niveau: 'erreur', texte: `${nom} injoignable : ${erreur.message ?? erreur}`}]})
const nonConfigure = (cle, nom, quoi) => ({cle, nom, etat: null, info: `À configurer : ${quoi} dans config.yaml (partie medias)`})

// ---------- Immich ----------

const MOBILE = /android|ios|iphone|ipad/i

export async function immich(config) {
	const nom = config.nom ?? 'Immich'
	const lien = config.lien ?? config.url
	if (!config.url || !config.cle_api) return nonConfigure('immich', nom, 'url et cle_api')
	const api = (chemin) => lire(`${base(config.url)}/api${chemin}`, {headers: {'x-api-key': config.cle_api, accept: 'application/json'}})
	try {
		const [stats, utilisateurs, version] = await Promise.all([
			api('/server/statistics'),
			api('/admin/users'),
			api('/server/version').catch(() => null),
		])
		// Files de taches : /queues depuis la v2.4, /jobs avant
		let files = await api('/queues').catch(() => null)
		if (Array.isArray(files)) files = files.map((f) => ({nom: f.name, pause: f.isPaused, ...f.statistics}))
		else {
			const anciennes = await api('/jobs').catch(() => null)
			files = anciennes
				? Object.entries(anciennes).map(([n, f]) => ({nom: n, pause: f.queueStatus?.isPaused, ...f.jobCounts}))
				: null
		}
		const usage = new Map((stats.usageByUser ?? []).map((u) => [u.userId, u]))
		const sessions = await Promise.all(
			utilisateurs.map((u) => api(`/admin/users/${encodeURIComponent(u.id)}/sessions`).catch(() => null)),
		)
		const limite = (config.alerte_mobile_j ?? 7) * JOUR
		const alertes = []
		const liste = utilisateurs
			.filter((u) => !u.deletedAt)
			.map((u, i) => {
				const s = usage.get(u.id) ?? {}
				const appareils = (sessions[i] ?? [])
					.map((x) => ({
						// L'app mobile ne remplit pas le type d'appareil, seulement le systeme
						type: x.deviceType || (x.appVersion ? 'App mobile' : 'Appareil'),
						systeme: (x.deviceOS || '').replace(/^android/i, 'Android').replace(/^ios/i, 'iOS'),
						version_app: x.appVersion ?? null,
						mobile: MOBILE.test(`${x.deviceType} ${x.deviceOS}`),
						t: date(x.updatedAt) ?? date(x.createdAt),
					}))
					.sort((a, b) => (b.t ?? 0) - (a.t ?? 0))
					// Une ligne par appareil (meme type et meme systeme) : seulement sa derniere connexion
					.filter((x, k, liste) => liste.findIndex((y) => y.type === x.type && y.systeme === x.systeme) === k)
				const dernierMobile = appareils.find((a) => a.mobile)
				const mobileAncien = dernierMobile?.t && Date.now() - dernierMobile.t > limite
				if (mobileAncien)
					alertes.push({
						niveau: 'attention',
						texte: `Immich : le mobile de ${u.name || u.email} ne s'est pas connecté depuis ${Math.floor((Date.now() - dernierMobile.t) / JOUR)} jours (sauvegarde des photos arrêtée ?)`,
					})
				return {
					nom: u.name || u.email,
					admin: !!u.isAdmin,
					photos: s.photos ?? null,
					videos: s.videos ?? null,
					usage: s.usage ?? u.quotaUsageInBytes ?? null,
					quota: s.quotaSizeInBytes ?? u.quotaSizeInBytes ?? null,
					appareils,
					etat: mobileAncien ? 'attention' : 'ok',
					sessions_lisibles: sessions[i] != null,
				}
			})
			.sort((a, b) => (b.usage ?? 0) - (a.usage ?? 0))
		if (sessions.every((s) => s == null) && utilisateurs.length)
			alertes.push({niveau: 'attention', texte: "Immich : appareils illisibles, ajouter le droit adminSession.read à la clé d'API"})
		const enEchec = (files ?? []).filter((f) => f.failed > 0)
		if (enEchec.length)
			alertes.push({
				niveau: 'attention',
				texte: `Immich : ${enEchec.reduce((n, f) => n + f.failed, 0)} tâche(s) en échec (${enEchec.map((f) => f.nom).join(', ')})`,
			})
		return carte({
			cle: 'immich',
			nom,
			lien,
			version: version ? `${version.major}.${version.minor}.${version.patch}` : null,
			totaux: {photos: stats.photos, videos: stats.videos, usage: stats.usage},
			utilisateurs: liste,
			files: (files ?? [])
				.filter((f) => f.active || f.waiting || f.failed || f.paused || f.delayed)
				.map((f) => ({nom: f.nom, actives: f.active ?? 0, attente: (f.waiting ?? 0) + (f.delayed ?? 0), echecs: f.failed ?? 0, pause: !!f.pause})),
			alertes,
		})
	} catch (erreur) {
		return enErreur('immich', nom, lien, erreur)
	}
}

// ---------- Jellyfin ----------

const TICKS = 10_000_000 // 100 ns -> s

export async function jellyfin(config) {
	const nom = config.nom ?? 'Jellyfin'
	const lien = config.lien ?? config.url
	if (!config.url || !config.cle_api) return nonConfigure('jellyfin', nom, 'url et cle_api')
	const entetes = {authorization: `MediaBrowser Token="${config.cle_api}"`, accept: 'application/json'}
	const api = (chemin) => lire(`${base(config.url)}${chemin}`, {headers: entetes})
	try {
		const [info, utilisateurs, appareils, sessions, comptes, taches] = await Promise.all([
			api('/System/Info'),
			api('/Users'),
			api('/Devices').catch(() => null),
			api('/Sessions?activeWithinSeconds=900').catch(() => []),
			api('/Items/Counts').catch(() => null),
			api('/ScheduledTasks?isHidden=false').catch(() => []),
		])
		const alertes = []
		const lectures = sessions
			.filter((s) => s.NowPlayingItem)
			.map((s) => {
				const i = s.NowPlayingItem
				const duree = i.RunTimeTicks ? i.RunTimeTicks / TICKS : null
				const position = s.PlayState?.PositionTicks ? s.PlayState.PositionTicks / TICKS : null
				return {
					utilisateur: s.UserName ?? '',
					titre: i.SeriesName ? `${i.SeriesName} · ${i.Name}` : i.Name,
					type: i.Type,
					appareil: [s.DeviceName, s.Client].filter(Boolean).join(' · '),
					pause: !!s.PlayState?.IsPaused,
					transcodage: s.PlayState?.PlayMethod === 'Transcode',
					progression: duree && position != null ? Math.round((100 * position) / duree) : null,
				}
			})
		const echecs = (taches ?? []).filter((t) => t.LastExecutionResult?.Status === 'Failed')
		if (echecs.length)
			alertes.push({niveau: 'attention', texte: `Jellyfin : tâche(s) en échec (${echecs.map((t) => t.Name).join(', ')})`})
		return carte({
			cle: 'jellyfin',
			nom,
			lien,
			version: info.Version ?? null,
			nouvelle: info.HasUpdateAvailable ? 'disponible' : null,
			lectures,
			utilisateurs: utilisateurs
				.map((u) => ({
					nom: u.Name,
					admin: !!u.Policy?.IsAdministrator,
					desactive: !!u.Policy?.IsDisabled,
					t: date(u.LastActivityDate) ?? date(u.LastLoginDate),
				}))
				.sort((a, b) => (b.t ?? 0) - (a.t ?? 0)),
			appareils: (appareils?.Items ?? [])
				.map((d) => ({
					nom: d.Name,
					application: [d.AppName, d.AppVersion].filter(Boolean).join(' '),
					utilisateur: d.LastUserName ?? '',
					t: date(d.DateLastActivity),
				}))
				.sort((a, b) => (b.t ?? 0) - (a.t ?? 0)),
			bibliotheque: comptes
				? {films: comptes.MovieCount, series: comptes.SeriesCount, episodes: comptes.EpisodeCount, albums: comptes.AlbumCount, morceaux: comptes.SongCount}
				: null,
			alertes,
		})
	} catch (erreur) {
		return enErreur('jellyfin', nom, lien, erreur)
	}
}

// ---------- Music Assistant ----------

export async function musicAssistant(config) {
	const nom = config.nom ?? 'Music Assistant'
	const lien = config.lien ?? config.url
	if (!config.url || !config.jeton) return nonConfigure('music_assistant', nom, 'url et jeton')
	let numero = 0
	const commande = (cmd, args) =>
		lire(`${base(config.url)}/api`, {
			method: 'POST',
			headers: {authorization: `Bearer ${config.jeton}`, 'content-type': 'application/json', accept: 'application/json'},
			body: JSON.stringify({command: cmd, message_id: String(++numero), ...(args ? {args} : {})}),
		})
	try {
		const [info, lecteurs, fournisseurs] = await Promise.all([
			lire(`${base(config.url)}/info`).catch(() => null),
			commande('players/all'),
			commande('providers').catch(() => []),
		])
		// Nombre d'elements de la bibliotheque, si la version le permet
		const compter = (type) => commande(`music/${type}/count`).catch(() => null)
		const [artistes, albums, morceaux, podcasts] = await Promise.all([compter('artists'), compter('albums'), compter('tracks'), compter('podcasts')])
		// Les episodes ne sont pas dans la base : chaque podcast donne son nombre total d'episodes
		let episodes = null
		if (podcasts) {
			const liste = await commande('music/podcasts/library_items', {limit: 1000}).catch(() => null)
			if (Array.isArray(liste)) episodes = liste.reduce((n, p) => n + (p.total_episodes ?? 0), 0)
		}
		const alertes = []
		const listeFournisseurs = (fournisseurs ?? [])
			.filter((f) => f.type !== 'core' && f.type !== 'plugin')
			.map((f) => ({nom: f.name ?? f.domain, type: f.type, disponible: f.available !== false}))
			.sort((a, b) => a.disponible - b.disponible || a.nom.localeCompare(b.nom, 'fr'))
		const enPanne = listeFournisseurs.filter((f) => !f.disponible)
		if (enPanne.length)
			alertes.push({niveau: 'attention', texte: `Music Assistant : ${enPanne.map((f) => f.nom).join(', ')} indisponible(s)`})
		const etatLecture = (p) => p.playback_state ?? p.state ?? null
		return carte({
			cle: 'music_assistant',
			nom,
			lien,
			version: info?.server_version ?? null,
			lecteurs: (lecteurs ?? [])
				.filter((p) => p.enabled !== false && !p.hidden)
				.map((p) => {
					const m = p.current_media ?? null
					return {
						nom: p.display_name ?? p.name ?? p.player_id,
						disponible: p.available !== false,
						allume: p.powered !== false,
						etat: etatLecture(p),
						volume: p.volume_muted ? 0 : (p.volume_level ?? null),
						titre: m ? [m.artist, m.title].filter(Boolean).join(' – ') : null,
						groupe: p.type === 'group' || p.type === 'sync_group',
					}
				})
				.sort((a, b) => (b.etat === 'playing') - (a.etat === 'playing') || b.disponible - a.disponible || a.nom.localeCompare(b.nom, 'fr')),
			fournisseurs: listeFournisseurs,
			bibliotheque: [artistes, albums, morceaux].some((v) => typeof v === 'number') ? {artistes, albums, morceaux, podcasts, episodes} : null,
			alertes,
		})
	} catch (erreur) {
		return enErreur('music_assistant', nom, lien, erreur)
	}
}

// ---------- Collecte de l'onglet ----------

export async function collecter(config = {}) {
	const [i, j, m] = await Promise.all([
		immich(config.immich ?? {}),
		jellyfin(config.jellyfin ?? {}),
		musicAssistant(config.music_assistant ?? {}),
	])
	const cartes = [i, j, m]
	return {
		maj: Date.now(),
		cartes,
		alertes: cartes.flatMap((c) => (c.alertes ?? []).map((a) => ({...a, source: c.nom}))),
	}
}
