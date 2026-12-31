/**
 * Contenu public du site alanyabox.com (GET /api/site/contenu).
 *
 * Le site est statique : un programme sur son serveur lit ce contenu toutes
 * les 30 secondes et régénère les pages quand l'ETag change. Tout ce qu'il
 * affiche et qui se règle ailleurs vient d'ici, en une seule lecture :
 *   - les réglages du site (adresse de support, achat ouvert, boutiques) ;
 *   - les offres, telles que le catalogue les vend (plan, plan_feature), et
 *     Découverte, telle que l'essai et le coffre gratuit la définissent ;
 *   - les questions fréquentes et la dernière version publiée des documents ;
 *   - les versions des applications (android.json, version.json), déposées
 *     par les workflows de compilation.
 *
 * Convention des champs : un champ « …Html » est du HTML sûr, produit ici
 * (texteSite.js) ; tout autre texte est brut et le site doit l'échapper.
 */

const crypto = require('crypto');
const pool = require('../../config/db');
const { rendre, rendreLigne, escTexte, escAttr } = require('./texteSite');
const { lireReglages } = require('./reglages');
const catalog = require('../billing/catalog');
const { getBillingSettings } = require('../billing/settings');
const { getSafeboxSettings } = require('../safebox/settings');
const { lireApk } = require('../../utils/androidApk');
const { lireVersion } = require('../../controllers/desktopDownloadController');
const cinetpay = require('../payments/providers/cinetpay');
const { achatPossible, argentReelSite } = require('./achatRegles');

/** Change quand la forme du contenu change de façon incompatible. */
const SCHEMA = 1;
const TTL_MS = 10_000;
const Mio = 1024 ** 2;
const Gio = 1024 ** 3;

const DATE_FR = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Douala',
});

/** « 31 décembre 2026 » */
const dateFr = (d) => (d ? DATE_FR.format(new Date(d)) : '');

/** 1073741824 → « 1 Go » ; 314572800 → « 300 Mo » ; 1610612736 → « 1,5 Go ». */
function taille(octets) {
  const n = Number(octets);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= Gio) {
    const g = Math.round((n / Gio) * 10) / 10;
    return `${String(g).replace('.', ',')} Go`;
  }
  return `${Math.round(n / Mio)} Mo`;
}

