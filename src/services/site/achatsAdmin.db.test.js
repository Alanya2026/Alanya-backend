/**
 * Les achats du site vus du back-office, contre une VRAIE base —
 * `npm run test:achats-admin:db`.
 *
 * ⚠ Le .env de ce dépôt vise la base de production. Ce test refuse de tourner
 * ailleurs que sur une base locale dont le nom finit par `_test`, au schéma de
 * la prod jusqu'à la migration 139 au moins (achat du site), avec ses offres.
 *
 *   DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root DB_PASSWORD= DB_NAME=achat_test \
 *     NODE_ENV=test node src/services/site/achatsAdmin.db.test.js
 *
 * Par les vraies routes HTTP : /api/site pour acheter, /api/admin pour suivre.
 *  1. Droits : sans jeton 401 ; profil coffre 403 ; administrateur admis.
 *  2. Liste : filtres statut, ID (un ancien ID avec ses zéros), début de
 *     référence, période ; décompte par statut ; ni adresse ni numéro.
 *  3. Fiche : adresse du reçu masquée, nom du bénéficiaire, période, journal.
 *  4. Simulateur : nouvelle demande sans effet (toujours en attente) et
 *     journalisée ; refus pour un achat tranché, qui ne laisse pas de trace.
 *  5. CinetPay (faux réseau) : succès lu à la demande → période ; payeur
 *     masqué ; expiré puis payé → période ; fournisseur muet → 502 ; clés
 *     absentes → refus.
 *  6. Filtres invalides : refus nommés, champ en cause.
 */

const hote = process.env.DB_HOST || '';
const base = process.env.DB_NAME || '';
if (!/^(127\.0\.0\.1|localhost)$/.test(hote) || !/_test$/.test(base)) {
  console.error(
    `✗ achatsAdmin.db.test : refusé sur ${hote || '?'}/${base || '?'}. `
    + 'Lancer avec DB_HOST=127.0.0.1 et DB_NAME=<base>_test (une base jetable, jamais la production).',
  );
  process.exit(1);
}

// Posés AVANT tout chargement : le .env n'écrase jamais une variable existante.
process.env.BILLING_TEST_USERS = '';
process.env.SITE_PUBLIC_URL = 'https://alanyabox.test';
process.env.SITE_RELAY_SECRET = 'relais-du-site-'.repeat(3);
process.env.CINETPAY_API_KEY = '';
process.env.CINETPAY_API_PASSWORD = '';
process.env.CINETPAY_BASE_URL = '';
process.env.JWT_SECRET = 'secret-des-essais-achats-admin';

const assert = require('assert');
const express = require('express');
const jwt = require('jsonwebtoken');

const pool = require('../../config/db');
const { generateUniquePhone } = require('../alanyaPhoneService');
const { formatDisplay } = require('../../utils/alanyaPhone');
const { invalidateBillingSettings } = require('../billing/settings');
const { processOneJob } = require('../jobQueue');
const { registerPaymentJobHandlers, reconcilePending } = require('../payments/paymentService');
const cinetpay = require('../payments/providers/cinetpay');
const { PAYMENT_STATUS: P } = require('../../constants/billing');

const comptes = [];
let premierJob = 0;
let serveur;
let racine;
let achatOuvertAvant;

