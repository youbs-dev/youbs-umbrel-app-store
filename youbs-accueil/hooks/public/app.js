// Page d'Accueil : une seule page, quatre onglets (#infrastructure, #medias, #fichiers, #reseau).
const contenu = document.getElementById('contenu')
const onglets = document.getElementById('onglets')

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

const PARTIES = [
	['infrastructure', 'Infrastructure'],
	['medias', 'Médias'],
	['fichiers', 'Fichiers maison'],
	['reseau', 'Réseau'],
]

async function api(chemin, options) {
	const r = await fetch(chemin, options)
	if (!r.ok) throw new Error((await r.json().catch(() => ({}))).erreur ?? r.statusText)
	return r.json()
}

// ---------- Onglets ----------

let minuterie = null
let partieAffichee = null

function afficher() {
	const demandee = location.hash.slice(1)
	const partie = PARTIES.find(([cle]) => cle === demandee)?.[0] ?? localStorage.getItem('onglet') ?? PARTIES[0][0]
	const nouvelle = partie !== partieAffichee
	partieAffichee = partie
	localStorage.setItem('onglet', partie)
	onglets.innerHTML = PARTIES.map(
		([cle, nom]) => `<a href="#${cle}" ${cle === partie ? 'aria-current="page"' : ''}>${esc(nom)}</a>`,
	).join('')
	clearTimeout(minuterie)
	document.body.classList.toggle('pleine-largeur', partie === 'reseau')
	if (nouvelle) contenu.innerHTML = '<p class="discret">Chargement…</p>'
	if (partie === 'infrastructure') return infrastructure()
	if (partie === 'medias') return vueMedias()
	if (partie === 'reseau') return vueReseau()
	return vueFichiers()
}
window.addEventListener('hashchange', afficher)

async function infrastructure() {
	if (partieAffichee !== 'infrastructure') return
	let donnees
	try {
		donnees = await api('/api/infrastructure')
	} catch (erreur) {
		contenu.innerHTML = `<p class="erreur-texte">Impossible de lire l'état : ${esc(erreur.message)}</p>`
		minuterie = setTimeout(() => infrastructure(), 15000)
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
		await api('/api/debit/tester', {method: 'POST'}).catch(() => {})
		minuterie = setTimeout(() => infrastructure(), 3000)
	})
	minuterie = setTimeout(() => infrastructure(), (donnees.rafraichissement_s ?? 15) * 1000)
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

// Sections repliables. L'etat est garde dans le navigateur (reprend celui de l'ancien profil).
const cleMasquees = () => 'sections-masquees'
if (!localStorage.getItem('sections-masquees') && localStorage.getItem('profil'))
	localStorage.setItem('sections-masquees', localStorage.getItem(`sections-masquees:${localStorage.getItem('profil')}`) ?? '[]')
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
	if (!bouton) return
	bouton.disabled = true
	const action = bouton.hasAttribute('data-revoir') ? 'revoir' : 'vues'
	const corps = bouton.hasAttribute('data-tout-vu') ? {tout: true} : {texte: bouton.dataset.vu ?? bouton.dataset.revoir}
	await api(`/api/alertes/${action}`, {
		method: 'POST',
		headers: {'content-type': 'application/json'},
		body: JSON.stringify(corps),
	}).catch(() => {})
	clearTimeout(minuterie)
	infrastructure()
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

// Graphique du debit : periode au choix (24 h par defaut), un point par test, axes gradues,
// et comparaison de la periode avec les 7 jours precedents pour reperer une degradation.
const PERIODES_DEBIT = {'24h': [24, '24 h'], '7j': [24 * 7, '7 jours'], '30j': [24 * 30, '30 jours']}
const periodeDebit = () => (PERIODES_DEBIT[localStorage.getItem('periode-debit')] ? localStorage.getItem('periode-debit') : '24h')
const gbit = (mbps) => (mbps >= 1000 ? `${nb(mbps / 1000, 2)} Gbit/s` : `${nb(mbps)} Mbit/s`)

