/**
 * Le contenu du site vu du back-office : lire tout, écrire en vérifiant.
 *
 * Un texte n'est enregistré que s'il se rend sans erreur (lien refusé, jeton
 * inconnu, ancre en double…) : le site n'affiche jamais un texte cassé. Un
 * document se modifie en brouillon, puis se publie : la publication crée une
 * version nouvelle et n'en modifie aucune. L'historique est donc complet.
 */

const pool = require('../../config/db');
const { rendre, rendreLigne, ICONES, ANCRE } = require('./texteSite');
const { SiteError } = require('./erreurs');
const { detailReglages, modifierReglages } = require('./reglages');
const { contexte, rendreDocument, invaliderContenu, JETONS_DOCUMENTES } = require('./contenuSite');
const cinetpay = require('../payments/providers/cinetpay');
const { fournisseurSite, achatPossible, argentReelSite } = require('./achatRegles');

const PAGES = ['accueil', 'offres', 'aide'];
const LIMITES = Object.freeze({
  question: 255,
  reponse: 8000,
  titreTheme: 80,
  titreDocument: 160,
  sousTitre: 400,
  contenu: 200_000,
  contact: 300,
  note: 300,
});

const texte = (v) => (typeof v === 'string' ? v.trim() : null);

function refuserTexte(champ, erreurs) {
  throw new SiteError('SITE_TEXTE_INVALIDE', 400, `${champ} : ${erreurs[0]}`, { champ, erreurs });
}

/** Vérifie un texte long (réponse, document) avec les vrais jetons. */
function verifierTexte(champ, valeur, { jetons, document = false }) {
  const r = rendre(valeur, { jetons, document });
  if (r.erreurs.length) refuserTexte(champ, r.erreurs);
  return r;
}

function verifierLigne(champ, valeur, jetons = {}) {
  const r = rendreLigne(valeur, { jetons });
  if (r.erreurs.length) refuserTexte(champ, r.erreurs);
  return r;
}

function longueur(champ, valeur, max, { min = 1 } = {}) {
  if (valeur === null || valeur.length < min || valeur.length > max) {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, `${champ} : entre ${min} et ${max} caractères`, { champ });
  }
}

// ── Lecture ───────────────────────────────────────────────────────────

async function lireQuestionsAdmin(jetons) {
  const [rows] = await pool.execute(
    `SELECT id, page, theme, question, reponse, ancre, ordre, publiee, updated_by, updated_at
       FROM site_question ORDER BY page, theme, ordre, id`,
  );
  return rows.map((q) => {
    const r = rendre(q.reponse, { jetons });
    return {
      id: q.id,
      page: q.page,
      theme: q.theme,
      question: q.question,
      reponse: q.reponse,
      reponseHtml: r.html,
      erreurs: r.erreurs,
      ancre: q.ancre,
      ordre: q.ordre,
      publiee: Number(q.publiee) === 1,
      modifiePar: q.updated_by,
      modifieLe: q.updated_at,
    };
  });
}

async function lireDocumentsAdmin() {
  const [[docs], [versions]] = await Promise.all([
    pool.execute('SELECT cle, brouillon, brouillon_par, brouillon_le FROM site_document ORDER BY cle'),
    pool.execute(
      `SELECT document, numero, titre, note, publie_par, publie_le
         FROM site_document_version ORDER BY document, numero DESC`,
    ),
  ]);
  return docs.map((d) => {
    const siennes = versions.filter((v) => v.document === d.cle);
    const brouillon = typeof d.brouillon === 'string' ? JSON.parse(d.brouillon) : d.brouillon;
    return {
      cle: d.cle,
      titre: siennes[0]?.titre ?? d.cle,
      versionPubliee: siennes[0]?.numero ?? null,
      brouillon: brouillon ? { ...brouillon, modifiePar: d.brouillon_par, modifieLe: d.brouillon_le } : null,
      versions: siennes.map((v) => ({
        numero: v.numero,
        titre: v.titre,
        note: v.note,
        publiePar: v.publie_par,
        publieLe: v.publie_le,
      })),
    };
  });
}