let ok = 0;
const etape = async (nom, fn) => {
  try {
    await fn();
    ok += 1;
    console.log(`  ✓ ${nom}`);
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack || e.message}`);
    process.exitCode = 1;
  }
};

/* ── Outils ─────────────────────────────────────────────────────────── */

async function paysDeTest() {
  const [[p]] = await pool.execute('SELECT idPays FROM pays ORDER BY idPays LIMIT 1');
  if (p) return p.idPays;
  const [r] = await pool.execute("INSERT INTO pays (libelle, prefix) VALUES ('Cameroun', '237')");
  return r.insertId;
}

async function creerCompte(nom, { typeCompte = 0, phone = null } = {}) {
  const numero = phone || await generateUniquePhone(8);
  const [r] = await pool.execute(
    `INSERT INTO users (nom, pseudo, alanyaPhone, password, idPays, type_compte, created_at)
     VALUES (?, ?, ?, 'test-sans-connexion', ?, ?, NOW())`,
    [nom, `achadm${numero}`, numero, await paysDeTest(), typeCompte],
  );
  comptes.push(r.insertId);
  return { id: r.insertId, phone: numero, affiche: formatDisplay(numero) };
}

const jetonDe = (compte) => jwt.sign({ alanyaID: compte.id, type: 'access' }, process.env.JWT_SECRET, { expiresIn: '15m' });

/** Un appel HTTP : venu du relais du site si `ip` est donnée, d'un admin si `jeton` l'est. */
async function appel(methode, chemin, { corps, form, ip, jeton } = {}) {
  const headers = {};
  if (ip) Object.assign(headers, { 'x-site-relay': process.env.SITE_RELAY_SECRET, 'x-site-client-ip': ip });
  if (jeton) headers.authorization = `Bearer ${jeton}`;
  let body;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (corps !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(corps);
  }
  const res = await fetch(`${racine}${chemin}`, { method: methode, headers, body, redirect: 'manual' });
  const texte = await res.text();
  let json = null;
  try {
    json = JSON.parse(texte);
  } catch { /* HTML, ou vide */ }
  return { status: res.status, json, texte };
}

/** Exécute les jobs du simulateur déjà posés (sans attendre leur heure). */
async function executerJobs() {
  await pool.execute("UPDATE job_queue SET run_after = NOW() WHERE kind = 'payment_sim_callback' AND id > ?", [premierJob]);
  const conn = await pool.getConnection();
  try {
    while (await processOneJob(conn)) { /* un job de plus */ }
  } finally {
    conn.release();
  }
}

let ipSuivante = 0;
async function acheter(compte, offre, { email } = {}) {
  const r = await appel('POST', '/api/site/achats', {
    corps: { id: compte.affiche, offre, ...(email ? { email } : {}) },
    ip: `41.9.0.${(ipSuivante += 1)}`,
  });
  assert.strictEqual(r.status, 201, r.texte);
  return r.json.ref;
}

async function repondreSimulateur(ref, issue) {
  const r = await appel('POST', `/api/site/simulateur/${ref}`, { form: { issue }, ip: '41.9.1.1' });
  assert.strictEqual(r.status, 303, r.texte);
  await executerJobs();
}

const paiementDe = async (ref) => {
  const [[p]] = await pool.execute(
    'SELECT p.* FROM site_purchase sp JOIN payment p ON p.id = sp.payment_id WHERE sp.public_ref = ?',
    [ref],
  );
  return p;
};

const vieillir = (paymentId, secondes) => pool.execute(
  'UPDATE payment SET created_at = created_at - INTERVAL ? SECOND WHERE id = ?',
  [secondes, paymentId],
);

/** L'audit s'écrit après la réponse : on lui laisse un instant. */
async function auditDe(adminId) {
  await new Promise((r) => setTimeout(r, 300));
  const [rows] = await pool.execute(
    'SELECT action, target_type, target_id, status_code FROM admin_audit WHERE admin_id = ? ORDER BY id',
    [adminId],
  );
  return rows;
}

/** Le faux CinetPay : un statut par référence, le payeur dans la réponse. */
const faux = { statuts: {}, enPanne: false };
function brancherFauxCinetpay() {
  cinetpay._reset();
  cinetpay._setFetch(async (url, opts) => {
    const u = new URL(url);
    const reponse = (body, status = 200) => ({ status, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/oauth/login') return reponse({ code: 200, status: 'OK', access_token: 'jwt', expires_in: 86400 });
    if (u.pathname === '/v1/payment' && opts.method === 'POST') {
      const b = JSON.parse(opts.body);
      return reponse({
        code: 200, status: 'OK', payment_token: `tok-${b.merchant_transaction_id}`,
        notify_token: `nt-${b.merchant_transaction_id}`, transaction_id: `cp-${b.merchant_transaction_id}`,
        merchant_transaction_id: b.merchant_transaction_id,
        payment_url: `https://secure.cinetpay.net/payment/tok-${b.merchant_transaction_id}`,
      });
    }
    const m = u.pathname.match(/^\/v1\/payment\/(.+)$/);
    if (m && opts.method === 'GET') {
      if (faux.enPanne) return reponse({ code: 500, status: 'ERROR' }, 500);
      const ref = decodeURIComponent(m[1]);
      return reponse({
        code: 2002, status: faux.statuts[ref] || 'PENDING', merchant_transaction_id: ref, transaction_id: `cp-${ref}`,
        user: { name: 'Payeur Inconnu', phone_number: '237690112203' },
      });
    }
    return reponse({ code: 404, status: 'NOT_FOUND' }, 404);
  });
}

