// Page d'Accueil : choix du profil a la racine, tableau de bord sur /p/<profil>.
const contenu = document.getElementById('contenu')
const onglets = document.getElementById('onglets')
const qui = document.getElementById('qui')

// Tout texte venant d'une source passe par esc() avant d'aller dans le HTML.
const esc = (v) =>
	String(v ?? '').replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c])
const lienSur = (url) => (/^https?:\/\//i.test(url ?? '') ? esc(url) : null)
const nb = (v, d = 0) =>
	v == null || Number.isNaN(v) ? '–' : Number(v).toLocaleString('fr-FR', {minimumFractionDigits: d, maximumFractionDigits: d})
const heure = (t) => new Date(t).toLocaleTimeString('fr-FR', {hour: '2-digit', minute: '2-digit'})
const jourHeure = (t) =>
	new Date(t).toLocaleString('fr-FR', {weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'})
const debitTexte = (mbps) => (mbps >= 1000 ? `${nb(mbps / 1000, 2)} <small>Gbit/s</small>` : `${nb(mbps)} <small>Mbit/s</small>`)

const PARTIES = {
	admin: [
		['infrastructure', 'Infrastructure'],
		['medias', 'Médias'],
		['fichiers', 'Fichiers maison'],
	],
	media: [['medias', 'Médias']],
	fichiers: [['fichiers', 'Fichiers maison']],
}

async function api(chemin, options) {
	const r = await fetch(chemin, options)
	if (!r.ok) throw new Error((await r.json().catch(() => ({}))).erreur ?? r.statusText)
	return r.json()
}

// ---------- Choix du profil ----------

async function choixProfil() {
	onglets.innerHTML = ''
	const profils = await api('/api/profils')
	contenu.innerHTML = `
		<h1 class="titre-choix">Qui est là ?</h1>
		<div class="profils">${profils
			.map(
				(p) => `<a href="/p/${encodeURIComponent(p.id)}">
					<span class="avatar">${esc(String(p.nom ?? p.id).slice(0, 1).toUpperCase())}</span>
					<span>${esc(p.nom ?? p.id)}</span></a>`,
			)
			.join('')}</div>`
}

// ---------- Tableau de bord ----------

let minuterie = null
let profilAffiche = null

async function tableau(idProfil) {
	const profil = await api(`/api/p/${encodeURIComponent(idProfil)}`)
	localStorage.setItem('profil', profil.id)
	const parties = PARTIES[profil.role] ?? []
	const demandee = new URLSearchParams(location.search).get('partie')
	const partie = parties.find(([cle]) => cle === demandee)?.[0] ?? parties[0]?.[0]
	qui.textContent = profil.nom ?? profil.id
	onglets.innerHTML =
		parties.length > 1
			? parties
					.map(
						([cle, nom]) =>
							`<a href="?partie=${cle}" ${cle === partie ? 'aria-current="page"' : ''}>${esc(nom)}</a>`,
					)
					.join('')
			: ''

	clearTimeout(minuterie)
	if (partie === 'infrastructure') return infrastructure(profil.id)
	contenu.innerHTML = `<p class="bientot">La partie « ${esc(
		parties.find(([c]) => c === partie)?.[1] ?? '',
	)} » arrive dans une prochaine version.</p>`
}

async function infrastructure(idProfil) {
	profilAffiche = idProfil
	let donnees
	try {
		donnees = await api(`/api/p/${encodeURIComponent(idProfil)}/infrastructure`)
	} catch (erreur) {
		contenu.innerHTML = `<p class="erreur-texte">Impossible de lire l'état : ${esc(erreur.message)}</p>`
		minuterie = setTimeout(() => infrastructure(idProfil), 15000)
		return
	}
	// Garde les blocs « services » ouverts d'un rafraichissement a l'autre.
	const ouverts = new Set([...contenu.querySelectorAll('details[open]')].map((d) => d.dataset.cle))
	contenu.innerHTML = vueInfra(donnees)
	for (const d of contenu.querySelectorAll('details')) if (ouverts.has(d.dataset.cle)) d.open = true
	const bouton = contenu.querySelector('#tester')
	bouton?.addEventListener('click', async () => {
		bouton.disabled = true
		bouton.textContent = 'Test en cours…'
		await api(`/api/p/${encodeURIComponent(idProfil)}/debit/tester`, {method: 'POST'}).catch(() => {})
		minuterie = setTimeout(() => infrastructure(idProfil), 3000)
	})
	minuterie = setTimeout(() => infrastructure(idProfil), (donnees.rafraichissement_s ?? 15) * 1000)
}

function vueInfra(d) {
	return `
		${bandeau(d.alertes)}
		${section('serveurs', 'Serveurs', d.serveurs.map((s) => carteServeur(s, d.historique)).join(''), etatGlobal(d.serveurs))}
		${sectionServices(d.serveurs, d.liens)}
		${sectionSauvegardes(d.serveurs)}
		${section('reseau', 'Réseau et internet', `
			${d.reseau.pihole ? cartePihole(d.reseau.pihole, d.historique) : ''}
			${d.reseau.debit ? carteDebit(d.reseau.debit) : ''}`, etatGlobal([d.reseau.pihole, d.reseau.debit]))}
		<p class="discret" style="margin-top:24px;font-size:12px">Mis à jour à ${heure(d.maj)}</p>`
}

// Sections repliables. L'etat est garde dans le navigateur, pour chaque profil.
const cleMasquees = () => `sections-masquees:${localStorage.getItem('profil') ?? ''}`
const masquees = () => new Set(JSON.parse(localStorage.getItem(cleMasquees()) ?? '[]'))

// Etat d'une section : vert si tout va bien, orange au moindre probleme.
const etatGlobal = (elements) => {
	const etats = elements.filter(Boolean).map((e) => e.etat)
	return !etats.length ? null : etats.some((e) => e === 'erreur' || e === 'attention') ? 'attention' : 'ok'
}

function section(cle, titre, cartes, etat) {
	const masquee = masquees().has(cle)
	const puce = etat ? `<span class="point ${etat}" title="${etat === 'ok' ? 'Tout va bien' : 'Au moins un problème'}"></span>` : ''
	return `<section class="bloc${masquee ? ' replie' : ''}" data-section="${cle}">
		<div class="titre-section"><h2>${puce}${esc(titre)}</h2>
			<button class="replier" type="button" aria-expanded="${!masquee}">${masquee ? 'Afficher' : 'Masquer'}</button></div>
		<div class="grille">${cartes}</div></section>`
}

contenu.addEventListener('click', (evenement) => {
	const bouton = evenement.target.closest('button.replier')
	if (!bouton) return
	const bloc = bouton.closest('.bloc')
	const ensemble = masquees()
	const replie = bloc.classList.toggle('replie')
	replie ? ensemble.add(bloc.dataset.section) : ensemble.delete(bloc.dataset.section)
	localStorage.setItem(cleMasquees(), JSON.stringify([...ensemble]))
	bouton.textContent = replie ? 'Afficher' : 'Masquer'
	bouton.setAttribute('aria-expanded', String(!replie))
})

// Resume d'un groupe d'alertes : « 3 services hors ligne · 2 disques à surveiller »
function resumeAlertes(liste) {
	const familles = [
		[/ne répond pas$/, 'service(s) hors ligne'],
		[/^conteneur /, 'conteneur(s) arrêté(s)'],
		[/^disque /, 'disque(s) à surveiller'],
		[/^RAID /, 'RAID à vérifier'],
	]
	const comptes = new Map()
	const autres = []
	for (const a of liste) {
		const famille = familles.find(([re]) => re.test(a.detail))?.[1]
		if (famille) comptes.set(famille, (comptes.get(famille) ?? 0) + 1)
		else autres.push(a.detail)
	}
	return [...[...comptes].map(([famille, n]) => `${n} ${famille}`), ...autres].join(' · ')
}

const pire = (liste) => (liste.some((a) => a.niveau === 'erreur') ? 'erreur' : 'attention')

// Bandeau d'alertes, regroupe par serveur ou service, chaque groupe repliable.
// Une alerte « vue » sort du bandeau jusqu'a ce que son texte change.
function bandeau(alertes) {
	const actives = alertes.filter((a) => !a.vue)
	const vuesListe = alertes.filter((a) => a.vue)
	const pied = vuesListe.length
		? `<details class="alertes-vues" data-cle="alertes-vues"><summary>${vuesListe.length} alerte(s) déjà vue(s)</summary>
			<ul>${vuesListe
				.map((a) => `<li><span class="point ${a.niveau}"></span><span class="texte">${esc(a.texte)}</span><button type="button" class="petit" data-revoir="${esc(a.texte)}">Revoir</button></li>`)
				.join('')}</ul></details>`
		: ''
	if (!actives.length)
		return `<div class="bandeau ok"><span class="point ok"></span><div class="corps"><strong>Tout va bien</strong>
			<div class="discret">${vuesListe.length ? 'Aucune nouvelle alerte.' : 'Aucune alerte sur les serveurs, les services et le réseau.'}</div>${pied}</div></div>`
	const groupes = new Map()
	for (const a of actives) {
		if (!groupes.has(a.source)) groupes.set(a.source, [])
		groupes.get(a.source).push(a)
	}
	const blocs = [...groupes]
		.map(
			([source, liste]) => `<details class="groupe-alertes" data-cle="alertes-${esc(source)}">
				<summary><span class="point ${pire(liste)}"></span><span class="source">${esc(source)}</span><span class="resume">${esc(resumeAlertes(liste))}</span></summary>
				<ul>${liste
					.map((a) => `<li><span class="point ${a.niveau}"></span><span class="texte">${esc(a.detail)}</span><button type="button" class="petit" data-vu="${esc(a.texte)}">Vu</button></li>`)
					.join('')}</ul></details>`,
		)
		.join('')
	return `<div class="bandeau ${pire(actives)}"><span class="point ${pire(actives)}"></span><div class="corps">
		<div class="titre-bandeau"><strong>${actives.length} alerte${actives.length > 1 ? 's' : ''}</strong>
			<button type="button" class="petit" data-tout-vu>Tout marquer vu</button></div>
		${blocs}${pied}</div></div>`
}

contenu.addEventListener('click', async (evenement) => {
	const bouton = evenement.target.closest('button[data-vu], button[data-revoir], button[data-tout-vu]')
	if (!bouton || !profilAffiche) return
	bouton.disabled = true
	const action = bouton.hasAttribute('data-revoir') ? 'revoir' : 'vues'
	const corps = bouton.hasAttribute('data-tout-vu') ? {tout: true} : {texte: bouton.dataset.vu ?? bouton.dataset.revoir}
	await api(`/api/p/${encodeURIComponent(profilAffiche)}/alertes/${action}`, {
		method: 'POST',
		headers: {'content-type': 'application/json'},
		body: JSON.stringify(corps),
	}).catch(() => {})
	clearTimeout(minuterie)
	infrastructure(profilAffiche)
})

function entete(c, sous) {
	const lien = lienSur(c.lien)
	return `<div class="entete"><span class="point ${c.etat}"></span><h3>${esc(c.nom)}</h3>
		${lien ? `<a href="${lien}" target="_blank" rel="noopener">Ouvrir ↗</a>` : ''}</div>
		${sous ? `<div class="sous">${sous}</div>` : ''}`
}

// Mini-courbe des dernieres heures. Survol ou toucher : valeur et heure du point ;
// clic : minimum, moyenne et maximum de la periode (avec l'heure du pic).
const courbesOuvertes = new Set()

function courbe(points, max, options = {}) {
	const valeurs = points.filter((p) => p.v != null)
	if (valeurs.length < 2) return '<svg viewBox="0 0 100 28"></svg>'
	const t0 = valeurs[0].t
	const t1 = valeurs.at(-1).t
	const haut = max ?? (Math.max(...valeurs.map((p) => p.v)) * 1.1 || 1)
	const coords = valeurs.map((p) => [((p.t - t0) / (t1 - t0 || 1)) * 100, 27 - (Math.min(p.v, haut) / haut) * 25])
	const ligne = coords.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')
	const unite = options.unite ?? ''
	const d = options.decimales ?? 0
	const pic = valeurs.reduce((a, p) => (p.v > a.v ? p : a))
	const creux = valeurs.reduce((a, p) => (p.v < a.v ? p : a))
	const moyenne = valeurs.reduce((n, p) => n + p.v, 0) / valeurs.length
	const heures = Math.max(1, Math.round((t1 - t0) / 3600_000))
	const serieCompacte = JSON.stringify(valeurs.map((p) => [p.t, Math.round(p.v * 10) / 10]))
	return `<div class="courbe" data-serie="${esc(serieCompacte)}" data-unite="${esc(unite)}" data-decimales="${d}" data-haut="${haut}">
		<svg viewBox="0 0 100 28" preserveAspectRatio="none">
		<path d="${ligne}L100,28L0,28Z" fill="var(--accent)" opacity=".12"/>
		<path d="${ligne}" fill="none" stroke="var(--accent)" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>
		<span class="curseur" hidden></span><span class="bulle" hidden></span></div>
		<div class="detail-courbe">Sur ${heures} h : min ${nb(creux.v, d)}${unite} · moy. ${nb(moyenne, d)}${unite} · max ${nb(pic.v, d)}${unite} à ${heure(pic.t)}</div>`
}

function stat(libelle, valeur, unite, options = {}) {
	const ouvert = options.cle && courbesOuvertes.has(options.cle)
	return `<div class="stat ${options.alerte ? 'attention' : ''}${options.courbe?.includes('class="courbe"') ? ' avec-courbe' : ''}${ouvert ? ' deplie' : ''}" ${options.cle ? `data-courbe="${esc(options.cle)}"` : ''}><div class="libelle">${libelle}</div>
		<div class="valeur">${valeur}${unite ? `<small>${unite}</small>` : ''}</div>${options.sous ?? ''}${options.courbe ?? ''}</div>`
}

function pointCourbe(zone, evenement) {
	const serie = JSON.parse(zone.dataset.serie)
	const rect = zone.getBoundingClientRect()
	const x = Math.min(1, Math.max(0, (evenement.clientX - rect.left) / rect.width))
	const t = serie[0][0] + x * (serie.at(-1)[0] - serie[0][0])
	const [tp, v] = serie.reduce((a, p) => (Math.abs(p[0] - t) < Math.abs(a[0] - t) ? p : a))
	const xp = (tp - serie[0][0]) / (serie.at(-1)[0] - serie[0][0] || 1)
	const curseur = zone.querySelector('.curseur')
	const bulle = zone.querySelector('.bulle')
	curseur.hidden = bulle.hidden = false
	curseur.style.left = `${xp * 100}%`
	bulle.textContent = `${heure(tp)} · ${nb(v, Number(zone.dataset.decimales))}${zone.dataset.unite}`
	bulle.style.left = `${Math.min(Math.max(xp * 100, 18), 82)}%`
}

contenu.addEventListener('pointermove', (evenement) => {
	const zone = evenement.target.closest('.courbe')
	if (zone) pointCourbe(zone, evenement)
})
contenu.addEventListener('pointerdown', (evenement) => {
	const zone = evenement.target.closest('.courbe')
	if (zone) pointCourbe(zone, evenement)
})
contenu.addEventListener(
	'pointerleave',
	(evenement) => {
		const zone = evenement.target.closest?.('.courbe')
		if (!zone) return
		for (const el of zone.querySelectorAll('.curseur, .bulle')) el.hidden = true
	},
	true,
)
contenu.addEventListener('click', (evenement) => {
	const carte = evenement.target.closest('.stat.avec-courbe')
	if (!carte) return
	const cle = carte.dataset.courbe
	const ouvert = carte.classList.toggle('deplie')
	if (cle) ouvert ? courbesOuvertes.add(cle) : courbesOuvertes.delete(cle)
})

const serie = (historique, cle, champ) => historique.map((p) => ({t: p.t, v: p[cle]?.[champ] ?? null}))

function duree(secondes) {
	const j = Math.floor(secondes / 86400)
	const h = Math.floor((secondes % 86400) / 3600)
	return j ? `${j} j ${h} h` : `${h} h ${Math.floor((secondes % 3600) / 60)} min`
}

function carteServeur(c, historique) {
	const m = c.mesures ?? {}
	if (!Object.keys(m).length)
		return `<section class="carte erreur">${entete(c)}<p class="erreur-texte">${esc(c.alertes[0]?.texte ?? 'Aucune donnée')}</p></section>`

	const sous = [
		m.version && `Version ${esc(m.version)}`,
		m.uptime_s != null && `Allumé depuis ${duree(m.uptime_s)}`,
		m.uptime_texte && `Allumé depuis ${esc(m.uptime_texte)}`,
	]
		.filter(Boolean)
		.join(' · ')

	const stats = []
	if (m.cpu != null)
		stats.push(stat('Processeur', nb(m.cpu), '%', {cle: `${c.cle}-cpu`, courbe: courbe(serie(historique, c.cle, 'cpu'), 100, {unite: '\u00a0%'})}))
	if (m.temperature != null)
		stats.push(stat('Température', nb(m.temperature), '°C', {cle: `${c.cle}-temperature`, courbe: courbe(serie(historique, c.cle, 'temperature'), 100, {unite: '\u00a0°C'})}))
	if (m.memoire != null)
		stats.push(
			stat('Mémoire', nb(m.memoire), '%', {
				cle: `${c.cle}-memoire`,
				sous: m.memoire_go != null ? `<div class="discret" style="font-size:12px">${nb(m.memoire_go, 1)} / ${nb(m.memoire_total_go, 0)} Go</div>` : '',
				courbe: courbe(serie(historique, c.cle, 'memoire'), 100, {unite: '\u00a0%'}),
			}),
		)
	if (m.watts != null)
		stats.push(stat('Consommation CPU', nb(m.watts, 1), 'W', {cle: `${c.cle}-watts`, courbe: courbe(serie(historique, c.cle, 'watts'), null, {unite: '\u00a0W', decimales: 1})}))

	const disques = (m.disques ?? [])
		.map(
			(d) => `<div class="disque"><div class="ligne"><span title="${esc(d.chemin ?? d.nom)}">${esc(d.nom)}${d.externe ? ' <em class="etiquette">externe</em>' : ''}</span><span>${nb(d.pct)} %${d.total_go != null ? ` de ${nb(d.total_go >= 1000 ? d.total_go / 1000 : d.total_go, d.total_go >= 1000 ? 1 : 0)} ${d.total_go >= 1000 ? 'To' : 'Go'}` : ''}</span></div>
			<div class="barre ${d.pct >= 85 ? 'attention' : ''}"><span style="width:${Math.min(100, d.pct).toFixed(1)}%"></span></div>${santeVolume(c, d)}</div>`,
		)
		.join('')

	let ha = ''
	if (c.cle === 'homeassistant') {
		const lignes = []
		lignes.push(
			m.mises_a_jour?.length
				? `<details data-cle="ha-maj"><summary>${m.mises_a_jour.length} mise(s) à jour en attente</summary><ul class="liste">${m.mises_a_jour.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>`
				: '<div class="discret" style="font-size:13px">Aucune mise à jour en attente</div>',
		)
		if (m.piles_faibles?.length)
			lignes.push(
				`<details data-cle="ha-piles"><summary>${m.piles_faibles.length} pile(s) faible(s)</summary><ul class="liste">${m.piles_faibles.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>`,
			)
		if (m.info) lignes.push(`<div class="discret" style="font-size:12px">${esc(m.info)}</div>`)
		ha = lignes.join('')
	}

	return `<section class="carte ${c.etat}">${entete(c, sous)}
		${stats.length ? `<div class="stats">${stats.join('')}</div>` : ''}
		${disques}${blocSante(c)}${ha}</section>`
}

// Une ligne par disque (SMART) ; enfant : disque d'un RAID, en retrait.
function ligneDisque(d, enfant) {
	const detail = [
		d.type && esc(d.type),
		d.temperature != null && `${nb(d.temperature)} °C`,
		d.heures != null && `${nb(d.heures / 24 / 365, 1)} an(s)`,
		d.usure_pct != null && `usure ${nb(d.usure_pct)} %`,
	]
		.filter(Boolean)
		.join(' · ')
	const probleme = d.problemes?.length ? `<div class="probleme">${esc(d.problemes.join(', '))}</div>` : ''
	const nom = d.baie != null ? `Baie ${esc(d.baie)} · ${esc(d.modele)}` : esc(d.modele)
	return `<li${enfant ? ' class="enfant"' : ''}><span class="point ${d.etat}"></span><span class="nom" title="${esc(d.modele_complet ?? d.modele)} (${esc(d.peripherique)})">${nom}${probleme}</span><span class="info">${detail}</span></li>`
}

// Ligne d'un RAID suivie de ses disques en sous-groupe.
function lignesRaid(g, avecOccupation = true) {
	const detail = [
		g.niveau && esc(g.niveau.toUpperCase()),
		g.prevus != null && `${g.presents}/${g.prevus} disques`,
		avecOccupation && g.occupation && `${nb(g.occupation.pct)} % de ${g.occupation.total_go >= 1000 ? `${nb(g.occupation.total_go / 1000, 1)} To` : `${nb(g.occupation.total_go)} Go`}`,
		g.carte && !/^U+$/.test(g.carte) && (/^[U_]+$/.test(g.carte) ? `[${esc(g.carte)}]` : esc(g.carte)),
		g.reconstruction?.pct != null && `${esc(g.reconstruction.type)} ${nb(g.reconstruction.pct, 1)} %`,
	]
		.filter(Boolean)
		.join(' · ')
	const nom = avecOccupation ? g.occupation?.nom ?? g.nom : g.nom
	const enfants = (g.disques ?? []).map((d) => ligneDisque(d, true)).join('')
	return `<li class="raid"><span class="point ${g.etat}"></span><span class="nom" title="${esc(g.nom)}">RAID ${esc(nom)}</span><span class="info">${detail}</span></li>${enfants}`
}

const aSurveiller = (x) => x.etat === 'erreur' || x.etat === 'attention'

// Sante des disques qui portent un volume, sous sa barre de remplissage : le disque sur une ligne,
// ou le RAID avec ses disques en sous-groupe (deplie s'il y a quelque chose a surveiller).
function santeVolume(c, v) {
	if (!v.sante) return ''
	const disques = v.sante.disques.map((d) => `<ul class="services sante-volume">${ligneDisque(d, false)}</ul>`).join('')
	const raids = v.sante.raid
		.map((g) => {
			const ennuis = (g.disques ?? []).filter(aSurveiller).length
			const ligne = lignesRaid({...g, disques: []}, false).replace(/^<li class="raid">|<\/li>$/g, '')
			return `<details class="sante-volume" data-cle="raid-${c.cle}-${esc(g.nom)}" ${ennuis || aSurveiller(g) ? 'open' : ''}>
				<summary class="raid">${ligne}</summary>
				<ul class="services">${(g.disques ?? []).map((d) => ligneDisque(d, true)).join('')}</ul>
			</details>`
		})
		.join('')
	return raids + disques
}

// Disques et RAID qui ne portent aucun volume monte.
function blocSante(c) {
	const m = c.mesures ?? {}
	const disques = m.sante ?? []
	const raid = m.raid ?? []
	const rattache = (m.disques ?? []).some((v) => v.sante)
	if (!disques.length && !raid.length)
		return m.sante_info ? `<div class="discret" style="font-size:12px">Santé des disques : ${esc(m.sante_info)}</div>` : ''
	const tousDisques = [...disques, ...raid.flatMap((g) => g.disques ?? [])]
	const ennuis = [...tousDisques, ...raid].filter(aSurveiller).length
	return `<details data-cle="sante-${c.cle}" ${ennuis ? 'open' : ''}>
		<summary>${rattache ? 'Autres disques' : 'Santé des disques'} <span class="compte">${ennuis ? `<span style="color:var(--attention)">${ennuis} à surveiller</span> · ` : ''}${tousDisques.length} disque(s)${raid.length ? `, ${raid.length} RAID` : ''}</span></summary>
		<ul class="services">${raid.map((g) => lignesRaid(g)).join('')}${disques.map((d) => ligneDisque(d, false)).join('')}</ul>
		${m.sante_info ? `<div class="discret" style="font-size:12px">${esc(m.sante_info)}</div>` : ''}
	</details>`
}

// Section « Services » : une carte par serveur, avec les moniteurs d'Uptime Kuma
// et, pour ZimaOS, les conteneurs lus par Glances.
// ---------- Sauvegardes ----------

function ilYa(t) {
	const minutes = Math.round((Date.now() - t) / 60_000)
	if (minutes < 60) return `il y a ${minutes} min`
	const heures = Math.round(minutes / 60)
	return heures < 48 ? `il y a ${heures} h` : `il y a ${Math.round(heures / 24)} j`
}

const octets = (n) =>
	n == null ? '' : n >= 1e9 ? `${nb(n / 1e9, 1)} Go` : n >= 1e6 ? `${nb(n / 1e6, 1)} Mo` : n >= 1e3 ? `${nb(n / 1e3)} ko` : `${nb(n)} o`

// Sauvegardes d'applications rangees dans un dossier du NAS, un sous-dossier par application
function carteSauvegardesApplis(c) {
	const s = c.mesures.sauvegardes_applis
	const liste = [...s.liste].sort((a, b) => (a.etat === 'ok') - (b.etat === 'ok') || a.nom.localeCompare(b.nom, 'fr'))
	const anciennes = liste.filter((a) => a.etat !== 'ok').length
	const etat = s.erreur ? 'attention' : anciennes ? 'attention' : 'ok'
	const sous = s.erreur
		? esc(s.erreur)
		: `${esc(s.dossier)} · ${liste.length} application(s)${anciennes ? ` · <span style="color:var(--attention)">${anciennes} de plus de ${s.limite_j} j</span>` : ''}`
	const lignes = liste
		.map((a) => {
			const detail = a.fichier ? `${a.fichier} · ${octets(a.taille)} · ${a.nombre} au total` : 'aucun fichier'
			return `<li><span class="point ${a.etat}"></span><span class="nom">${esc(a.nom)}<div class="discret" style="font-size:12px;white-space:normal;overflow-wrap:anywhere">${esc(detail)}</div></span><span class="info" title="${a.t ? esc(jourHeure(a.t)) : ''}">${a.t ? esc(ilYa(a.t)) : 'jamais'}</span></li>`
		})
		.join('')
	return `<section class="carte ${etat}"><div class="entete"><span class="point ${etat}"></span><h3>Applications sur le NAS</h3></div>
		<div class="sous">${sous}</div><ul class="services">${lignes}</ul></section>`
}

function sectionSauvegardes(serveurs) {
	const avec = serveurs.filter((c) => c.mesures?.sauvegardes?.length)
	const applis = serveurs.filter((c) => c.mesures?.sauvegardes_applis)
	if (!avec.length && !applis.length) return ''
	const cartes = avec
		.map((c) => {
			const liste = c.mesures.sauvegardes
			const etat = liste.some((b) => b.etat === 'erreur') ? 'erreur' : liste.some((b) => b.etat === 'attention') ? 'attention' : 'ok'
			const lignes = liste
				.map((b) => {
					const quand = b.reussie ? ilYa(b.reussie) : 'jamais'
					const suite = [
						b.detail,
						b.en_cours && `sauvegarde en cours${b.progression != null ? ` (${nb(b.progression)} %)` : ''}`,
						b.prochaine && `prochaine : ${jourHeure(b.prochaine)}`,
					]
						.filter(Boolean)
						.join(' · ')
					const probleme = b.probleme ? `<div class="probleme">${esc(b.probleme)}</div>` : ''
					return `<li><span class="point ${b.etat}"></span><span class="nom">${esc(b.nom)}${probleme}${suite ? `<div class="discret" style="font-size:12px;white-space:normal">${esc(suite)}</div>` : ''}</span><span class="info" title="${b.reussie ? `Dernière réussie : ${esc(jourHeure(b.reussie))}` : ''}">${esc(quand)}</span></li>`
				})
				.join('')
			const lien = c.cle === 'homeassistant' && c.lien ? `${c.lien.replace(/\/$/, '')}/config/backup` : c.lien
			return `<section class="carte ${etat}">${entete({...c, etat, lien}, '')}<ul class="services">${lignes}</ul></section>`
		})
		.join('')
	const cartesApplis = applis.map(carteSauvegardesApplis).join('')
	return section(
		'sauvegardes',
		'Sauvegardes',
		cartes + cartesApplis,
		etatGlobal([...avec.flatMap((c) => c.mesures.sauvegardes), ...applis.flatMap((c) => c.mesures.sauvegardes_applis.liste), ...applis.filter((c) => c.mesures.sauvegardes_applis.erreur).map(() => ({etat: 'attention'}))]),
	)
}

// ---------- Applications : etat (Uptime Kuma, conteneurs), version, mise a jour ----------

// Ramene les applications d'un serveur a une meme forme : {nom, etat, detail, version, nouvelle}
function elementsApplications(c) {
	const surveillance = (m) => ({
		etat: m.etat,
		detail: m.etat === 'erreur' ? 'hors ligne' : m.reponse_ms != null && m.reponse_ms >= 0 ? `${nb(m.reponse_ms)} ms` : '',
	})
	if (c.applications?.length && c.cle !== 'zimaos')
		return c.applications.map((a) => ({
			nom: a.nom,
			version: a.version ?? null,
			nouvelle: a.nouvelle ?? null,
			...(a.surveillance ? surveillance(a.surveillance) : {etat: a.en_cours ? 'maintenance' : null, detail: a.en_cours ? 'mise à jour en cours' : ''}),
		}))
	return [
		...(c.services ?? []).map((m) => ({nom: m.nom, version: null, nouvelle: null, ...surveillance(m)})),
		...(c.conteneurs ?? []).map((k) => ({
			nom: k.nom,
			etat: k.etat,
			version: k.version ?? null,
			nouvelle: null,
			detail: k.etat === 'erreur' ? esc(k.statut) : `${nb(k.cpu, 1)} % · ${nb(k.memoire_mo)} Mo`,
		})),
	]
}

function sectionServices(serveurs, liens) {
	const cartes = serveurs.filter((c) => c.applications?.length || c.services?.length || c.conteneurs?.length)
	if (!cartes.length) return ''
	const tous = cartes.flatMap(elementsApplications).filter((e) => e.etat)
	return section('services', 'Applications', cartes.map((c) => carteServices(c, liens)).join(''), etatGlobal(tous))
}

function carteServices(c, liens) {
	const elements = elementsApplications(c)
	const enPanne = elements.filter((e) => e.etat === 'erreur').length
	const aSurveiller = elements.filter((e) => e.etat === 'attention').length
	const majs = elements.filter((e) => e.nouvelle).length
	const etat = enPanne ? 'erreur' : aSurveiller ? 'attention' : 'ok'
	const lienKuma = lienSur(liens?.uptime_kuma)
	const lienHa = c.cle === 'homeassistant' && lienSur(c.lien) ? `${lienSur(c.lien).replace(/\/$/, '')}/config/updates` : null
	const lien = lienHa
		? `<a href="${lienHa}" target="_blank" rel="noopener">Mises à jour ↗</a>`
		: lienKuma && elements.some((e) => e.detail?.endsWith('ms') || e.detail === 'hors ligne')
			? `<a href="${lienKuma}" target="_blank" rel="noopener">Uptime Kuma ↗</a>`
			: ''
	const sous = [
		enPanne && `<span style="color:var(--erreur)">${enPanne} en panne</span>`,
		majs && `<span style="color:var(--accent)">${majs} mise(s) à jour</span>`,
		`${elements.length} application(s)`,
	]
		.filter(Boolean)
		.join(' · ')
	// Une ligne en colonnes : etat, nom, mesure (temps de reponse ou charge), version
	const ligne = (e) => {
		const version = e.nouvelle
			? `<span class="badge maj" title="Mise à jour disponible : ${esc(e.version)} → ${esc(e.nouvelle)}">${esc(e.version)} → ${esc(e.nouvelle)}</span>`
			: e.version
				? `<span class="badge" title="Version installée">${esc(e.version)}</span>`
				: ''
		return `<li class="app"><span class="point ${e.etat ?? 'neutre'}"></span><span class="titre-app"><span class="nom" title="${esc(e.nom)}">${esc(e.nom)}</span>${version}</span><span class="mesure${e.etat === 'erreur' ? ' hs' : ''}">${e.detail ?? ''}</span></li>`
	}
	const ordre = (e) => (e.etat === 'erreur' ? 0 : e.etat === 'attention' ? 1 : e.nouvelle ? 2 : 3)
	const tries = [...elements].sort((a, b) => ordre(a) - ordre(b) || a.nom.localeCompare(b.nom, 'fr'))
	const enAvant = tries.filter((e) => ordre(e) < 3)
	const reste = tries.filter((e) => ordre(e) === 3)
	const replie = reste.length
		? enAvant.length
			? `<details data-cle="apps-${c.cle}"><summary>${reste.length} autre(s) application(s), à jour et en ligne</summary><ul class="services apps">${reste.map(ligne).join('')}</ul></details>`
			: `<ul class="services apps">${reste.map(ligne).join('')}</ul>`
		: ''
	return `<section class="carte ${etat}">
		<div class="entete"><span class="point ${etat}"></span><h3>${esc(c.nom)}</h3>${lien}</div>
		<div class="sous">${sous}</div>
		${enAvant.length ? `<ul class="services apps">${enAvant.map(ligne).join('')}</ul>` : ''}
		${replie}
	</section>`
}

function cartePihole(c, historique) {
	const m = c.mesures ?? {}
	if (!Object.keys(m).length)
		return `<section class="carte erreur">${entete(c)}<p class="erreur-texte">${esc(c.alertes[0]?.texte)}</p></section>`
	const sous = m.blocage === 'enabled' ? 'Blocage actif' : m.blocage ? `Blocage : ${esc(m.blocage)}` : ''
	return `<section class="carte ${c.etat}">${entete(c, sous)}<div class="stats">
		${stat('Requêtes (24 h)', nb(m.requetes), '', {cle: 'pihole-requetes', courbe: courbe(serie(historique, 'pihole', 'requetes'))})}
		${stat('Bloquées', nb(m.pct_bloquees, 1), '%', {courbe: `<div class="discret" style="font-size:12px">${nb(m.bloquees)} requêtes</div>`})}
		${stat('Clients actifs', nb(m.clients), '')}
		${stat('Domaines bloqués', nb(m.domaines_bloques), '')}
	</div></section>`
}

function carteDebit(c) {
	const m = c.mesures ?? {}
	const r = m.dernier
	const sous = r ? `Dernier test : ${jourHeure(r.t)} · ${esc(r.serveur)}` : 'Aucun test pour le moment'
	const prochain = m.prochain ? `Prochain test : ${jourHeure(m.prochain)}` : ''
	const plafond = m.plafond?.descendant
	return `<section class="carte ${c.etat}">${entete(c, sous)}
		${
			r
				? `<div class="stats">
			${stat('Descendant', debitTexte(r.descendant), '', {alerte: false, courbe: plafond ? `<div class="discret" style="font-size:12px">${nb((100 * r.descendant) / plafond)} % du maximum possible</div>` : ''})}
			${stat('Montant', debitTexte(r.montant), '')}
			${stat('Latence', nb(r.latence, 1), 'ms')}
			${stat('Gigue', nb(r.gigue, 1), 'ms')}
		</div>`
				: ''
		}
		${grapheDebit(c.historique, m.plafond)}
		<div style="display:flex;align-items:center;gap:12px">
			<button id="tester" ${m.enCours ? 'disabled' : ''}>${m.enCours ? 'Test en cours…' : 'Tester maintenant'}</button>
			<span class="discret" style="font-size:12px">${prochain}</span>
		</div>
	</section>`
}

function grapheDebit(points, plafond) {
	if (!points?.length || points.length < 2)
		return '<div class="discret" style="font-size:13px">La courbe sur 7 jours apparaîtra après quelques tests.</div>'
	const max = Math.max(plafond?.descendant ?? 0, ...points.map((p) => Math.max(p.descendant, p.montant))) * 1.05
	const t0 = points[0].t
	const t1 = points.at(-1).t
	const x = (t) => ((t - t0) / (t1 - t0 || 1)) * 300
	const y = (v) => 100 - (v / max) * 92
	const ligne = (cle) => points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p[cle]).toFixed(1)}`).join('')
	const plaf = plafond?.descendant ? `<line x1="0" x2="300" y1="${y(plafond.descendant)}" y2="${y(plafond.descendant)}" stroke="var(--discret)" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>` : ''
	return `<div class="graphe"><svg viewBox="0 0 300 100" preserveAspectRatio="none">${plaf}
		<path d="${ligne('descendant')}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>
		<path d="${ligne('montant')}" fill="none" stroke="#c39bf5" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>
		<div class="legende"><span class="l-desc">Descendant</span><span class="l-mont">Montant</span>${plaf ? `<span class="l-max">Maximum possible, ${debitTexte(plafond.descendant).replace(/<[^>]+>/g, '')}</span>` : ''}<em>7 jours</em></div></div>`
}

// ---------- Aiguillage ----------

const m = location.pathname.match(/^\/p\/([^/]+)/)
const route = m ? tableau(decodeURIComponent(m[1])) : choixProfil()
route.catch((erreur) => {
	contenu.innerHTML = `<p class="erreur-texte">${esc(erreur.message)}</p><p><a href="/">Choisir un profil</a></p>`
})