function grapheDebit(tous, plafond) {
	const cle = periodeDebit()
	const [heures, libelle] = PERIODES_DEBIT[cle]
	const fin = Date.now()
	const debut = fin - heures * 3600_000
	const points = (tous ?? []).filter((p) => p.t >= debut)
	const choix = `<div class="periodes" role="group" aria-label="Période">${Object.entries(PERIODES_DEBIT)
		.map(([k, [, l]]) => `<button type="button" class="petit${k === cle ? ' actif' : ''}" data-periode-debit="${k}">${l}</button>`)
		.join('')}</div>`
	if (!points.length)
		return `<div class="graphe-debit">${choix}<div class="discret" style="font-size:13px;padding:12px 0">Aucun test sur les ${libelle} pour le moment.</div></div>`

	const L = 600
	const H = 200
	const G = 46 // marge gauche (graduations)
	const B = 22 // marge basse (heures)
	const max = Math.max(plafond?.descendant ?? 0, ...points.map((p) => Math.max(p.descendant, p.montant))) * 1.08
	const x = (t) => G + ((t - debut) / (fin - debut)) * (L - G - 6)
	const y = (v) => H - B - (v / max) * (H - B - 8)
	// Graduations : 4 lignes horizontales et les heures (ou jours) en bas
	const pasY = max / 4
	const lignesY = [1, 2, 3, 4]
		.map((i) => {
			const v = pasY * i
			return `<line x1="${G}" x2="${L}" y1="${y(v)}" y2="${y(v)}" class="grille"/><text x="${G - 6}" y="${y(v) + 4}" text-anchor="end">${nb(v / 1000, 1)}</text>`
		})
		.join('')
	const pasX = heures <= 24 ? 4 * 3600_000 : heures <= 24 * 7 ? 24 * 3600_000 : 5 * 24 * 3600_000
	const premier = Math.ceil(debut / pasX) * pasX
	const reperes = []
	for (let t = premier; t <= fin; t += pasX) {
		const d = new Date(t)
		const texte = heures <= 24 ? `${String(d.getHours()).padStart(2, '0')}h` : d.toLocaleDateString('fr-FR', {weekday: heures <= 168 ? 'short' : undefined, day: 'numeric'})
		reperes.push(`<line x1="${x(t)}" x2="${x(t)}" y1="8" y2="${H - B}" class="grille"/><text x="${x(t)}" y="${H - 6}" text-anchor="middle">${esc(texte)}</text>`)
	}
	const trace = (cleV, classe) => {
		const chemin = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p[cleV]).toFixed(1)}`).join('')
		const ronds = points.map((p) => `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p[cleV]).toFixed(1)}" r="3.5"/>`).join('')
		return `<g class="${classe}">${points.length > 1 ? `<path d="${chemin}"/>` : ''}${ronds}</g>`
	}
	const plaf = plafond?.descendant && Number.isFinite(plafond.descendant) ? `<line x1="${G}" x2="${L}" y1="${y(plafond.descendant)}" y2="${y(plafond.descendant)}" class="plafond"/>` : ''

	// Resume de la periode, compare aux 7 jours qui la precedent
	const moyenne = (liste, cleV) => (liste.length ? liste.reduce((n, p) => n + p[cleV], 0) / liste.length : null)
	const avant = (tous ?? []).filter((p) => p.t < debut && p.t >= debut - 7 * 24 * 3600_000)
	const mDesc = moyenne(points, 'descendant')
	const mMont = moyenne(points, 'montant')
	const aDesc = moyenne(avant, 'descendant')
	const pire = points.reduce((a, p) => (p.descendant < a.descendant ? p : a))
	const ecart = aDesc ? Math.round((100 * (mDesc - aDesc)) / aDesc) : null
	const tendance =
		ecart == null
			? ''
			: ` · <span style="color:${ecart <= -15 ? 'var(--attention)' : 'var(--discret)'}">${ecart > 0 ? '+' : ''}${ecart} % par rapport aux 7 jours d'avant</span>`
	const resumeTexte = `${points.length} test(s) · moy. ↓ ${gbit(mDesc)} ↑ ${gbit(mMont)} · plus bas ↓ ${gbit(pire.descendant)} (${jourHeure(pire.t)})${tendance}`

	const donnees = esc(JSON.stringify(points.map((p) => [p.t, p.descendant, p.montant, p.latence]).map((p) => p.map((v) => (v == null ? null : Math.round(v * 10) / 10)))))
	return `<div class="graphe-debit">${choix}
		<div class="zone-debit" data-points="${donnees}" data-debut="${debut}" data-fin="${fin}" data-g="${G}" data-l="${L}">
		<svg viewBox="0 0 ${L} ${H}">${lignesY}${reperes.join('')}${plaf}${trace('descendant', 'desc')}${trace('montant', 'mont')}
			<line class="curseur-debit" x1="0" x2="0" y1="8" y2="${H - B}" visibility="hidden"/></svg>
		<span class="bulle" hidden></span></div>
		<div class="legende"><span class="l-desc">Descendant</span><span class="l-mont">Montant</span>${plaf ? `<span class="l-max">Maximum possible, ${gbit(plafond.descendant)}</span>` : ''}<em>Gbit/s</em></div>
		<div class="discret resume-debit">${resumeTexte}</div></div>`
}