/** Tout ce que la page « Site » du back-office affiche. */
async function etatAdmin() {
  const { jetons } = await contexte();
  const [reglages, [themes], questions, documents] = await Promise.all([
    detailReglages(),
    pool.execute('SELECT cle, titre, icone, ordre FROM site_theme ORDER BY ordre, cle'),
    lireQuestionsAdmin(jetons),
    lireDocumentsAdmin(),
  ]);
  return {
    reglages,
    themes,
    questions,
    documents,
    pages: PAGES,
    icones: [...ICONES].sort(),
    jetons: JETONS_DOCUMENTES,
    limites: LIMITES,
    // Pour avertir avant d'ouvrir l'achat : sans clés de production, l'achat
    // ouvert reste refusé en production (sauf aux comptes testeurs).
    achat: {
      fournisseur: fournisseurSite(),
      argentReel: argentReelSite(cinetpay),
      possible: achatPossible({ argentReel: argentReelSite(cinetpay) }),
    },
  };
}

// ── Réglages ──────────────────────────────────────────────────────────

async function ecrireReglages(patch, adminId) {
  const r = await modifierReglages(patch, adminId);
  invaliderContenu();
  return r;
}

// ── Thèmes et questions ───────────────────────────────────────────────

async function themeExiste(cle) {
  const [[t]] = await pool.execute('SELECT cle FROM site_theme WHERE cle = ?', [cle]);
  return Boolean(t);
}

/**
 * Valeurs complètes d'une question (création, ou fusion avec l'existante).
 * La page décide du thème : obligatoire pour l'aide, absent ailleurs.
 */
async function verifierQuestion(v) {
  const page = texte(v.page);
  if (!PAGES.includes(page)) {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, `page : ${PAGES.join(', ')}`, { champ: 'page' });
  }
  let theme = v.theme == null || v.theme === '' ? null : texte(v.theme);
  if (page !== 'aide') theme = null;
  if (page === 'aide' && (!theme || !(await themeExiste(theme)))) {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, 'thème : un thème de l\'aide est requis', { champ: 'theme' });
  }
  const question = texte(v.question);
  longueur('question', question, LIMITES.question, { min: 3 });
  verifierLigne('question', question);
  const reponse = texte(v.reponse);
  longueur('réponse', reponse, LIMITES.reponse);
  const { jetons } = await contexte();
  verifierTexte('réponse', reponse, { jetons });
  const ancre = v.ancre == null || v.ancre === '' ? null : texte(v.ancre);
  if (ancre !== null && !ANCRE.test(ancre)) {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, 'ancre : minuscules, chiffres et tirets', { champ: 'ancre' });
  }
  const ordre = v.ordre === undefined ? 0 : Number(v.ordre);
  if (!Number.isInteger(ordre) || ordre < 0 || ordre > 32000) {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, 'ordre : un entier de 0 à 32000', { champ: 'ordre' });
  }
  const publiee = v.publiee === undefined ? true : v.publiee;
  if (typeof publiee !== 'boolean') {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, 'publiée : vrai ou faux', { champ: 'publiee' });
  }
  return { page, theme, question, reponse, ancre, ordre, publiee };
}

const ancreEnDouble = (err) => err?.code === 'ER_DUP_ENTRY';