/** Aujourd'hui et hier à Douala (UTC+1), en AAAA-MM-JJ. */
const jourDouala = (decalageJours = 0) => new Date(Date.now() + 3600_000 + decalageJours * 86_400_000)
  .toISOString().slice(0, 10);

/* ── Le parcours ────────────────────────────────────────────────────── */

(async () => {
  invalidateBillingSettings();
  registerPaymentJobHandlers();
  [[{ premierJob }]] = await pool.execute('SELECT COALESCE(MAX(id), 0) AS premierJob FROM job_queue');
  const [[reglage]] = await pool.execute("SELECT valeur FROM site_reglage WHERE cle = 'achat_ouvert'");
  achatOuvertAvant = reglage ? reglage.valeur : null;
  await pool.execute(
    "INSERT INTO site_reglage (cle, valeur) VALUES ('achat_ouvert', '1') ON DUPLICATE KEY UPDATE valeur = '1'",
  );

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/site', require('../../routes/site'));
  app.use('/api/admin', require('../../routes/admin'));
  serveur = app.listen(0, '127.0.0.1');
  await new Promise((r) => serveur.once('listening', r));
  racine = `http://127.0.0.1:${serveur.address().port}`;

  const admin = await creerCompte('Admin Essai', { typeCompte: 1 });
  const coffre = await creerCompte('Coffre Essai', { typeCompte: 3 });
  // Un ancien ID de 6 chiffres : affiché « 00 9x xx xx ».
  const a = await creerCompte('Awa Ngono', { phone: `9${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}` });
  const b = await creerCompte('Paul Essomba');
  const ja = jetonDe(admin);
  const liste = (q = '') => appel('GET', `/api/admin/site/achats?id=${encodeURIComponent(a.affiche)}${q}`, { jeton: ja });

  await etape('1. droits : sans jeton, profil coffre, administrateur', async () => {
    assert.strictEqual((await appel('GET', '/api/admin/site/achats')).status, 401);
    const c = await appel('GET', '/api/admin/site/achats', { jeton: jetonDe(coffre) });
    assert.strictEqual(c.status, 403, c.texte);
    assert.strictEqual(c.json.permission, 'billing.purchases');
    const v = await appel('POST', '/api/admin/site/achats/AB0000000000000000ZZ/verifier', { jeton: jetonDe(coffre) });
    assert.strictEqual(v.status, 403);
    const r = await appel('GET', '/api/admin/site/achats', { jeton: ja });
    assert.strictEqual(r.status, 200, r.texte);
    assert.deepStrictEqual(Object.keys(r.json).sort(), ['achats', 'etat', 'page', 'parPage', 'resume', 'total']);
    assert.deepStrictEqual(r.json.etat, { ouvert: true, fournisseur: 'simulated', argentReel: false, possible: true });
  });

  const refs = {};
  await etape('2. liste : statuts, ID avec ses zéros, référence, période', async () => {
    refs.reussi = await acheter(a, 'confort_annuel', { email: ' Ami@Exemple.CM ' });
    await repondreSimulateur(refs.reussi, 'succes');
    refs.echoue = await acheter(a, 'plus_annuel');
    await repondreSimulateur(refs.echoue, 'solde');
    refs.attente = await acheter(a, 'impulsion_annuel');
    refs.autre = await acheter(b, 'confort_annuel');

    const r = await liste();
    assert.strictEqual(r.status, 200, r.texte);
    assert.strictEqual(r.json.total, 3, 'les achats de cet ID seulement');
    assert.deepStrictEqual(r.json.achats.map((x) => x.ref), [refs.attente, refs.echoue, refs.reussi], 'les plus récents d\'abord');
    assert.deepStrictEqual(r.json.resume, {
      tous: 3, en_attente: 1, reussi: 1, echoue: 1, expire: 0, rembourse: 0, encaisse: { montant: 12000, devise: 'XAF' },
    });
    const l = r.json.achats[2];
    assert.deepStrictEqual({ ...l, creeLe: undefined, confirmeLe: undefined }, {
      ref: refs.reussi, statut: 'reussi', offre: { code: 'confort_annuel', nom: 'Confort' }, montant: 12000, devise: 'XAF',
      beneficiaire: { compte: a.id, id: a.affiche, nom: 'Awa Ngono' }, fournisseur: 'simulated', simule: true, motif: null,
      creeLe: undefined, confirmeLe: undefined,
    });
    assert.ok(l.creeLe && l.confirmeLe);
    assert.strictEqual(/exemple|ami@|\*\*\*@/i.test(r.texte), false, 'aucune adresse dans la liste');

    const echecs = await liste('&statut=echoue');
    assert.deepStrictEqual(echecs.json.achats.map((x) => [x.ref, x.motif]), [[refs.echoue, 'INSUFFICIENT_FUNDS']]);
    assert.strictEqual(echecs.json.resume.tous, 3, 'le décompte ignore le statut choisi');

    const debut = refs.reussi.slice(0, 9).toLowerCase().replace(/^(.{4})/, '$1 ');
    const parRef = await appel('GET', `/api/admin/site/achats?ref=${encodeURIComponent(debut)}`, { jeton: ja });
    assert.ok(parRef.json.achats.some((x) => x.ref === refs.reussi), 'le début dicté, en minuscules, avec une espace');
    const exacte = await appel('GET', `/api/admin/site/achats?ref=${refs.autre}`, { jeton: ja });
    assert.deepStrictEqual(exacte.json.achats.map((x) => x.beneficiaire.nom), ['Paul Essomba']);

    assert.strictEqual((await liste(`&du=${jourDouala()}&au=${jourDouala()}`)).json.total, 3, 'aujourd\'hui à Douala');
    assert.strictEqual((await liste(`&au=${jourDouala(-1)}`)).json.total, 0, 'jusqu\'à hier');
    assert.strictEqual((await liste('&parPage=10&page=2')).json.achats.length, 0);
  });

  await etape('3. fiche : adresse masquée, bénéficiaire, période, journal', async () => {
    const r = await appel('GET', `/api/admin/site/achats/${refs.reussi}`, { jeton: ja });
    assert.strictEqual(r.status, 200, r.texte);
    const f = r.json.achat;
    assert.strictEqual(f.statut, 'reussi');
    assert.strictEqual(f.statutPaiement, 'succeeded');
    assert.strictEqual(f.offre.dureeMois, 12);
    assert.ok(f.periode && f.periode.debut && f.periode.fin, 'la période accordée');
    assert.strictEqual(f.recu.email, 'a***@e***.cm');
    assert.strictEqual(r.texte.toLowerCase().includes('ami@exemple'), false, 'jamais l\'adresse en clair');
    assert.deepStrictEqual(f.beneficiaire, { compte: a.id, id: a.affiche, nom: 'Awa Ngono' });
    assert.strictEqual(f.verifiable, false);
    assert.strictEqual(f.nonVerifiable, 'L\'issue de ce paiement est déjà tranchée.');
    assert.strictEqual(f.expireVers, null);
    assert.ok(f.evenements.some((e) => e.details.some((d) => d.champ === 'outcome' && d.valeur === 'succeeded')));

    const enAttente = (await appel('GET', `/api/admin/site/achats/${refs.attente}`, { jeton: ja })).json.achat;
    assert.strictEqual(enAttente.verifiable, true);
    assert.strictEqual(enAttente.nonVerifiable, null);
    assert.strictEqual(enAttente.recu.email, null);
    const cree = new Date((await paiementDe(refs.attente)).created_at).getTime();
    assert.strictEqual(new Date(enAttente.expireVers).getTime(), cree + 30 * 60_000, 'expire 30 minutes après');

    for (const ref of ['AB0000000000000000ZZ', 'pas-une-ref']) {
      const x = await appel('GET', `/api/admin/site/achats/${ref}`, { jeton: ja });
      assert.strictEqual(x.status, 404, ref);
      assert.strictEqual(x.json.code, 'ACHAT_INTROUVABLE');
    }
  });

  await etape('4. simulateur : nouvelle demande sans effet, journalisée ; achat tranché refusé', async () => {
    const r = await appel('POST', `/api/admin/site/achats/${refs.attente}/verifier`, { jeton: ja });
    assert.strictEqual(r.status, 200, r.texte);
    assert.deepStrictEqual(r.json.verification, { avant: 'en_attente', apres: 'en_attente', change: false });
    assert.strictEqual(r.json.achat.ref, refs.attente);
    assert.strictEqual(Number((await paiementDe(refs.attente)).status), P.PENDING, 'le simulateur ne tranche jamais à la demande');

    const t = await appel('POST', `/api/admin/site/achats/${refs.reussi}/verifier`, { jeton: ja });
    assert.strictEqual(t.status, 409, t.texte);
    assert.strictEqual(t.json.code, 'ACHAT_NON_VERIFIABLE');
    assert.strictEqual((await appel('POST', '/api/admin/site/achats/AB0000000000000000ZZ/verifier', { jeton: ja })).status, 404);

    assert.deepStrictEqual((await auditDe(admin.id)).map((x) => ({ ...x, status_code: Number(x.status_code) })), [{
      action: 'billing.purchases.verify', target_type: 'site_purchase', target_id: refs.attente, status_code: 200,
    }], 'la demande aboutie au journal, les refus non');
  });

  // ── CinetPay, contre un faux réseau ──
  process.env.CINETPAY_API_KEY = 'sk_test_essai';
  process.env.CINETPAY_API_PASSWORD = 'mot-de-passe';
  brancherFauxCinetpay();

  await etape('5. CinetPay : succès lu à la demande, payeur masqué', async () => {
    const etat = (await appel('GET', '/api/admin/site/achats', { jeton: ja })).json.etat;
    assert.deepStrictEqual(etat, { ouvert: true, fournisseur: 'cinetpay', argentReel: false, possible: true });
    const ref = await acheter(b, 'plus_annuel');
    const avant = (await appel('GET', `/api/admin/site/achats/${ref}`, { jeton: ja })).json.achat;
    assert.strictEqual(avant.verifiable, true);
    assert.deepStrictEqual(avant.references, { fournisseur: ref, transaction: `cp-${ref}` });

    const attente = await appel('POST', `/api/admin/site/achats/${ref}/verifier`, { jeton: ja });
    assert.deepStrictEqual(attente.json.verification, { avant: 'en_attente', apres: 'en_attente', change: false });

    faux.statuts[ref] = 'SUCCESS';
    const r = await appel('POST', `/api/admin/site/achats/${ref}/verifier`, { jeton: ja });
    assert.strictEqual(r.status, 200, r.texte);
    assert.deepStrictEqual(r.json.verification, { avant: 'en_attente', apres: 'reussi', change: true });
    assert.ok(r.json.achat.periode, 'la période accordée par le règlement');
    const p = await paiementDe(ref);
    assert.strictEqual(Number(p.status), P.SUCCEEDED);
    const ev = r.json.achat.evenements.find((e) => e.type === 'statut:SUCCESS');
    assert.ok(ev, r.texte);
    assert.strictEqual(ev.payeur, '••• 03');
    assert.ok(ev.details.some((d) => d.champ === 'status' && d.valeur === 'SUCCESS'));
    assert.strictEqual(r.texte.includes('690112203'), false, 'jamais le numéro du payeur');
    const [[brut]] = await pool.execute(
      "SELECT payload FROM payment_event WHERE payment_id = ? AND event_type = 'statut:SUCCESS'", [p.id],
    );
    assert.ok(JSON.stringify(brut.payload).includes('690112203'), 'il reste au journal du serveur');

    const rejoue = await appel('POST', `/api/admin/site/achats/${ref}/verifier`, { jeton: ja });
    assert.strictEqual(rejoue.status, 409, 'tranché : plus rien à demander');
  });

  await etape('5b. CinetPay : expiré chez nous, payé chez lui → la période est due', async () => {
    const ref = await acheter(b, 'impulsion_annuel');
    await vieillir((await paiementDe(ref)).id, 40 * 60);
    await reconcilePending();
    const exp = (await appel('GET', `/api/admin/site/achats/${ref}`, { jeton: ja })).json.achat;
    assert.strictEqual(exp.statut, 'expire');
    assert.strictEqual(exp.verifiable, true, 'un succès tardif reste possible');
    faux.statuts[ref] = 'SUCCESS';
    const r = await appel('POST', `/api/admin/site/achats/${ref}/verifier`, { jeton: ja });
    assert.deepStrictEqual(r.json.verification, { avant: 'expire', apres: 'reussi', change: true });
    assert.ok(r.json.achat.periode);
  });

  await etape('5c. CinetPay muet : 502 ; sans clés : refus', async () => {
    const ref = await acheter(b, 'impulsion_annuel');
    faux.enPanne = true;
    const muet = await appel('POST', `/api/admin/site/achats/${ref}/verifier`, { jeton: ja });
    assert.strictEqual(muet.status, 502, muet.texte);
    assert.strictEqual(muet.json.code, 'ACHAT_FOURNISSEUR_MUET');
    faux.enPanne = false;
    assert.strictEqual(Number((await paiementDe(ref)).status), P.PENDING);

    process.env.CINETPAY_API_KEY = '';
    const f = (await appel('GET', `/api/admin/site/achats/${ref}`, { jeton: ja })).json.achat;
    assert.strictEqual(f.verifiable, false);
    assert.match(f.nonVerifiable, /clés/);
    const r = await appel('POST', `/api/admin/site/achats/${ref}/verifier`, { jeton: ja });
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.json.code, 'ACHAT_NON_VERIFIABLE');
    process.env.CINETPAY_API_KEY = 'sk_test_essai';
  });

  await etape('6. filtres invalides : refus nommés', async () => {
    for (const [q, champ] of [
      ['statut=paye', 'statut'], ['ref=AB!', 'ref'], ['id=12', 'id'], ['du=2026-02-30', 'du'],
      [`du=${jourDouala()}&au=${jourDouala(-1)}`, 'au'], ['parPage=5', 'parPage'], ['page=0', 'page'],
    ]) {
      const r = await appel('GET', `/api/admin/site/achats?${q}`, { jeton: ja });
      assert.strictEqual(r.status, 400, `${q} : ${r.texte}`);
      assert.strictEqual(r.json.code, 'ACHAT_FILTRE_INVALIDE');
      assert.deepStrictEqual(r.json.details, { champ }, q);
    }
  });

  /* ── Ménage ─────────────────────────────────────────────────────────── */
  await menage();
  if (!process.exitCode) console.log(`✓ achats du site (back-office), contre la base : ${ok} étapes`);
})().catch(async (e) => {
  console.error(e);
  process.exitCode = 1;
  await menage().catch((err) => console.error(err));
});

async function menage() {
  cinetpay._reset();
  if (serveur) serveur.close();
  try {
    if (comptes.length) {
      const marques = comptes.map(() => '?').join(',');
      await pool.execute(`DELETE FROM admin_audit WHERE admin_id IN (${marques})`, comptes);
      await pool.execute(
        `DELETE e FROM payment_event e JOIN payment p ON p.id = e.payment_id WHERE p.alanyaID IN (${marques})`,
        comptes,
      );
      await pool.execute(`DELETE FROM users WHERE alanyaID IN (${marques})`, comptes);
    }
    await pool.execute('DELETE FROM job_queue WHERE id > ?', [premierJob]);
    if (achatOuvertAvant === null) await pool.execute("DELETE FROM site_reglage WHERE cle = 'achat_ouvert'");
    else if (achatOuvertAvant !== undefined) {
      await pool.execute("UPDATE site_reglage SET valeur = ? WHERE cle = 'achat_ouvert'", [achatOuvertAvant]);
    }
  } finally {
    await pool.end();
  }
}