contenu.addEventListener('click', (evenement) => {
	const bouton = evenement.target.closest('button[data-periode-debit]')
	if (!bouton) return
	localStorage.setItem('periode-debit', bouton.dataset.periodeDebit)
	clearTimeout(minuterie)
	infrastructure()
})

function survolDebit(evenement) {
	const zone = evenement.target.closest?.('.zone-debit')
	if (!zone) return
	const points = JSON.parse(zone.dataset.points)
	const svg = zone.querySelector('svg')
	const rect = svg.getBoundingClientRect()
	const echelle = rect.width / Number(zone.dataset.l)
	const G = Number(zone.dataset.g)
	const debut = Number(zone.dataset.debut)
	const fin = Number(zone.dataset.fin)
	const xp = (t) => G + ((t - debut) / (fin - debut)) * (Number(zone.dataset.l) - G - 6)
	const xSouris = (evenement.clientX - rect.left) / echelle
	const p = points.reduce((a, q) => (Math.abs(xp(q[0]) - xSouris) < Math.abs(xp(a[0]) - xSouris) ? q : a))
	const curseur = svg.querySelector('.curseur-debit')
	curseur.setAttribute('x1', xp(p[0]))
	curseur.setAttribute('x2', xp(p[0]))
	curseur.setAttribute('visibility', 'visible')
	const bulle = zone.querySelector('.bulle')
	bulle.hidden = false
	bulle.textContent = `${jourHeure(p[0])} · ↓ ${gbit(p[1])} · ↑ ${gbit(p[2])}${p[3] != null ? ` · ${nb(p[3], 1)} ms` : ''}`
	bulle.style.left = `${Math.min(Math.max((xp(p[0]) * echelle * 100) / rect.width, 25), 75)}%`
}
contenu.addEventListener('pointermove', survolDebit)
contenu.addEventListener('pointerdown', survolDebit)
contenu.addEventListener(
	'pointerleave',
	(evenement) => {
		const zone = evenement.target.closest?.('.zone-debit')
		if (!zone) return
		zone.querySelector('.bulle').hidden = true
		zone.querySelector('.curseur-debit').setAttribute('visibility', 'hidden')
	},
	true,
)

// ---------- Onglet Medias ----------

async function vueMedias() {
	if (partieAffichee !== 'medias') return
	let d
	try {
		d = await api('/api/medias')
	} catch (erreur) {
		contenu.innerHTML = `<p class="erreur-texte">Impossible de lire l'état des médias : ${esc(erreur.message)}</p>`
		minuterie = setTimeout(vueMedias, 30000)
		return
	}
	if (partieAffichee !== 'medias') return
	const ouverts = new Set([...contenu.querySelectorAll('details[open]')].map((x) => x.dataset.cle))
	const cartes = d.cartes ?? []
	const alertes = d.alertes ?? []
	const etat = alertes.length ? pire(alertes) : 'ok'
	const tete = alertes.length
		? `<div class="bandeau ${etat}"><span class="point ${etat}"></span><div class="corps"><strong>${alertes.length} alerte${alertes.length > 1 ? 's' : ''}</strong>
			<ul>${alertes.map((a) => `<li><span class="point ${a.niveau}"></span><span class="texte">${esc(a.texte)}</span></li>`).join('')}</ul></div></div>`
		: `<div class="bandeau ok"><span class="point ok"></span><div class="corps"><strong>Tout va bien</strong><div class="discret">Aucune alerte sur Immich, Jellyfin et Music Assistant.</div></div></div>`
	const vues = {immich: carteImmich, jellyfin: carteJellyfin, music_assistant: carteMusique}
	contenu.innerHTML = `${tete}
		${section('medias', 'Médias', cartes.map((c) => (c.etat == null ? carteAConfigurer(c) : c.etat === 'erreur' && !c.version ? carteInjoignable(c) : vues[c.cle](c))).join(''), etatGlobal(cartes))}
		<p class="discret" style="margin-top:24px;font-size:12px">Mis à jour à ${heure(d.maj)}</p>`
	for (const x of contenu.querySelectorAll('details')) if (ouverts.has(x.dataset.cle)) x.open = true
	minuterie = setTimeout(vueMedias, 30000)
}

