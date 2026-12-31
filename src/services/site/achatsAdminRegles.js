/**
 * Règles pures des achats du site vus du back-office (page « Achats ») :
 * aucune base, aucun réseau.
 *
 * Testées par achatsAdminRegles.test.js. Le service (achatsAdmin.js) ne fait
 * qu'appliquer ces fonctions.
 *
 * Ce que le back-office ne voit jamais en clair : l'adresse du reçu (masquée
 * ici, avant de quitter le serveur) et le numéro du payeur, que CinetPay
 * renvoie dans sa réponse de statut (journal `payment_event`). Du journal,
 * seuls quelques champs connus sortent ; le reste n'est que compté.
 */

const { PAYMENT_STATUS: P } = require('../../constants/billing');
const { PAYMENT_STATUS_NAME } = require('../payments/paymentRules');
const { formatDisplay } = require('../../utils/alanyaPhone');
const { idCandidats, statutPublic } = require('./achatRegles');
const { SiteError } = require('./erreurs');

/** Les statuts du filtre, dans le vocabulaire de la page de retour du site. */
const STATUTS = Object.freeze({
  en_attente: [P.CREATED, P.PENDING],
  reussi: [P.SUCCEEDED],
  echoue: [P.FAILED],
  expire: [P.EXPIRED],
  rembourse: [P.REFUNDED],
});

const PAR_PAGE = Object.freeze({ defaut: 25, min: 10, max: 100 });
const PAGE_MAX = 10_000;

/** Ce qu'on lit à la place des symboles absents de la base 32 de Crockford. */
const CONFUSIONS = Object.freeze({ O: '0', I: '1', L: '1' });

const refuser = (champ, message) => {
  throw new SiteError('ACHAT_FILTRE_INVALIDE', 400, message, { champ });
};

/**
 * La référence saisie dans le filtre, telle qu'un acheteur la dicte : espaces
 * et tirets ignorés, minuscules admises, O lu 0, I et L lus 1, « AB » ajouté
 * s'il manque. Complète (20 caractères) : recherche exacte ; sinon, le début
 * d'une référence, « AB » et deux symboles au moins.
 *
 * @returns {null|{ exacte: string }|{ prefixe: string }}
 */
function lireReference(saisie) {
  let t = String(saisie ?? '').toUpperCase().replace(/[\s.-]/g, '');
  if (!t) return null;
  t = t.replace(/[OIL]/g, (c) => CONFUSIONS[c]);
  if (!t.startsWith('AB')) t = `AB${t}`;
  if (!/^AB[0-9A-HJKMNP-TV-Z]{2,18}$/.test(t)) {
    refuser('ref', 'Référence : « AB » suivi d\'au moins deux lettres ou chiffres');
  }
  return t.length === 20 ? { exacte: t } : { prefixe: t };
}

