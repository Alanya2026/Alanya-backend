/**
 * L'achat sur alanyabox.com contre une VRAIE base — `npm run test:achat:db`.
 *
 * ⚠ Le .env de ce dépôt vise la base de production. Ce test refuse de tourner
 * ailleurs que sur une base locale dont le nom finit par `_test`. Il exige le
 * schéma de la prod jusqu'à la migration 138 (copie de la structure, ou toutes
 * les migrations) avec ses offres et `billing_settings` ; il applique la 139
 * lui-même, deux fois (elle est réexécutable).
 *
 *   DB_HOST=127.0.0.1 DB_PORT=3399 DB_USER=root DB_PASSWORD= DB_NAME=achat_test \
 *     NODE_ENV=test node src/services/site/achat.db.test.js
 *
 * Ce qu'il prouve, par les vraies routes HTTP :
 *  1. Achat fermé : refus pour tous sans dire si l'ID existe ; ouvert aux testeurs.
 *  2. Bénéficiaire : nom masqué ; ID inconnu, exclu ou en suppression introuvable ;
 *     un ancien ID affiché avec ses zéros est retrouvé.
 *  3. Simulateur : paiement en attente, fausse page, succès → période au
 *     bénéficiaire après la grâce ; réponse rejouée sans effet ; reçu marqué.
 *  4. Échec : aucune période ; des achats en attente ne bloquent ni un autre
 *     achat pour le même ID, ni les paiements de l'application.
 *  5. Expiration, puis succès tardif : la période est accordée.
 *  6. CinetPay (faux réseau) : jeton de notification vérifié, issue lue par
 *     l'appel de statut ; la page de retour le demande (une fois par 15 s).
 *  7. Production : ni simulateur ni bac à sable pour un compte ordinaire.
 *  8. Plafonds par visiteur ; retour du fournisseur en GET et en POST.
 *  9. Adresse du reçu effacée 12 mois après l'achat, pas avant.
 */