const carteAConfigurer = (c) =>
	`<section class="carte">${entete({...c, etat: 'neutre'})}<div class="sous">${esc(c.info)}</div></section>`
const carteInjoignable = (c) =>
	`<section class="carte erreur">${entete(c)}<div class="probleme">${esc(c.alertes?.[0]?.texte ?? 'Injoignable')}</div></section>`
const versionBadge = (c) => (c.version ? `<span class="badge${c.nouvelle ? ' maj' : ''}" title="${c.nouvelle ? 'Mise à jour disponible' : 'Version installée'}">${esc(c.version)}${c.nouvelle ? ' → nouvelle' : ''}</span>` : '')
const enteteMedia = (c) => {
	const lien = lienSur(c.lien)
	return `<div class="entete"><span class="point ${c.etat}"></span><h3>${esc(c.nom)}</h3>${versionBadge(c)}
		${lien ? `<a href="${lien}" target="_blank" rel="noopener">Ouvrir ↗</a>` : ''}</div>`
}
const ligne = (point, nom, detail, info, titre = '') =>
	`<li><span class="point ${point}"></span><span class="nom">${nom}${detail ? `<div class="discret detail-ligne">${detail}</div>` : ''}</span><span class="info" title="${esc(titre)}">${info}</span></li>`
const quand = (t) => (t ? esc(ilYa(t)) : 'jamais')
const recent = (t, jours) => (t && Date.now() - t < jours * 86_400_000 ? 'ok' : 'neutre')
const plusieurs = (n, un, des) => `${nb(n)} ${n > 1 ? des : un}`

function carteImmich(c) {
	const t = c.totaux ?? {}
	const utilisateurs = (c.utilisateurs ?? [])
		.map((u) => {
			const quota = u.quota ? ` sur ${octets(u.quota)} (${nb((100 * u.usage) / u.quota)} %)` : ''
			const appareils = u.appareils.length
				? `<ul class="appareils">${u.appareils
						.slice(0, 1) // seulement l'appareil le plus recent
						.map((a) => `<li><span class="nom">${esc([a.type, a.systeme].filter(Boolean).join(' · '))}${a.version_app ? ` <span class="badge">${esc(a.version_app)}</span>` : ''}</span><span class="info" title="${a.t ? esc(jourHeure(a.t)) : ''}">${quand(a.t)}</span></li>`)
						.join('')}</ul>`
				: `<div class="discret detail-ligne">${u.sessions_lisibles ? 'aucun appareil connecté' : 'appareils non lus'}</div>`
			return `<li class="utilisateur"><div class="ligne-utilisateur"><span class="point ${u.etat}"></span><span class="nom">${esc(u.nom)}${u.admin ? ' <span class="badge">admin</span>' : ''}</span>
				<span class="info">${octets(u.usage) || '0 o'}${quota}</span></div>
				<div class="discret detail-ligne">${plusieurs(u.photos ?? 0, 'photo', 'photos')} · ${plusieurs(u.videos ?? 0, 'vidéo', 'vidéos')}</div>${appareils}</li>`
		})
		.join('')
	const files = c.files?.length
		? `<details data-cle="immich-files"><summary>${c.files.length} file(s) de tâches active(s)</summary><ul class="services">${c.files
				.map((f) => ligne(f.echecs ? 'attention' : f.actives ? 'maintenance' : 'neutre', esc(f.nom), '', [f.actives && `${nb(f.actives)} en cours`, f.attente && `${nb(f.attente)} en attente`, f.echecs && `<span style="color:var(--attention)">${nb(f.echecs)} en échec</span>`, f.pause && 'en pause'].filter(Boolean).join(' · ')))
				.join('')}</ul></details>`
		: '<div class="discret detail-ligne" style="margin-top:8px">Aucune tâche en cours.</div>'
	return `<section class="carte ${c.etat}">${enteteMedia(c)}
		<div class="stats trois">${stat('Photos', nb(t.photos))}${stat('Vidéos', nb(t.videos))}${stat('Place', octets(t.usage).replace(/ (\S+)$/, ''), octets(t.usage).split(' ').pop())}</div>
		<h4>Utilisateurs</h4><ul class="services utilisateurs">${utilisateurs}</ul>${files}</section>`
}