const JOUR = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * « 2026-12-31 » → le début de ce jour à Douala (UTC+1, sans heure d'été),
 * en UTC : les dates sont stockées en UTC.
 *
 * @returns {Date|null} null si ce n'est pas une date du calendrier
 */
function debutJourDouala(s) {
  const m = JOUR.exec(String(s ?? ''));
  if (!m) return null;
  const [a, mo, j] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const midi = new Date(Date.UTC(a, mo, j, 12));
  if (midi.getUTCFullYear() !== a || midi.getUTCMonth() !== mo || midi.getUTCDate() !== j) return null;
  return new Date(Date.UTC(a, mo, j) - 3600_000);
}

const entier = (v, defaut) => {
  if (v === undefined || v === null || v === '') return defaut;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
};

/**
 * Les filtres de la liste, lus depuis la requête.
 *
 * - statut : en_attente, reussi, echoue, expire, rembourse ;
 * - ref : une référence AB…, ou son début ;
 * - id : l'ID AlanyaBox du bénéficiaire, tel qu'il s'affiche (« 12 34 56 78 ») ;
 * - du, au : jours (AAAA-MM-JJ, heure du Cameroun), bornes comprises ;
 * - page, parPage.
 *
 * @throws {SiteError} ACHAT_FILTRE_INVALIDE, avec le champ en cause
 */
function lireFiltres(q = {}) {
  const f = { statuts: null, ref: null, ids: null, du: null, au: null };
  const texte = (v) => (v == null ? '' : String(v).trim());

  const statut = texte(q.statut);
  if (statut) {
    if (!Object.prototype.hasOwnProperty.call(STATUTS, statut)) {
      refuser('statut', `Statut : ${Object.keys(STATUTS).join(', ')}`);
    }
    f.statuts = STATUTS[statut];
  }

  f.ref = lireReference(texte(q.ref));

  const id = texte(q.id);
  if (id) {
    const candidats = idCandidats(id);
    if (!candidats.length) refuser('id', 'ID AlanyaBox : les chiffres de l\'ID, 8 en général');
    f.ids = candidats;
  }

  for (const cle of ['du', 'au']) {
    const v = texte(q[cle]);
    if (!v) continue;
    const d = debutJourDouala(v);
    if (!d) refuser(cle, 'Période : des dates au format AAAA-MM-JJ');
    // « au » est compris : jusqu'au début du jour suivant.
    f[cle] = cle === 'au' ? new Date(d.getTime() + 86_400_000) : d;
  }
  if (f.du && f.au && f.du >= f.au) refuser('au', 'Période : la fin précède le début');

  const page = entier(texte(q.page), 1);
  if (!Number.isInteger(page) || page < 1 || page > PAGE_MAX) refuser('page', 'Page invalide');
  const parPage = entier(texte(q.parPage), PAR_PAGE.defaut);
  if (!Number.isInteger(parPage) || parPage < PAR_PAGE.min || parPage > PAR_PAGE.max) {
    refuser('parPage', `Par page : de ${PAR_PAGE.min} à ${PAR_PAGE.max}`);
  }
  return { ...f, page, parPage };
}

/**
 * La clause WHERE des filtres, sur `site_purchase sp`, `payment p` et
 * `users u`. Toutes les valeurs passent en paramètres ; le début d'une
 * référence ne contient que des lettres et des chiffres (lireReference) :
 * rien qui joue le joker dans LIKE.
 *
 * @param {object} f            sortie de lireFiltres
 * @param {object} [o]
 * @param {boolean} [o.sansStatut]  pour compter chaque statut, les autres filtres seuls
 */
function clauseFiltres(f, { sansStatut = false } = {}) {
  const where = [];
  const params = [];
  if (f.statuts && !sansStatut) {
    where.push(`p.status IN (${f.statuts.map(() => '?').join(', ')})`);
    params.push(...f.statuts);
  }
  if (f.ref?.exacte) {
    where.push('sp.public_ref = ?');
    params.push(f.ref.exacte);
  } else if (f.ref?.prefixe) {
    where.push('sp.public_ref LIKE ?');
    params.push(`${f.ref.prefixe}%`);
  }
  if (f.ids) {
    where.push(`u.alanyaPhone IN (${f.ids.map(() => '?').join(', ')})`);
    params.push(...f.ids);
  }
  if (f.du) {
    where.push('sp.created_at >= ?');
    params.push(f.du);
  }
  if (f.au) {
    where.push('sp.created_at < ?');
    params.push(f.au);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/**
 * « ami@exemple.cm » → « a***@e***.cm » : de quoi reconnaître l'adresse
 * qu'un acheteur cite au support, pas de quoi la lire.
 */
function masquerEmail(email) {
  const t = String(email ?? '').trim();
  if (!t) return null;
  const at = t.lastIndexOf('@');
  if (at < 1) return '***';
  const morceaux = t.slice(at + 1).split('.');
  const fin = morceaux.length > 1 ? `.${morceaux.pop()}` : '';
  const domaine = Array.from(morceaux.join('.'))[0] || '';
  return `${Array.from(t.slice(0, at))[0]}***@${domaine}***${fin}`;
}

/** Un numéro de téléphone : ses deux derniers chiffres, jamais plus. */
function masquerNumero(v) {
  const chiffres = String(v ?? '').replace(/\D/g, '');
  if (!chiffres) return null;
  return chiffres.length < 6 ? '•••' : `••• ${chiffres.slice(-2)}`;
}

/** Les champs du journal du fournisseur que la page peut montrer, tels quels. */
const CHAMPS_VISIBLES = Object.freeze([
  'outcome', 'failureCode', 'status', 'code', 'merchant_transaction_id', 'transaction_id', 'providerRef',
]);

const iso = (d) => (d ? new Date(d).toISOString() : null);

/**
 * Une ligne de `payment_event`, réduite à ce qui peut s'afficher. Le payeur
 * (statut CinetPay) sort masqué ; tout autre champ, inconnu, est compté et
 * gardé au serveur.
 */
function evenementVisible(e) {
  let charge = e.payload;
  if (typeof charge === 'string') {
    try {
      charge = JSON.parse(charge);
    } catch {
      charge = {};
    }
  }
  if (!charge || typeof charge !== 'object' || Array.isArray(charge)) charge = {};
  const details = CHAMPS_VISIBLES
    .filter((k) => charge[k] != null && typeof charge[k] !== 'object')
    .map((k) => ({ champ: k, valeur: String(charge[k]).slice(0, 80) }));
  return {
    id: Number(e.id),
    date: iso(e.received_at),
    type: String(e.event_type),
    signatureOk: Number(e.signature_ok) === 1,
    details,
    payeur: masquerNumero(charge.payeur),
    autresChamps: Object.keys(charge).filter((k) => !CHAMPS_VISIBLES.includes(k) && k !== 'payeur').length,
  };
}

function nomOffre(r) {
  let noms = r.name_i18n;
  if (typeof noms === 'string') {
    try {
      noms = JSON.parse(noms);
    } catch {
      noms = null;
    }
  }
  return noms?.fr || r.plan_code || null;
}

/** Une ligne de la liste. Ni adresse ni numéro, même masqués. */
function ligneAchat(r) {
  return {
    ref: r.public_ref,
    statut: statutPublic(r.status),
    offre: { code: r.plan_code ?? null, nom: nomOffre(r) },
    montant: Number(r.amount),
    devise: r.currency,
    beneficiaire: {
      compte: r.alanyaID == null ? null : Number(r.alanyaID),
      id: r.alanyaPhone ? formatDisplay(r.alanyaPhone) : null,
      nom: r.nom || null,
    },
    fournisseur: r.provider,
    simule: r.provider === 'simulated',
    motif: r.failure_code || null,
    creeLe: iso(r.created_at),
    confirmeLe: iso(r.confirmed_at),
  };
}

/**
 * Peut-on redemander l'issue au fournisseur ? Pour un paiement en attente, ou
 * expiré chez nous : un succès confirmé après l'expiration accorde quand même
 * la période (paymentService.settlePayment). Il faut une référence chez le
 * fournisseur, et de quoi l'interroger.
 *
 * @returns {string|null} la raison du refus, ou null
 */
function raisonNonVerifiable(a, provider) {
  if (![P.CREATED, P.PENDING, P.EXPIRED].includes(Number(a.status))) {
    return 'L\'issue de ce paiement est déjà tranchée.';
  }
  if (!a.provider_ref) {
    return 'Le paiement n\'a pas été transmis au fournisseur : il expirera de lui-même.';
  }
  if (!provider || typeof provider.fetchStatus !== 'function') {
    return 'Fournisseur inconnu de ce serveur.';
  }
  if (typeof provider.isConfigured === 'function' && !provider.isConfigured()) {
    return 'Les clés de ce fournisseur ne sont pas posées sur ce serveur : impossible de l\'interroger.';
  }
  return null;
}

/**
 * La fiche d'un achat.
 *
 * @param {object} r            la ligne (achatsAdmin.lireLigne)
 * @param {object} o
 * @param {object[]} o.evenements  ses lignes de payment_event
 * @param {number} o.ttlMs      durée de vie d'un paiement en attente
 * @param {string|null} o.raison  raisonNonVerifiable
 * @param {number} [o.gardeAdresseMois]  conservation de l'adresse du reçu
 * @param {Date} [o.maintenant]
 */
function ficheAchat(r, {
  evenements = [], ttlMs, raison, gardeAdresseMois = 12, maintenant = new Date(),
}) {
  const ligne = ligneAchat(r);
  const limiteAdresse = new Date(maintenant);
  limiteAdresse.setUTCMonth(limiteAdresse.getUTCMonth() - gardeAdresseMois);
  return {
    ...ligne,
    statutPaiement: PAYMENT_STATUS_NAME[Number(r.status)] ?? null,
    offre: { ...ligne.offre, dureeMois: r.duration_months == null ? null : Number(r.duration_months) },
    periode: r.starts_at ? { debut: iso(r.starts_at), fin: iso(r.ends_at) } : null,
    expireVers: ligne.statut === 'en_attente' && r.paiement_cree_le
      ? iso(new Date(new Date(r.paiement_cree_le).getTime() + ttlMs))
      : null,
    references: { fournisseur: r.provider_ref || null, transaction: r.provider_txn || null },
    recu: {
      email: masquerEmail(r.receipt_email),
      envoyeLe: iso(r.receipt_sent_at),
      adresseEffacee: !r.receipt_email && new Date(r.created_at) < limiteAdresse,
    },
    derniereDemandeStatut: iso(r.last_check_at),
    evenements: evenements.map(evenementVisible),
    verifiable: raison == null,
    nonVerifiable: raison ?? null,
  };
}

/**
 * Le décompte par statut (les autres filtres appliqués) et l'argent encaissé
 * — les achats réussis seulement : un achat en attente n'est pas de l'argent.
 *
 * @param {{ status: number, n: number, montant: number, devise: string }[]} lignes  GROUP BY p.status
 */
function resumer(lignes) {
  const r = { tous: 0, ...Object.fromEntries(Object.keys(STATUTS).map((s) => [s, 0])), encaisse: { montant: 0, devise: null } };
  for (const l of lignes) {
    const s = statutPublic(l.status);
    r[s] += Number(l.n);
    r.tous += Number(l.n);
    if (Number(l.status) === P.SUCCEEDED) {
      r.encaisse = { montant: Number(l.montant) || 0, devise: l.devise || null };
    }
  }
  return r;
}

module.exports = {
  STATUTS,
  PAR_PAGE,
  lireReference,
  debutJourDouala,
  lireFiltres,
  clauseFiltres,
  masquerEmail,
  masquerNumero,
  evenementVisible,
  ligneAchat,
  raisonNonVerifiable,
  ficheAchat,
  resumer,
};