const hote = process.env.DB_HOST || '';
const base = process.env.DB_NAME || '';
if (!/^(127\.0\.0\.1|localhost)$/.test(hote) || !/_test$/.test(base)) {
  console.error(
    `✗ achat.db.test : refusé sur ${hote || '?'}/${base || '?'}. `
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

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');

const pool = require('../../config/db');
const { generateUniquePhone } = require('../alanyaPhoneService');
const { formatDisplay } = require('../../utils/alanyaPhone');
const { invalidateBillingSettings } = require('../billing/settings');
const { processOneJob } = require('../jobQueue');
const {
  registerPaymentJobHandlers, reconcilePending, handleWebhook, preparePayment,
} = require('../payments/paymentService');
const simulated = require('../payments/providers/simulated');
const cinetpay = require('../payments/providers/cinetpay');
const { contenuPublic, invaliderContenu } = require('./contenuSite');
const { effacerAdressesRecus, GARDE_ADRESSE_MOIS } = require('./recuAchat');
const { PAYMENT_STATUS: P, PERIOD_SOURCE } = require('../../constants/billing');

const comptes = [];
let premierJob = 0;
let serveur;
let racine;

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

async function appliquerMigration() {
  const c = await mysql.createConnection({
    host: hote,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: base,
    multipleStatements: true,
  });
  const sql = fs.readFileSync(path.join(__dirname, '../../../migrations/139_achat_site.sql'), 'utf8');
  await c.query(sql);
  await c.query(sql);
  await c.end();
}

async function paysDeTest() {
  const [[p]] = await pool.execute('SELECT idPays FROM pays ORDER BY idPays LIMIT 1');
  if (p) return p.idPays;
  const [r] = await pool.execute("INSERT INTO pays (libelle, prefix) VALUES ('Cameroun', '237')");
  return r.insertId;
}

async function creerCompte(nom, { exclus = false, suppression = false, phone = null } = {}) {
  const numero = phone || await generateUniquePhone(8);
  const [r] = await pool.execute(
    `INSERT INTO users (nom, pseudo, alanyaPhone, password, idPays, exclus, delete_requested_at, created_at)
     VALUES (?, ?, ?, 'test-sans-connexion', ?, ?, ?, NOW())`,
    [nom, `achat${numero}`, numero, await paysDeTest(), exclus ? 1 : 0, suppression ? new Date() : null],
  );
  comptes.push(r.insertId);
  return { id: r.insertId, phone: numero };
}

const reglage = (cle, valeur) => pool.execute(
  `INSERT INTO site_reglage (cle, valeur) VALUES (?, ?)
   ON DUPLICATE KEY UPDATE valeur = VALUES(valeur)`,
  [cle, valeur],
);

/** Un appel HTTP « venu du relais du site », pour l'adresse de visiteur donnée. */
async function appel(methode, chemin, { corps, form, ip = '41.0.0.1', entetes = {} } = {}) {
  const headers = { 'x-site-relay': process.env.SITE_RELAY_SECRET, 'x-site-client-ip': ip, ...entetes };
  let body;
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  } else if (corps !== undefined) {
    headers['content-type'] = headers['content-type'] || 'application/json';
    body = typeof corps === 'string' ? corps : JSON.stringify(corps);
  }
  const res = await fetch(`${racine}${chemin}`, { method: methode, headers, body, redirect: 'manual' });
  const texte = await res.text();
  let json = null;
  try {
    json = JSON.parse(texte);
  } catch { /* HTML, ou vide */ }
  return { status: res.status, json, texte, location: res.headers.get('location') };
}

const paiementDe = async (ref) => {
  const [[p]] = await pool.execute(
    `SELECT p.*, sp.public_ref, sp.receipt_email, sp.receipt_sent_at, sp.provider_txn, sp.checkout_url, sp.last_check_at
       FROM site_purchase sp JOIN payment p ON p.id = sp.payment_id WHERE sp.public_ref = ?`,
    [ref],
  );
  return p;
};

const periodeDe = async (paymentId) => {
  const [[per]] = await pool.execute('SELECT * FROM subscription_period WHERE payment_id = ?', [paymentId]);
  return per || null;
};

/** Exécute les jobs du simulateur déjà posés (sans attendre leur heure). */
async function executerJobs() {
  await pool.execute("UPDATE job_queue SET run_after = NOW() WHERE kind = 'payment_sim_callback' AND id > ?", [premierJob]);
  const conn = await pool.getConnection();
  try {
    let n = 0;
    while (await processOneJob(conn)) n++;
    return n;
  } finally {
    conn.release();
  }
}

const vieillir = (paymentId, secondes) => pool.execute(
  'UPDATE payment SET created_at = created_at - INTERVAL ? SECOND WHERE id = ?',
  [secondes, paymentId],
);

/** Le faux CinetPay : un statut par référence, les appels comptés. */
const faux = { statuts: {}, appels: [], creation: null };
function brancherFauxCinetpay() {
  cinetpay._reset();
  cinetpay._setFetch(async (url, opts) => {
    const u = new URL(url);
    faux.appels.push(`${opts.method} ${u.pathname}`);
    const reponse = (body, status = 200) => ({ status, text: async () => JSON.stringify(body) });
    if (u.pathname === '/v1/oauth/login') return reponse({ code: 200, status: 'OK', access_token: 'jwt', expires_in: 86400 });
    if (u.pathname === '/v1/payment' && opts.method === 'POST') {
      const b = JSON.parse(opts.body);
      faux.creation = b;
      return reponse({
        code: 200, status: 'OK', payment_token: `tok-${b.merchant_transaction_id}`,
        notify_token: `nt-${b.merchant_transaction_id}`, transaction_id: `cp-${b.merchant_transaction_id}`,
        merchant_transaction_id: b.merchant_transaction_id,
        payment_url: `https://secure.cinetpay.net/payment/tok-${b.merchant_transaction_id}`,
      });
    }
    const m = u.pathname.match(/^\/v1\/payment\/(.+)$/);
    if (m && opts.method === 'GET') {
      const ref = decodeURIComponent(m[1]);
      return reponse({ code: 2002, status: faux.statuts[ref] || 'PENDING', merchant_transaction_id: ref, transaction_id: `cp-${ref}` });
    }
    return reponse({ code: 404, status: 'NOT_FOUND' }, 404);
  });
}

const notifier = (corps, entetes = {}) => appel('POST', '/api/payments/webhook/cinetpay', { corps, entetes });

/* ── Le parcours ────────────────────────────────────────────────────── */

(async () => {
  await appliquerMigration();
  invalidateBillingSettings();
  registerPaymentJobHandlers();
  [[{ premierJob }]] = await pool.execute('SELECT COALESCE(MAX(id), 0) AS premierJob FROM job_queue');

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({
    verify: (req, _res, buf) => {
      if (req.originalUrl.startsWith('/api/payments/webhook/')) req.rawBody = Buffer.from(buf);
    },
  }));
  app.use('/api/payments/webhook/', express.urlencoded({
    extended: false,
    verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); },
  }));
  app.use('/api/site', require('../../routes/site'));
  app.use('/api/payments', require('../../routes/payments'));
  serveur = app.listen(0, '127.0.0.1');
  await new Promise((r) => serveur.once('listening', r));
  racine = `http://127.0.0.1:${serveur.address().port}`;

  const [[settings]] = await pool.execute('SELECT grace_until FROM billing_settings WHERE id = 1');
  const a = await creerCompte('Chris Manuel');
  const testeur = await creerCompte('Test Eur');
  const exclu = await creerCompte('Exclu Compte', { exclus: true });
  const partant = await creerCompte('Partant Compte', { suppression: true });
  const ancien = await creerCompte('Ancien Numéro', { phone: `9${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}` });
  const idA = formatDisplay(a.phone);

  await reglage('achat_ouvert', '0');

  await etape('1. achat fermé : refus pour tous, sans dire si l\'ID existe', async () => {
    for (const id of [a.phone, '99999999']) {
      const r = await appel('GET', `/api/site/beneficiaire?id=${id}`, { ip: '41.0.1.1' });
      assert.strictEqual(r.status, 403, r.texte);
      assert.strictEqual(r.json.code, 'ACHAT_FERME');
    }
    const r = await appel('POST', '/api/site/achats', { corps: { id: a.phone, offre: 'confort_annuel' }, ip: '41.0.1.1' });
    assert.strictEqual(r.json.code, 'ACHAT_FERME');
    process.env.BILLING_TEST_USERS = String(testeur.id);
    const t = await appel('GET', `/api/site/beneficiaire?id=${testeur.phone}`, { ip: '41.0.1.1' });
    assert.strictEqual(t.status, 200, 'un testeur essaie le parcours achat fermé');
    process.env.BILLING_TEST_USERS = '';
  });

  await reglage('achat_ouvert', '1');

  await etape('2. bénéficiaire : nom masqué, comptes exclus ou partants introuvables', async () => {
    const r = await appel('GET', `/api/site/beneficiaire?id=${encodeURIComponent(idA)}`, { ip: '41.0.2.1' });
    assert.strictEqual(r.status, 200, r.texte);
    assert.deepStrictEqual(r.json, { id: idA, nom: 'Ch*** M***.' });
    assert.strictEqual(r.texte.includes('Manuel'), false);
    for (const [id, code, statut] of [
      ['99999999', 'ACHAT_ID_INCONNU', 404], [exclu.phone, 'ACHAT_ID_INCONNU', 404],
      [partant.phone, 'ACHAT_ID_INCONNU', 404], ['12', 'ACHAT_ID_INVALIDE', 400], ['', 'ACHAT_ID_INVALIDE', 400],
    ]) {
      const x = await appel('GET', `/api/site/beneficiaire?id=${id}`, { ip: '41.0.2.1' });
      assert.strictEqual(x.status, statut, `${id} : ${x.texte}`);
      assert.strictEqual(x.json.code, code);
    }
    const vieux = await appel('GET', `/api/site/beneficiaire?id=${ancien.phone.padStart(8, '0')}`, { ip: '41.0.2.1' });
    assert.strictEqual(vieux.status, 200, 'l\'ID affiché avec ses zéros');
    assert.strictEqual(vieux.json.nom, 'An*** N***.');
  });

  let achat1;
  await etape('3. simulateur : de l\'achat à la période du bénéficiaire', async () => {
    for (const [corps, code] of [
      [{ id: a.phone, offre: 'inconnue' }, 'ACHAT_OFFRE_INCONNUE'],
      [{ id: a.phone, offre: 'elite_annuel' }, 'ACHAT_OFFRE_INCONNUE'],
      [{ id: a.phone, offre: 'plus_mensuel' }, 'ACHAT_OFFRE_INCONNUE'],
      [{ id: a.phone, offre: 'confort_annuel', email: 'pas une adresse' }, 'ACHAT_EMAIL_INVALIDE'],
      [{ id: '99999999', offre: 'confort_annuel' }, 'ACHAT_ID_INCONNU'],
    ]) {
      const r = await appel('POST', '/api/site/achats', { corps, ip: '41.0.3.1' });
      assert.strictEqual(r.json?.code, code, `${JSON.stringify(corps)} : ${r.texte}`);
    }
    const r = await appel('POST', '/api/site/achats', {
      corps: { id: idA, offre: 'confort_annuel', email: ' Ami@Exemple.CM ' }, ip: '41.0.3.2',
    });
    assert.strictEqual(r.status, 201, r.texte);
    achat1 = r.json;
    assert.match(achat1.ref, /^AB[0-9A-HJKMNP-TV-Z]{18}$/);
    assert.strictEqual(achat1.url, `https://alanyabox.test/api/site/simulateur/${achat1.ref}`);
    assert.deepStrictEqual({ ...achat1, ref: undefined, url: undefined }, {
      ref: undefined, url: undefined, offre: { code: 'confort_annuel', nom: 'Confort' },
      montant: 12000, devise: 'XAF', beneficiaire: 'Ch*** M***.',
    });

    const p = await paiementDe(achat1.ref);
    assert.strictEqual(Number(p.alanyaID), a.id, 'le paiement va au compte de l\'ID');
    assert.strictEqual(Number(p.purpose), 4);
    assert.strictEqual(Number(p.status), P.PENDING);
    assert.strictEqual(p.provider, 'simulated');
    assert.strictEqual(p.channel, 'site');
    assert.strictEqual(p.msisdn, null);
    assert.strictEqual(Number(p.amount), 12000);
    assert.strictEqual(p.receipt_email, 'ami@exemple.cm');

    const s = await appel('GET', `/api/site/achats/${achat1.ref}`, { ip: '41.0.3.2' });
    assert.strictEqual(s.json.statut, 'en_attente');
    assert.strictEqual(s.json.reprendre, achat1.url);
    assert.strictEqual(s.json.jusquau, null);

    const page = await appel('GET', `/api/site/simulateur/${achat1.ref}`, { ip: '41.0.3.2' });
    assert.strictEqual(page.status, 200);
    assert.ok(page.texte.includes('Paiement simulé') && page.texte.includes('Ch*** M***.') && page.texte.includes('value="succes"'));

    const choix = await appel('POST', `/api/site/simulateur/${achat1.ref}`, { form: { issue: 'succes' }, ip: '41.0.3.2' });
    assert.strictEqual(choix.status, 303);
    assert.strictEqual(choix.location, `https://alanyabox.test/paiement?ref=${achat1.ref}`);
    assert.strictEqual(Number((await paiementDe(achat1.ref)).status), P.PENDING, 'la réponse arrive par la file, pas tout de suite');
    assert.strictEqual(await executerJobs(), 1);

    const fin = await paiementDe(achat1.ref);
    assert.strictEqual(Number(fin.status), P.SUCCEEDED);
    const per = await periodeDe(fin.id);
    assert.ok(per, 'une période');
    assert.strictEqual(Number(per.alanyaID), a.id);
    assert.strictEqual(Number(per.source), PERIOD_SOURCE.PAYMENT);
    assert.ok(new Date(per.starts_at) >= new Date(new Date(settings.grace_until).getTime() - 1000),
      'payer pendant la grâce ne la consomme pas');
    const attendu = new Date(per.starts_at);
    attendu.setUTCFullYear(attendu.getUTCFullYear() + 1);
    assert.strictEqual(new Date(per.ends_at).getTime(), attendu.getTime(), 'un an');
    const [[sub]] = await pool.execute('SELECT * FROM subscriber WHERE alanyaID = ?', [a.id]);
    assert.strictEqual(new Date(sub.current_end).getTime(), new Date(per.ends_at).getTime());
    assert.strictEqual(sub.renew_msisdn, null, 'un achat du site ne fixe pas le moyen de renouvellement');
    assert.ok(fin.receipt_sent_at, 'le reçu est parti (une fois au plus)');

    const ok2 = await appel('GET', `/api/site/achats/${achat1.ref}`, { ip: '41.0.3.2' });
    assert.strictEqual(ok2.json.statut, 'reussi');
    assert.strictEqual(ok2.json.jusquau, new Date(per.ends_at).toISOString());
    assert.strictEqual(ok2.json.reprendre, null);
  });

  await etape('3b. réponse rejouée : sans effet', async () => {
    const p = await paiementDe(achat1.ref);
    const rawBody = Buffer.from(JSON.stringify({ providerRef: p.provider_ref, outcome: 'succeeded', failureCode: null }));
    const r = await handleWebhook('simulated', { headers: { 'x-simulator-signature': simulated.sign(rawBody) }, rawBody });
    assert.deepStrictEqual(r, { accepted: true, status: 'succeeded' });
    const [periodes] = await pool.execute('SELECT id FROM subscription_period WHERE alanyaID = ?', [a.id]);
    assert.strictEqual(periodes.length, 1);
    const page = await appel('POST', `/api/site/simulateur/${achat1.ref}`, { form: { issue: 'refus' }, ip: '41.0.3.2' });
    assert.strictEqual(page.status, 303);
    assert.strictEqual(await executerJobs(), 0, 'plus rien à répondre');
  });

  await etape('4. échec : aucune période, le motif pour l\'acheteur', async () => {
    const r = await appel('POST', '/api/site/achats', { corps: { id: a.phone, offre: 'impulsion_annuel' }, ip: '41.0.4.1' });
    assert.strictEqual(r.status, 201, r.texte);
    await appel('POST', `/api/site/simulateur/${r.json.ref}`, { form: { issue: 'solde' }, ip: '41.0.4.1' });
    await executerJobs();
    const p = await paiementDe(r.json.ref);
    assert.strictEqual(Number(p.status), P.FAILED);
    assert.strictEqual(p.failure_code, 'INSUFFICIENT_FUNDS');
    assert.strictEqual(await periodeDe(p.id), null);
    const s = await appel('GET', `/api/site/achats/${r.json.ref}`, { ip: '41.0.4.1' });
    assert.strictEqual(s.json.statut, 'echoue');
    assert.strictEqual(s.json.motif, 'Solde insuffisant : rien n\'a été débité.');
  });

  const enAttente = [];
  await etape('4b. des achats en attente n\'empêchent ni un autre achat pour l\'ID, ni l\'application', async () => {
    // Pas de plafond par ID : sinon, un inconnu bloquerait les achats pour l'ID
    // d'un autre en lançant des paiements qu'il ne paie pas.
    for (let i = 0; i < 4; i++) {
      const r = await appel('POST', '/api/site/achats', { corps: { id: a.phone, offre: 'impulsion_annuel' }, ip: `41.0.4.${10 + i}` });
      assert.strictEqual(r.status, 201, r.texte);
      enAttente.push(r.json.ref);
    }
    // Le titulaire peut toujours payer dans l'application (numéro choisi).
    const prep = await preparePayment({ alanyaID: a.id, channel: 'orange_money', msisdn: '699000003' });
    assert.strictEqual(prep.number, '237699000003');
  });

  await etape('5. expiration, puis succès tardif : la période est accordée', async () => {
    const p = await paiementDe(enAttente[0]);
    await vieillir(p.id, 31 * 60);
    await reconcilePending();
    assert.strictEqual(Number((await paiementDe(enAttente[0])).status), P.EXPIRED);
    const s = await appel('GET', `/api/site/achats/${enAttente[0]}`, { ip: '41.0.5.1' });
    assert.strictEqual(s.json.statut, 'expire');
    const rawBody = Buffer.from(JSON.stringify({ providerRef: p.provider_ref, outcome: 'succeeded', failureCode: null }));
    const r = await handleWebhook('simulated', { headers: { 'x-simulator-signature': simulated.sign(rawBody) }, rawBody });
    assert.deepStrictEqual(r, { accepted: true, status: 'succeeded' });
    const per = await periodeDe(p.id);
    assert.ok(per, 'l\'argent est encaissé : la période est due');
    assert.strictEqual((await paiementDe(enAttente[0])).failure_code, null, 'le motif de l\'expiration s\'efface');
    assert.strictEqual((await appel('GET', `/api/site/achats/${enAttente[0]}`, { ip: '41.0.5.1' })).json.statut, 'reussi');
    const [[prem]] = await pool.execute(
      'SELECT ends_at FROM subscription_period WHERE payment_id = ?', [(await paiementDe(achat1.ref)).id],
    );
    assert.strictEqual(new Date(per.starts_at).getTime(), new Date(prem.ends_at).getTime(), 'à la suite de la première');
    // Un échec tardif, lui, ne change rien.
    const q = await paiementDe(enAttente[1]);
    await vieillir(q.id, 31 * 60);
    await reconcilePending();
    const raw2 = Buffer.from(JSON.stringify({ providerRef: q.provider_ref, outcome: 'failed', failureCode: 'USER_DECLINED' }));
    await handleWebhook('simulated', { headers: { 'x-simulator-signature': simulated.sign(raw2) }, rawBody: raw2 });
    const q2 = await paiementDe(enAttente[1]);
    assert.strictEqual(Number(q2.status), P.EXPIRED);
    assert.strictEqual(q2.failure_code, 'TIMEOUT');
  });

  // ── CinetPay, contre un faux réseau ──
  process.env.CINETPAY_API_KEY = 'sk_test_essai';
  process.env.CINETPAY_API_PASSWORD = 'mot-de-passe';
  brancherFauxCinetpay();
  const b = await creerCompte('Awa Ngono');

  let achatCp;
  await etape('6. CinetPay : la page du fournisseur, la référence du site, le jeton gardé', async () => {
    const r = await appel('POST', '/api/site/achats', { corps: { id: b.phone, offre: 'plus_annuel' }, ip: '41.0.6.1' });
    assert.strictEqual(r.status, 201, r.texte);
    achatCp = r.json;
    assert.strictEqual(achatCp.url, `https://secure.cinetpay.net/payment/tok-${achatCp.ref}`);
    assert.strictEqual(faux.creation.merchant_transaction_id, achatCp.ref);
    assert.strictEqual(faux.creation.amount, 6500);
    assert.strictEqual(faux.creation.notify_url, 'https://alanyabox.test/api/payments/webhook/cinetpay');
    assert.strictEqual(faux.creation.success_url, `https://alanyabox.test/api/site/achats/${achatCp.ref}/retour`);
    assert.strictEqual(faux.creation.designation, 'Abonnement AlanyaBox Essentiel (1 an)');
    const p = await paiementDe(achatCp.ref);
    assert.strictEqual(p.provider, 'cinetpay');
    assert.strictEqual(p.provider_ref, achatCp.ref);
    assert.strictEqual(p.provider_token, `nt-${achatCp.ref}`);
    assert.strictEqual(p.provider_txn, `cp-${achatCp.ref}`);
  });

  await etape('6b. notification : mauvais jeton refusé, référence inconnue acquittée', async () => {
    const avant = faux.appels.length;
    const faux1 = await notifier({ notify_token: 'faux', merchant_transaction_id: achatCp.ref, transaction_id: 'x' });
    assert.strictEqual(faux1.status, 401);
    assert.strictEqual(faux1.json.code, 'INVALID_SIGNATURE');
    assert.strictEqual(faux.appels.length, avant, 'aucun appel de statut pour une notification fausse');
    const inconnue = await notifier({ notify_token: 'x', merchant_transaction_id: 'AB0000000000000000ZZ' });
    assert.deepStrictEqual(inconnue.json, { accepted: false, reason: 'unknown_ref' });
    const [ev] = await pool.execute(
      "SELECT signature_ok, payload FROM payment_event WHERE provider = 'cinetpay' AND payment_id = ? ORDER BY id",
      [(await paiementDe(achatCp.ref)).id],
    );
    assert.strictEqual(ev.length, 1);
    assert.strictEqual(Number(ev[0].signature_ok), 0);
    assert.ok(!JSON.stringify(ev[0].payload).includes('faux'), 'le jeton reçu ne va pas au journal');
  });

  await etape('6c. notification juste : l\'issue vient de l\'appel de statut', async () => {
    const enCours = await notifier({ notify_token: `nt-${achatCp.ref}`, merchant_transaction_id: achatCp.ref });
    assert.deepStrictEqual(enCours.json, { accepted: true, status: 'pending' }, 'CinetPay dit encore PENDING');
    faux.statuts[achatCp.ref] = 'SUCCESS';
    // En formulaire, au cas où.
    const r = await appel('POST', '/api/payments/webhook/cinetpay', {
      form: { notify_token: `nt-${achatCp.ref}`, merchant_transaction_id: achatCp.ref },
    });
    assert.deepStrictEqual(r.json, { accepted: true, status: 'succeeded' });
    const p = await paiementDe(achatCp.ref);
    assert.strictEqual(Number(p.status), P.SUCCEEDED);
    assert.ok(await periodeDe(p.id));
    const [[ev]] = await pool.execute(
      "SELECT signature_ok FROM payment_event WHERE payment_id = ? AND event_type = 'statut:SUCCESS'", [p.id],
    );
    assert.strictEqual(Number(ev.signature_ok), 1, 'la réponse qui a décidé est au journal');
    assert.strictEqual(p.receipt_sent_at, null, 'pas d\'adresse, pas de reçu');
  });

  await etape('6d. sans notification : la page de retour demande le statut, 15 s au plus', async () => {
    const r = await appel('POST', '/api/site/achats', { corps: { id: b.phone, offre: 'impulsion_annuel' }, ip: '41.0.6.2' });
    const ref = r.json.ref;
    const p = await paiementDe(ref);
    const statuts = () => faux.appels.filter((x) => x === `GET /v1/payment/${ref}`).length;
    await appel('GET', `/api/site/achats/${ref}`, { ip: '41.0.6.2' });
    assert.strictEqual(statuts(), 0, 'pas avant 10 s : l\'acheteur n\'a pas pu payer');
    await vieillir(p.id, 20);
    await appel('GET', `/api/site/achats/${ref}`, { ip: '41.0.6.2' });
    await appel('GET', `/api/site/achats/${ref}`, { ip: '41.0.6.3' });
    assert.strictEqual(statuts(), 1, 'une demande pour deux pages ouvertes');
    faux.statuts[ref] = 'SUCCESS';
    await pool.execute('UPDATE site_purchase SET last_check_at = last_check_at - INTERVAL 16 SECOND WHERE payment_id = ?', [p.id]);
    const s = await appel('GET', `/api/site/achats/${ref}`, { ip: '41.0.6.2' });
    assert.strictEqual(s.json.statut, 'reussi');
    assert.ok(s.json.jusquau);
  });

  await etape('6e. réconciliation : CinetPay interrogé avant d\'expirer', async () => {
    const r = await appel('POST', '/api/site/achats', { corps: { id: b.phone, offre: 'impulsion_annuel' }, ip: '41.0.6.4' });
    const ref = r.json.ref;
    const p = await paiementDe(ref);
    await vieillir(p.id, 40 * 60);
    faux.statuts[ref] = 'SUCCESS';
    await reconcilePending();
    assert.strictEqual(Number((await paiementDe(ref)).status), P.SUCCEEDED, 'payé à la 39e minute : acquis');
    const r2 = await appel('POST', '/api/site/achats', { corps: { id: b.phone, offre: 'impulsion_annuel' }, ip: '41.0.6.4' });
    const p2 = await paiementDe(r2.json.ref);
    await vieillir(p2.id, 40 * 60);
    await reconcilePending();
    assert.strictEqual(Number((await paiementDe(r2.json.ref)).status), P.EXPIRED, 'toujours en attente chez CinetPay : expiré');
  });

  await etape('7. production : ni simulateur ni bac à sable pour un compte ordinaire', async () => {
    const avant = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const essai = (id, ip) => appel('POST', '/api/site/achats', { corps: { id, offre: 'impulsion_annuel' }, ip });
      let r = await essai(b.phone, '41.0.7.1');
      assert.strictEqual(r.status, 503, 'clés de test : rien à vendre');
      assert.strictEqual(r.json.code, 'ACHAT_INDISPONIBLE');
      invaliderContenu();
      assert.strictEqual((await contenuPublic()).contenu.reglages.achatOuvert, false, 'le bouton reste fermé sur le site');
      process.env.CINETPAY_API_KEY = '';
      r = await essai(b.phone, '41.0.7.1');
      assert.strictEqual(r.json.code, 'ACHAT_INDISPONIBLE', 'simulateur : rien à vendre');
      process.env.BILLING_TEST_USERS = String(testeur.id);
      r = await essai(testeur.phone, '41.0.7.1');
      assert.strictEqual(r.status, 201, 'un testeur, si');
      process.env.CINETPAY_API_KEY = 'sk_live_essai';
      brancherFauxCinetpay();
      r = await essai(b.phone, '41.0.7.2');
      assert.strictEqual(r.status, 201, `clés de production : en vente (${r.texte})`);
      invaliderContenu();
      assert.strictEqual((await contenuPublic()).contenu.reglages.achatOuvert, true);
      assert.ok(faux.appels.length > 0);
    } finally {
      process.env.NODE_ENV = avant;
      process.env.CINETPAY_API_KEY = 'sk_test_essai';
      process.env.BILLING_TEST_USERS = '';
      invaliderContenu();
    }
  });

  await etape('8. plafonds par visiteur ; retour du fournisseur en GET et en POST', async () => {
    // Dix ID inconnus, puis plus rien pour ce visiteur — un autre passe.
    for (let i = 0; i < 10; i++) {
      const r = await appel('GET', `/api/site/beneficiaire?id=9${String(i).padStart(7, '0')}`, { ip: '41.0.8.1' });
      assert.strictEqual(r.status, 404);
    }
    const bloque = await appel('GET', `/api/site/beneficiaire?id=${a.phone}`, { ip: '41.0.8.1' });
    assert.strictEqual(bloque.status, 429);
    assert.strictEqual(bloque.json.code, 'RATE_LIMITED');
    assert.strictEqual((await appel('GET', `/api/site/beneficiaire?id=${a.phone}`, { ip: '41.0.8.2' })).status, 200);
    // Sans le secret du relais, l'en-tête d'adresse est ignoré : tous ces
    // appels sont ceux de 127.0.0.1.
    const sansRelais = await appel('GET', `/api/site/beneficiaire?id=${a.phone}`, { ip: '41.0.8.1', entetes: { 'x-site-relay': 'faux' } });
    assert.strictEqual(sansRelais.status, 200);

    for (const m of ['GET', 'POST']) {
      const r = await appel(m, `/api/site/achats/${achat1.ref}/retour`);
      assert.strictEqual(r.status, 303);
      assert.strictEqual(r.location, `https://alanyabox.test/paiement?ref=${achat1.ref}`);
    }
    assert.strictEqual((await appel('GET', '/api/site/achats/pas-une-ref/retour')).location, 'https://alanyabox.test/paiement');
    assert.strictEqual((await appel('GET', '/api/site/achats/AB0000000000000000ZZ')).json.code, 'ACHAT_INTROUVABLE');
    assert.strictEqual((await appel('GET', '/api/site/achats/x%27%20OR%201')).json.code, 'ACHAT_INTROUVABLE');
    // La fausse page ne sert que les achats du simulateur.
    assert.strictEqual((await appel('GET', `/api/site/simulateur/${achatCp.ref}`)).status, 404);
  });

  await etape('9. adresse du reçu : effacée 12 mois après l\'achat, pas avant', async () => {
    const vieillir = (sql) => pool.execute(`UPDATE site_purchase SET created_at = ${sql} WHERE public_ref = ?`, [achat1.ref]);
    assert.strictEqual((await paiementDe(achat1.ref)).receipt_email, 'ami@exemple.cm');
    await vieillir(`NOW() - INTERVAL ${GARDE_ADRESSE_MOIS} MONTH + INTERVAL 1 HOUR`);
    await effacerAdressesRecus();
    assert.strictEqual((await paiementDe(achat1.ref)).receipt_email, 'ami@exemple.cm', 'gardée jusqu\'au bout des 12 mois');
    await vieillir(`NOW() - INTERVAL ${GARDE_ADRESSE_MOIS} MONTH - INTERVAL 1 HOUR`);
    assert.ok(await effacerAdressesRecus() >= 1);
    const p = await paiementDe(achat1.ref);
    assert.strictEqual(p.receipt_email, null, 'effacée passé 12 mois');
    assert.strictEqual(Number(p.status), P.SUCCEEDED, 'le reste de l\'achat demeure');
    assert.ok(p.receipt_sent_at);
    assert.strictEqual(await effacerAdressesRecus(), 0, 'rien à refaire au passage suivant');
  });

  /* ── Ménage ─────────────────────────────────────────────────────────── */
  cinetpay._reset();
  serveur.close();
  await pool.execute(
    `DELETE e FROM payment_event e JOIN payment p ON p.id = e.payment_id
      WHERE p.alanyaID IN (${comptes.map(() => '?').join(',')})`,
    comptes,
  );
  await pool.execute("DELETE FROM payment_event WHERE payment_id IS NULL AND provider IN ('cinetpay', 'simulated')");
  await pool.execute('DELETE FROM job_queue WHERE id > ?', [premierJob]);
  await pool.execute(`DELETE FROM users WHERE alanyaID IN (${comptes.map(() => '?').join(',')})`, comptes);
  await pool.end();
  if (!process.exitCode) console.log(`✓ achat du site, contre la base : ${ok} étapes`);
})().catch(async (e) => {
  console.error(e);
  process.exitCode = 1;
  if (serveur) serveur.close();
  try {
    if (comptes.length) await pool.execute(`DELETE FROM users WHERE alanyaID IN (${comptes.map(() => '?').join(',')})`, comptes);
  } finally {
    await pool.end();
  }
});