async function creerQuestion(valeurs, adminId) {
  const q = await verifierQuestion(valeurs || {});
  try {
    const [ins] = await pool.execute(
      `INSERT INTO site_question (page, theme, question, reponse, ancre, ordre, publiee, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [q.page, q.theme, q.question, q.reponse, q.ancre, q.ordre, q.publiee ? 1 : 0, adminId ?? null],
    );
    invaliderContenu();
    return { id: ins.insertId, ...q };
  } catch (err) {
    if (ancreEnDouble(err)) throw new SiteError('SITE_ANCRE_PRISE', 409, 'ancre : déjà utilisée sur cette page', { champ: 'ancre' });
    throw err;
  }
}

async function modifierQuestion(id, patch, adminId) {
  const [[actuelle]] = await pool.execute(
    'SELECT page, theme, question, reponse, ancre, ordre, publiee FROM site_question WHERE id = ?',
    [id],
  );
  if (!actuelle) throw new SiteError('SITE_QUESTION_INTROUVABLE', 404, 'Question introuvable');
  const q = await verifierQuestion({ ...actuelle, publiee: Number(actuelle.publiee) === 1, ...(patch || {}) });
  try {
    await pool.execute(
      `UPDATE site_question SET page = ?, theme = ?, question = ?, reponse = ?, ancre = ?, ordre = ?,
              publiee = ?, updated_by = ?
        WHERE id = ?`,
      [q.page, q.theme, q.question, q.reponse, q.ancre, q.ordre, q.publiee ? 1 : 0, adminId ?? null, id],
    );
  } catch (err) {
    if (ancreEnDouble(err)) throw new SiteError('SITE_ANCRE_PRISE', 409, 'ancre : déjà utilisée sur cette page', { champ: 'ancre' });
    throw err;
  }
  invaliderContenu();
  return { id, ...q };
}

async function supprimerQuestion(id) {
  const [res] = await pool.execute('DELETE FROM site_question WHERE id = ?', [id]);
  if (!res.affectedRows) throw new SiteError('SITE_QUESTION_INTROUVABLE', 404, 'Question introuvable');
  invaliderContenu();
}

async function modifierTheme(cle, patch) {
  const [[t]] = await pool.execute('SELECT cle, titre, icone, ordre FROM site_theme WHERE cle = ?', [cle]);
  if (!t) throw new SiteError('SITE_THEME_INTROUVABLE', 404, 'Thème introuvable');
  const v = { ...t, ...(patch || {}) };
  const titre = texte(v.titre);
  longueur('titre', titre, LIMITES.titreTheme, { min: 2 });
  verifierLigne('titre', titre);
  if (!ICONES.has(v.icone)) {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, 'icône : une icône de la planche du site', { champ: 'icone' });
  }
  const ordre = Number(v.ordre);
  if (!Number.isInteger(ordre) || ordre < 0 || ordre > 32000) {
    throw new SiteError('SITE_CHAMP_INVALIDE', 400, 'ordre : un entier de 0 à 32000', { champ: 'ordre' });
  }
  await pool.execute('UPDATE site_theme SET titre = ?, icone = ?, ordre = ? WHERE cle = ?', [titre, v.icone, ordre, cle]);
  invaliderContenu();
  return { cle, titre, icone: v.icone, ordre };
}

// ── Documents ─────────────────────────────────────────────────────────

async function documentExiste(executor, cle, { verrou = false } = {}) {
  const [[d]] = await executor.execute(
    `SELECT cle, brouillon FROM site_document WHERE cle = ?${verrou ? ' FOR UPDATE' : ''}`,
    [cle],
  );
  if (!d) throw new SiteError('SITE_DOCUMENT_INTROUVABLE', 404, 'Document introuvable');
  return d;
}

/** Vérifie un brouillon complet ; renvoie ses valeurs nettoyées et son rendu. */
async function verifierBrouillon(b) {
  const titre = texte(b.titre);
  longueur('titre', titre, LIMITES.titreDocument, { min: 3 });
  verifierLigne('titre', titre);
  const sousTitre = String(b.sousTitre ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  longueur('sous-titre', sousTitre, LIMITES.sousTitre, { min: 0 });
  const contenu = texte(b.contenu);
  longueur('texte', contenu, LIMITES.contenu);
  const contact = texte(b.contact ?? '') ?? '';
  longueur('contact', contact, LIMITES.contact, { min: 0 });

  const { jetons } = await contexte();
  const avecDate = { ...jetons, maj: { html: '', texte: '' } };
  for (const ligne of sousTitre.split('\n').filter(Boolean)) verifierLigne('sous-titre', ligne, avecDate);
  verifierTexte('texte', contenu, { jetons, document: true });
  verifierLigne('contact', contact, jetons);
  return { titre, sousTitre, contenu, contact, jetons };
}

async function enregistrerBrouillon(cle, valeurs, adminId) {
  await documentExiste(pool, cle);
  const { titre, sousTitre, contenu, contact } = await verifierBrouillon(valeurs || {});
  await pool.execute(
    'UPDATE site_document SET brouillon = ?, brouillon_par = ?, brouillon_le = NOW() WHERE cle = ?',
    [JSON.stringify({ titre, sousTitre, contenu, contact }), adminId ?? null, cle],
  );
  return { titre, sousTitre, contenu, contact };
}

async function abandonnerBrouillon(cle) {
  await documentExiste(pool, cle);
  await pool.execute(
    'UPDATE site_document SET brouillon = NULL, brouillon_par = NULL, brouillon_le = NULL WHERE cle = ?',
    [cle],
  );
}

/**
 * Publie le brouillon : version n + 1, brouillon vidé, dans une transaction
 * qui verrouille le document (deux publications simultanées ne prennent pas
 * le même numéro). Le brouillon est revérifié : les jetons ont pu changer.
 */
async function publier(cle, { note } = {}, adminId) {
  const n = note == null ? null : texte(note);
  if (n !== null) longueur('note', n, LIMITES.note, { min: 0 });
  const conn = await pool.getConnection();
  let numero;
  try {
    await conn.beginTransaction();
    const d = await documentExiste(conn, cle, { verrou: true });
    const brouillon = typeof d.brouillon === 'string' ? JSON.parse(d.brouillon) : d.brouillon;
    if (!brouillon) throw new SiteError('SITE_SANS_BROUILLON', 409, 'Aucun brouillon à publier');
    const b = await verifierBrouillon(brouillon);
    const [[m]] = await conn.execute(
      'SELECT COALESCE(MAX(numero), 0) AS n FROM site_document_version WHERE document = ?',
      [cle],
    );
    numero = Number(m.n) + 1;
    await conn.execute(
      `INSERT INTO site_document_version (document, numero, titre, sous_titre, contenu, contact, note, publie_par)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [cle, numero, b.titre, b.sousTitre, b.contenu, b.contact, n || null, adminId ?? null],
    );
    await conn.execute(
      'UPDATE site_document SET brouillon = NULL, brouillon_par = NULL, brouillon_le = NULL WHERE cle = ?',
      [cle],
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  invaliderContenu();
  return { cle, numero };
}

/** Une version publiée, avec son texte et son rendu (historique). */
async function lireVersion(cle, numero) {
  const [[v]] = await pool.execute(
    `SELECT document, numero, titre, sous_titre, contenu, contact, note, publie_par, publie_le
       FROM site_document_version WHERE document = ? AND numero = ?`,
    [cle, numero],
  );
  if (!v) throw new SiteError('SITE_VERSION_INTROUVABLE', 404, 'Version introuvable');
  const { jetons } = await contexte();
  return {
    numero: v.numero,
    titre: v.titre,
    sousTitre: v.sous_titre,
    contenu: v.contenu,
    contact: v.contact,
    note: v.note,
    publiePar: v.publie_par,
    publieLe: v.publie_le,
    rendu: rendreDocument(v, jetons),
  };
}

/**
 * Aperçu d'un texte : le HTML que le site affichera, et les erreurs qui
 * empêcheraient l'enregistrement. Pour un document, le brouillon complet.
 */
async function apercu({ type, texte: t, document: d } = {}) {
  const { jetons } = await contexte();
  if (type === 'document') {
    const v = { titre: d?.titre ?? '', sous_titre: d?.sousTitre ?? '', contenu: d?.contenu ?? '', contact: d?.contact ?? '', publie_le: new Date() };
    const corps = rendre(v.contenu, { jetons: { ...jetons, maj: { html: '', texte: '' } }, document: true });
    return { rendu: rendreDocument(v, jetons), erreurs: corps.erreurs };
  }
  const r = rendre(String(t ?? ''), { jetons });
  return { html: r.html, erreurs: r.erreurs };
}

module.exports = {
  etatAdmin,
  ecrireReglages,
  creerQuestion,
  modifierQuestion,
  supprimerQuestion,
  modifierTheme,
  enregistrerBrouillon,
  abandonnerBrouillon,
  publier,
  lireVersion,
  apercu,
  LIMITES,
  PAGES,
};