function carteJellyfin(c) {
	const b = c.bibliotheque
	const stats = b
		? `<div class="stats trois">${stat('Films', nb(b.films))}${stat('Séries', nb(b.series))}${stat('Épisodes', nb(b.episodes))}</div>`
		: ''
	const lectures = c.lectures?.length
		? `<h4>En lecture</h4><ul class="services">${c.lectures
				.map((l) => ligne(l.pause ? 'neutre' : 'maintenance', esc(l.titre), esc([l.utilisateur, l.appareil, l.transcodage && 'transcodage'].filter(Boolean).join(' · ')), l.pause ? 'en pause' : l.progression != null ? `${nb(l.progression)} %` : 'en cours'))
				.join('')}</ul>`
		: '<h4>En lecture</h4><div class="discret detail-ligne">Personne ne regarde en ce moment.</div>'
	const utilisateurs = `<h4>Utilisateurs</h4><ul class="services">${(c.utilisateurs ?? [])
		.map((u) => ligne(u.desactive ? 'neutre' : recent(u.t, 30), `${esc(u.nom)}${u.admin ? ' <span class="badge">admin</span>' : ''}${u.desactive ? ' <span class="badge">désactivé</span>' : ''}`, '', quand(u.t), u.t ? `Dernière activité : ${jourHeure(u.t)}` : ''))
		.join('')}</ul>`
	const appareils = c.appareils?.length
		? `<details data-cle="jellyfin-appareils"><summary>${plusieurs(c.appareils.length, 'appareil', 'appareils')}</summary><ul class="services">${c.appareils
				.map((a) => ligne(recent(a.t, 30), esc(a.nom), esc([a.application, a.utilisateur].filter(Boolean).join(' · ')), quand(a.t), a.t ? jourHeure(a.t) : ''))
				.join('')}</ul></details>`
		: ''
	return `<section class="carte ${c.etat}">${enteteMedia(c)}${stats}${lectures}${utilisateurs}${appareils}</section>`
}

const ETATS_LECTEUR = {playing: 'en lecture', paused: 'en pause', idle: 'inactif', off: 'éteint'}
function carteMusique(c) {
	const b = c.bibliotheque
	const stats = b
		? `<div class="stats">${stat('Artistes', nb(b.artistes))}${stat('Albums', nb(b.albums))}${stat('Morceaux', nb(b.morceaux))}${b.podcasts != null ? stat('Podcasts', nb(b.podcasts), '', {sous: b.episodes != null ? `<div class="discret" style="font-size:12px">${plusieurs(b.episodes, 'épisode', 'épisodes')}</div>` : ''}) : ''}</div>`
		: ''
	const lecteurs = `<h4>Lecteurs</h4><ul class="services">${(c.lecteurs ?? [])
		.map((l) => {
			const point = !l.disponible ? 'neutre' : l.etat === 'playing' ? 'maintenance' : 'ok'
			const etat = !l.disponible ? 'indisponible' : !l.allume ? 'éteint' : (ETATS_LECTEUR[l.etat] ?? l.etat ?? '')
			const detail = [l.etat === 'playing' || l.etat === 'paused' ? l.titre : null, l.groupe && 'groupe'].filter(Boolean).join(' · ')
			const volume = l.disponible && l.allume && l.volume != null ? ` · ${nb(l.volume)} %` : ''
			return ligne(point, esc(l.nom), esc(detail), `${esc(etat)}${volume}`)
		})
		.join('')}</ul>`
	const fournisseurs = c.fournisseurs?.length
		? `<details data-cle="musique-fournisseurs"><summary>${plusieurs(c.fournisseurs.length, 'fournisseur', 'fournisseurs')}${c.fournisseurs.some((f) => !f.disponible) ? ' · <span style="color:var(--attention)">indisponible(s)</span>' : ''}</summary><ul class="services">${c.fournisseurs
				.map((f) => ligne(f.disponible ? 'ok' : 'attention', esc(f.nom), '', f.disponible ? esc(f.type === 'music' ? 'musique' : f.type === 'player' ? 'lecteurs' : f.type) : 'indisponible'))
				.join('')}</ul></details>`
		: ''
	return `<section class="carte ${c.etat}">${enteteMedia(c)}${stats}${lecteurs}${fournisseurs}</section>`
}

// ---------- Onglet Fichiers maison ----------