/** 12000 → « 12 000 FCFA » (XAF et XOF s'affichent FCFA). */
function prix(montant, devise = 'XAF') {
  const n = String(Math.round(Number(montant) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${n} ${['XAF', 'XOF'].includes(devise) ? 'FCFA' : devise}`;
}

/** [a, b, c] → « a, b ou c » */
function enumerer(items, dernier = ' ou ') {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')}${dernier}${items[items.length - 1]}`;
}

const brut = (s) => ({ html: escTexte(s), texte: s });

/** Les jetons que les textes peuvent citer, calculés depuis les réglages et les offres. */
function jetonsDe({ reglages, offres }) {
  const e = reglages.support_email;
  const { decouverte, payantes } = offres;
  const tailles = [
    ...(decouverte.fichierMax ? [`${taille(decouverte.fichierMax)} avec ${decouverte.nom}`] : []),
    ...payantes.filter((o) => o.fichierMax).map((o) => `${taille(o.fichierMax)} avec ${o.nom}`),
  ];
  return {
    support: { html: `<a href="mailto:${escAttr(e)}">${escTexte(e)}</a>`, texte: e },
    prix_annuels: brut(enumerer(payantes.map((o) => prix(o.prix, o.devise)))),
    prix_offres: brut(enumerer(payantes.map((o) => `${prix(o.prix, o.devise)} (${o.nom}${o.octets ? `, ${taille(o.octets)}` : ''})`))),
    tailles_max: brut(tailles.join(', ')),
  };
}

/** Description des jetons, pour l'aide du back-office. */
const JETONS_DOCUMENTES = [
  { nom: 'support', description: 'L\'adresse de support, en lien' },
  { nom: 'prix_annuels', description: 'Les prix des offres payantes : « 3 800 FCFA, … ou 20 000 FCFA »' },
  { nom: 'prix_offres', description: 'Prix, nom et espace : « 3 800 FCFA (Impulsion, 25 Go), … »' },
  { nom: 'tailles_max', description: 'Taille maximale d\'un fichier, offre par offre' },
  { nom: 'maj', description: 'Dans le sous-titre d\'un document : sa date de publication' },
];

/**
 * Une offre payante telle que le site la montre, dans l'ordre du catalogue
 * (`sort_order`, réglé dans le back-office) : le tableau est déjà trié.
 *
 * Espace et taille d'un fichier sont toujours des nombres : le site refuse un
 * contenu où ils manquent, et garderait alors ses anciennes pages, prix
 * compris. Un plan sans valeur propre donne ce que le coffre accorde
 * vraiment (safebox/plusSpace.js) : l'espace de base, et la taille de
 * fichier « avec abonnement » des réglages du coffre — comme l'application
 * (safebox/service.js, offresEnVente).
 */
function offrePayante(p, coffre) {
  const base = Number(coffre?.baseQuotaBytes) || null;
  const fichierAbonne = Math.max(Number(coffre?.maxFileBytes) || 0, Number(coffre?.maxFileBytesPlus) || 0) || null;
  return {
    code: p.code,
    nom: p.name_i18n?.fr || p.code,
    prix: Number(p.price_amount),
    devise: p.currency,
    mois: Number(p.duration_months),
    octets: p.safebox_bytes == null ? base : Number(p.safebox_bytes),
    fichierMax: p.safebox_max_file_bytes == null ? fichierAbonne : Number(p.safebox_max_file_bytes),
    vedette: Number(p.is_featured) === 1,
    recommandee: Number(p.is_recommended) === 1,
    fonctions: [...p.features].sort(),
  };
}

async function lireOffres() {
  const [plans, fonctions, billing, coffre] = await Promise.all([
    catalog.listPlans({ activeOnly: true }),
    catalog.listFeatures(),
    getBillingSettings(),
    getSafeboxSettings(),
  ]);
  const payantes = plans
    .filter((p) => Number(p.price_amount) > 0)
    .map((p) => offrePayante(p, coffre));
  const utilisees = new Set(payantes.flatMap((o) => o.fonctions));
  return {
    decouverte: {
      nom: 'Découverte',
      jours: Number(billing.trial_days) || 0,
      mois: Math.round((Number(billing.trial_days) || 0) / 30),
      octets: Number(coffre.baseQuotaBytes) || null,
      fichierMax: Number(coffre.maxFileBytes) || null,
    },
    payantes,
    fonctions: fonctions
      .filter((f) => utilisees.has(f.code))
      .map((f) => ({ code: f.code, nom: f.name_i18n?.fr || f.code, description: f.description_i18n?.fr || '' })),
  };
}

async function lireQuestions(jetons) {
  const [[themes], [questions]] = await Promise.all([
    pool.execute('SELECT cle, titre, icone FROM site_theme ORDER BY ordre, cle'),
    pool.execute(
      `SELECT id, page, theme, question, reponse, ancre FROM site_question
        WHERE publiee = 1 ORDER BY ordre, id`,
    ),
  ]);
  const fiche = (q) => ({
    id: q.id,
    question: q.question,
    questionHtml: rendreLigne(q.question).html,
    reponseHtml: rendre(q.reponse, { jetons }).html,
    ancre: q.ancre,
  });
  return {
    accueil: questions.filter((q) => q.page === 'accueil').map(fiche),
    offres: questions.filter((q) => q.page === 'offres').map(fiche),
    aide: themes.map((t) => ({
      cle: t.cle,
      titre: t.titre,
      icone: t.icone,
      questions: questions.filter((q) => q.page === 'aide' && q.theme === t.cle).map(fiche),
    })).filter((t) => t.questions.length),
  };
}

/** Dernière version publiée de chaque document, rendue. */
async function lireDocuments(jetons) {
  const [rows] = await pool.execute(
    `SELECT v.document, v.numero, v.titre, v.sous_titre, v.contenu, v.contact, v.publie_le
       FROM site_document_version v
       JOIN (SELECT document, MAX(numero) AS numero FROM site_document_version GROUP BY document) d
         ON d.document = v.document AND d.numero = v.numero
      ORDER BY v.document`,
  );
  return Object.fromEntries(rows.map((v) => [v.document, rendreDocument(v, jetons)]));
}

/** Une version de document (ligne de site_document_version ou brouillon), rendue. */
function rendreDocument(v, jetons) {
  const maj = dateFr(v.publie_le);
  const j = { ...jetons, maj: brut(maj) };
  const corps = rendre(v.contenu, { jetons: j, document: true });
  return {
    version: v.numero ?? null,
    publieLe: v.publie_le ? new Date(v.publie_le).toISOString() : null,
    titre: v.titre,
    titreHtml: rendreLigne(v.titre).html,
    sousTitreHtml: String(v.sous_titre || '').split('\n').map((l) => l.trim()).filter(Boolean)
      .map((l) => rendreLigne(l, { jetons: j }).html),
    html: corps.html,
    sections: corps.sections,
    contactHtml: rendreLigne(v.contact, { jetons: j }).html,
  };
}

const ficheFichier = (racine) => (x) => (x ? {
  fichier: x.file,
  octets: x.bytes,
  sha256: x.sha256,
  chemin: `${racine}/${encodeURIComponent(x.file)}`,
} : null);

function lireApplications() {
  const apk = lireApk();
  const pc = lireVersion();
  const fa = ficheFichier('/android/fichiers');
  const fp = ficheFichier('/coffre/files');
  return {
    android: apk && {
      version: /^AlanyaBox-(\d+\.\d+\.\d+(?:-\d+)?)(?:-[a-z0-9]+)?\.apk$/i.exec(apk.principal.file)?.[1] ?? null,
      date: apk.date,
      principal: fa(apk.principal),
      secours: fa(apk.secours),
    },
    pc: pc && {
      version: pc.version,
      date: pc.date,
      notes: pc.notes?.fr || '',
      windows: fp(pc.windows),
      deb: fp(pc.deb),
      appimage: fp(pc.appimage),
    },
  };
}

/** Réglages publics et jetons : partagés par le contenu public et l'aperçu du back-office. */
async function contexte() {
  const [reglages, offres] = await Promise.all([lireReglages(), lireOffres()]);
  return { reglages, offres, jetons: jetonsDe({ reglages, offres }) };
}

async function construire() {
  const { reglages, offres, jetons } = await contexte();
  const [questions, documents] = await Promise.all([lireQuestions(jetons), lireDocuments(jetons)]);
  return {
    schema: SCHEMA,
    reglages: {
      supportEmail: reglages.support_email,
      // Ouvert dans le back-office ET possible : en production, tant que les
      // clés de production de CinetPay manquent, le bouton reste fermé.
      achatOuvert: reglages.achat_ouvert && achatPossible({ argentReel: argentReelSite(cinetpay) }),
      boutiques: { play: reglages.lien_play || null, appStore: reglages.lien_app_store || null },
    },
    offres,
    questions,
    documents,
    applications: lireApplications(),
  };
}

let _cache = null;
let _enCours = null;

/**
 * { contenu, corps, etag } — en cache 10 s par instance, et une seule
 * construction à la fois. Le back-office vide le cache à chaque écriture.
 */
async function contenuPublic() {
  if (_cache && Date.now() - _cache.at < TTL_MS) return _cache.valeur;
  if (!_enCours) {
    _enCours = construire()
      .then((contenu) => {
        const corps = JSON.stringify(contenu);
        const etag = `"${crypto.createHash('sha256').update(corps).digest('hex').slice(0, 32)}"`;
        const valeur = { contenu, corps, etag };
        _cache = { at: Date.now(), valeur };
        return valeur;
      })
      .finally(() => {
        _enCours = null;
      });
  }
  return _enCours;
}

function invaliderContenu() {
  _cache = null;
}

module.exports = {
  contenuPublic,
  invaliderContenu,
  contexte,
  rendreDocument,
  JETONS_DOCUMENTES,
  SCHEMA,
  // Exposés pour les tests.
  taille,
  prix,
  enumerer,
  dateFr,
  jetonsDe,
  offrePayante,
};