async function vueFichiers() {
	if (partieAffichee !== 'fichiers') return
	let d
	try {
		d = await api('/api/fichiers')
	} catch (erreur) {
		if (partieAffichee !== 'fichiers') return
		contenu.innerHTML = `<p class="erreur-texte">Impossible de lire les derniers fichiers : ${esc(erreur.message)}</p>`
		minuterie = setTimeout(vueFichiers, 60000)
		return
	}
	if (partieAffichee !== 'fichiers') return
	const sous = {
		paperless: (c) => `Derniers documents mis à jour${c.total != null ? ` · ${plusieurs(c.total, 'document', 'documents')} au total` : ''}`,
		jellyfin: () => 'Derniers médias ajoutés',
	}
	contenu.innerHTML = `${d.erreur_config ? `<p class="erreur-texte">${esc(d.erreur_config)}</p>` : ''}
		${section('fichiers', 'Fichiers maison', d.cartes.map((c) => (c.etat == null ? carteAConfigurer(c) : c.etat === 'erreur' ? carteInjoignable(c) : carteFichiers(c, sous[c.cle](c)))).join(''), etatGlobal(d.cartes.filter((c) => c.etat)))}
		<p class="discret" style="margin-top:24px;font-size:12px">Mis à jour à ${heure(d.maj)}</p>`
	minuterie = setTimeout(vueFichiers, 60000)
}

function carteFichiers(c, sous) {
	const liste = c.elements.length
		? `<ul class="services">${c.elements
				.map((e) => {
					const lien = lienSur(e.lien)
					const titre = lien ? `<a class="fichier" href="${lien}" target="_blank" rel="noopener" title="${esc(e.titre)}">${esc(e.titre)}</a>` : esc(e.titre)
					return ligne(recent(e.t, 1), titre, esc(e.detail), quand(e.t), e.t ? jourHeure(e.t) : '')
				})
				.join('')}</ul>`
		: '<div class="discret detail-ligne">Rien à afficher.</div>'
	return `<section class="carte ${c.etat}">${entete(c, esc(sous))}${liste}</section>`
}

// ---------- Onglet Reseau : carte de Homelable (Live View) ----------

// Adresse de la carte pour ce navigateur. Homelable et Accueil sont sur le meme serveur : on garde
// le nom ou l'IP deja utilises pour ouvrir Accueil (umbrel.local, IP locale, Tailscale). En https,
// le navigateur refuse une page http dans le cadre : il faut l'adresse https de Homelable.
function adresseCarte({lien, lien_https}) {
	const carte = new URL(lien)
	if (!/^https?:$/.test(carte.protocol) || !carte.searchParams.get('key')) throw new Error('lien sans clé')
	if (location.protocol !== 'https:') {
		if (carte.protocol === 'http:') carte.hostname = location.hostname
		return carte.href
	}
	if (carte.protocol === 'https:') return carte.href
	if (!lien_https) return null
	return new URL(`/view${carte.search}`, lien_https).href
}

async function vueReseau() {
	const message = (texte) => (contenu.innerHTML = `<p class="bientot">${texte}</p>`)
	let donnees
	try {
		donnees = await api('/api/reseau')
	} catch (erreur) {
		if (partieAffichee === 'reseau') message(`Impossible de lire la configuration : ${esc(erreur.message)}`)
		return
	}
	if (partieAffichee !== 'reseau') return
	if (donnees.erreur_config) return message(esc(donnees.erreur_config))
	if (!donnees.lien)
		return message('Carte à configurer : dans Homelable, cliquez sur « View », puis collez l’adresse ouverte dans config.yaml, à la rubrique homelable.')
	let adresse
	try {
		adresse = adresseCarte(donnees)
	} catch {
		return message('Le lien de Homelable dans config.yaml n’est pas valide : il doit contenir « /view?key= ».')
	}
	if (!adresse) return message('Accueil est ouvert en https : renseignez aussi lien_https dans config.yaml, à la rubrique homelable.')
	contenu.innerHTML = `
		<div class="barre-carte"><span class="discret">Lecture seule. Un clic sur un appareil ouvre son adresse.</span>
			<button type="button" id="recharger">Actualiser</button>
			<a href="${lienSur(adresse)}" target="_blank" rel="noopener noreferrer">Plein écran</a></div>
		<iframe class="carte-reseau" title="Carte du réseau" src="${lienSur(adresse)}" referrerpolicy="no-referrer"></iframe>`
	const cadre = contenu.querySelector('iframe')
	contenu.querySelector('#recharger').addEventListener('click', () => (cadre.src = adresse))
}

// ---------- Aiguillage ----------

afficher()
