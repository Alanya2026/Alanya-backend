/**
 * Les achats du site vus du back-office, sans base —
 * `node src/services/site/achatsAdminRegles.test.js`.
 *
 * Filtres de la liste, masques (adresse du reçu, numéro du payeur), ce qui
 * sort du journal du fournisseur, et quand une nouvelle vérification a un
 * sens. Le parcours sur une vraie base est dans achatsAdmin.db.test.js.
 */
const assert = require('assert');
const R = require('./achatsAdminRegles');
const { PAYMENT_STATUS: P } = require('../../constants/billing');

let ok = 0;
const test = (nom, fn) => {
  try {
    fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};

const refus = (fn, champ) => assert.throws(fn, (e) => e.code === 'ACHAT_FILTRE_INVALIDE' && e.status === 400
  && e.details?.champ === champ, `refus attendu sur ${champ}`);

test('référence : telle qu\'on la dicte', () => {
  assert.deepStrictEqual(R.lireReference('AB854CP28TYBPWN8EXQM'), { exacte: 'AB854CP28TYBPWN8EXQM' });
  assert.deepStrictEqual(R.lireReference(' ab854 cp28-tybp wn8e xqm '), { exacte: 'AB854CP28TYBPWN8EXQM' });
  assert.deepStrictEqual(R.lireReference('854CP2'), { prefixe: 'AB854CP2' }, '« AB » ajouté');
  assert.deepStrictEqual(R.lireReference('ABO1IL'), { prefixe: 'AB0111' }, 'O lu 0, I et L lus 1');
  assert.strictEqual(R.lireReference(''), null);
  assert.strictEqual(R.lireReference(undefined), null);
  refus(() => R.lireReference('AB'), 'ref');
  refus(() => R.lireReference('ABU2'), 'ref');
  refus(() => R.lireReference("AB12' OR 1=1"), 'ref');
  refus(() => R.lireReference('AB12%'), 'ref');
  refus(() => R.lireReference(`AB${'1'.repeat(19)}`), 'ref');
});

test('jour à Douala → instant UTC', () => {
  assert.strictEqual(R.debutJourDouala('2026-12-31').toISOString(), '2026-12-30T23:00:00.000Z');
  assert.strictEqual(R.debutJourDouala('2027-03-01').toISOString(), '2027-02-28T23:00:00.000Z');
  assert.strictEqual(R.debutJourDouala('2026-02-30'), null);
  assert.strictEqual(R.debutJourDouala('31/12/2026'), null);
  assert.strictEqual(R.debutJourDouala(''), null);
});

test('filtres : valeurs par défaut', () => {
  assert.deepStrictEqual(R.lireFiltres({}), {
    statuts: null, ref: null, ids: null, du: null, au: null, page: 1, parPage: 25,
  });
  assert.deepStrictEqual(R.clauseFiltres(R.lireFiltres({})), { sql: '', params: [] });
});

test('filtres : statut, référence, ID, période', () => {
  const f = R.lireFiltres({
    statut: 'en_attente', ref: 'AB854C', id: '00 12 34 56', du: '2026-12-01', au: '2026-12-31', page: '2', parPage: '50',
  });
  assert.deepStrictEqual(f.statuts, [P.CREATED, P.PENDING], 'en attente : créé ou transmis');
  assert.deepStrictEqual(f.ref, { prefixe: 'AB854C' });
  assert.deepStrictEqual(f.ids, ['00123456', '0123456', '123456'], 'un ancien ID se retrouve sans ses zéros');
  assert.strictEqual(f.du.toISOString(), '2026-11-30T23:00:00.000Z');
  assert.strictEqual(f.au.toISOString(), '2026-12-31T23:00:00.000Z', 'le dernier jour est compris');
  assert.strictEqual(f.page, 2);
  assert.strictEqual(f.parPage, 50);
  const c = R.clauseFiltres(f);
  assert.strictEqual(c.sql, 'WHERE p.status IN (?, ?) AND sp.public_ref LIKE ? AND u.alanyaPhone IN (?, ?, ?)'
    + ' AND sp.created_at >= ? AND sp.created_at < ?');
  assert.deepStrictEqual(c.params, [P.CREATED, P.PENDING, 'AB854C%', '00123456', '0123456', '123456', f.du, f.au]);
  const s = R.clauseFiltres(f, { sansStatut: true });
  assert.ok(!s.sql.includes('status'), 'le décompte par statut garde les autres filtres seuls');
  assert.strictEqual(s.params.length, 6);
  assert.deepStrictEqual(R.clauseFiltres(R.lireFiltres({ ref: 'AB854CP28TYBPWN8EXQM' })),
    { sql: 'WHERE sp.public_ref = ?', params: ['AB854CP28TYBPWN8EXQM'] });
  assert.deepStrictEqual(R.lireFiltres({ statut: 'reussi' }).statuts, [P.SUCCEEDED]);
});

test('filtres : refus nommés', () => {
  refus(() => R.lireFiltres({ statut: 'paye' }), 'statut');
  refus(() => R.lireFiltres({ statut: 'constructor' }), 'statut');
  refus(() => R.lireFiltres({ id: '12' }), 'id');
  refus(() => R.lireFiltres({ id: 'abc' }), 'id');
  refus(() => R.lireFiltres({ du: '2026-13-01' }), 'du');
  refus(() => R.lireFiltres({ du: '2026-12-31', au: '2026-12-01' }), 'au');
  refus(() => R.lireFiltres({ page: '0' }), 'page');
  refus(() => R.lireFiltres({ page: '1.5' }), 'page');
  refus(() => R.lireFiltres({ parPage: '1000' }), 'parPage');
  refus(() => R.lireFiltres({ parPage: '5' }), 'parPage');
  assert.strictEqual(R.lireFiltres({ du: '2026-12-31', au: '2026-12-31' }).au.toISOString(), '2026-12-31T23:00:00.000Z',
    'un seul jour');
});

test('masques : adresse du reçu, numéro', () => {
  assert.strictEqual(R.masquerEmail('ami@exemple.cm'), 'a***@e***.cm');
  assert.strictEqual(R.masquerEmail('jean.paul@mail.yahoo.fr'), 'j***@m***.fr');
  assert.strictEqual(R.masquerEmail('x@localhost'), 'x***@l***');
  assert.strictEqual(R.masquerEmail('éloïse@exemple.cm'), 'é***@e***.cm');
  assert.strictEqual(R.masquerEmail('pas-une-adresse'), '***');
  assert.strictEqual(R.masquerEmail(null), null);
  assert.strictEqual(R.masquerEmail(''), null);
  assert.strictEqual(R.masquerNumero('237699000003'), '••• 03');
  assert.strictEqual(R.masquerNumero('+237 6 99 00 00 03'), '••• 03');
  assert.strictEqual(R.masquerNumero('123'), '•••');
  assert.strictEqual(R.masquerNumero(null), null);
});

test('journal du fournisseur : le payeur masqué, les champs inconnus gardés au serveur', () => {
  const e = R.evenementVisible({
    id: 9,
    event_type: 'statut:SUCCESS',
    signature_ok: 1,
    received_at: new Date('2026-12-31T10:00:00Z'),
    payload: JSON.stringify({
      code: 100, status: 'SUCCESS', merchant_transaction_id: 'AB854CP28TYBPWN8EXQM', transaction_id: 'cp-1',
      payeur: '237699000003', client: { telephone: '237677000001' }, autre: 'x',
    }),
  });
  assert.deepStrictEqual(e, {
    id: 9,
    date: '2026-12-31T10:00:00.000Z',
    type: 'statut:SUCCESS',
    signatureOk: true,
    details: [
      { champ: 'status', valeur: 'SUCCESS' },
      { champ: 'code', valeur: '100' },
      { champ: 'merchant_transaction_id', valeur: 'AB854CP28TYBPWN8EXQM' },
      { champ: 'transaction_id', valeur: 'cp-1' },
    ],
    payeur: '••• 03',
    autresChamps: 2,
  });
  const texte = JSON.stringify(e);
  assert.ok(!texte.includes('699000003') && !texte.includes('677000001'), 'aucun numéro en clair');
  // Une notification CinetPay : le jeton déjà remplacé par « *** » au journal.
  const n = R.evenementVisible({ id: 1, event_type: 'notification', signature_ok: 0, payload: { notify_token: '***', merchant_transaction_id: 'AB1' } });
  assert.deepStrictEqual(n.details, [{ champ: 'merchant_transaction_id', valeur: 'AB1' }]);
  assert.strictEqual(n.autresChamps, 1);
  assert.strictEqual(n.payeur, null);
  assert.deepStrictEqual(R.evenementVisible({ id: 2, event_type: 'illisible', signature_ok: 0, payload: '{pas du json' }).details, []);
});

const ligne = {
  payment_id: 80,
  public_ref: 'AB854CP28TYBPWN8EXQM',
  created_at: new Date('2026-12-31T18:33:40Z'),
  status: P.PENDING,
  provider: 'cinetpay',
  amount: 12000,
  currency: 'XAF',
  failure_code: null,
  confirmed_at: null,
  alanyaID: 47,
  plan_code: 'confort_annuel',
  name_i18n: '{"fr": "Confort", "en": "Confort"}',
  duration_months: 12,
  nom: 'Chris Manuel',
  alanyaPhone: '72901284',
  receipt_email: 'ami@exemple.cm',
  receipt_sent_at: null,
  provider_txn: 'cp-AB854',
  last_check_at: null,
  provider_ref: 'AB854CP28TYBPWN8EXQM',
  paiement_cree_le: new Date('2026-12-31T18:33:40Z'),
  starts_at: null,
  ends_at: null,
};
const cinetpayPret = { fetchStatus: async () => ({}), isConfigured: () => true };

test('ligne de la liste : ni adresse ni numéro', () => {
  assert.deepStrictEqual(R.ligneAchat(ligne), {
    ref: 'AB854CP28TYBPWN8EXQM',
    statut: 'en_attente',
    offre: { code: 'confort_annuel', nom: 'Confort' },
    montant: 12000,
    devise: 'XAF',
    beneficiaire: { compte: 47, id: '72 90 12 84', nom: 'Chris Manuel' },
    fournisseur: 'cinetpay',
    simule: false,
    motif: null,
    creeLe: '2026-12-31T18:33:40.000Z',
    confirmeLe: null,
  });
  const compteSupprime = R.ligneAchat({ ...ligne, alanyaPhone: null, nom: null });
  assert.deepStrictEqual(compteSupprime.beneficiaire, { compte: 47, id: null, nom: null });
});

test('nouvelle vérification : quand elle a un sens', () => {
  assert.strictEqual(R.raisonNonVerifiable(ligne, cinetpayPret), null);
  assert.strictEqual(R.raisonNonVerifiable({ ...ligne, status: P.CREATED }, cinetpayPret), null);
  assert.strictEqual(R.raisonNonVerifiable({ ...ligne, status: P.EXPIRED }, cinetpayPret), null,
    'expiré : un succès tardif accorde encore la période');
  for (const s of [P.SUCCEEDED, P.FAILED, P.REFUNDED]) {
    assert.match(R.raisonNonVerifiable({ ...ligne, status: s }, cinetpayPret), /déjà tranchée/);
  }
  assert.match(R.raisonNonVerifiable({ ...ligne, provider_ref: null }, cinetpayPret), /pas été transmis/);
  assert.match(R.raisonNonVerifiable(ligne, null), /inconnu/);
  assert.match(R.raisonNonVerifiable(ligne, { ...cinetpayPret, isConfigured: () => false }), /clés/);
  assert.strictEqual(R.raisonNonVerifiable({ ...ligne, provider: 'simulated' }, { fetchStatus: async () => ({}) }), null);
});

test('fiche : adresse masquée, expiration, période, journal', () => {
  const maintenant = new Date('2026-12-31T18:40:00Z');
  const f = R.ficheAchat(ligne, {
    evenements: [{ id: 3, event_type: 'statut:PENDING', signature_ok: 1, payload: { payeur: '237699000003' }, received_at: maintenant }],
    ttlMs: 30 * 60_000,
    raison: null,
    maintenant,
  });
  assert.strictEqual(f.statutPaiement, 'pending');
  assert.deepStrictEqual(f.offre, { code: 'confort_annuel', nom: 'Confort', dureeMois: 12 });
  assert.strictEqual(f.expireVers, '2026-12-31T19:03:40.000Z');
  assert.deepStrictEqual(f.recu, { email: 'a***@e***.cm', envoyeLe: null, adresseEffacee: false });
  assert.deepStrictEqual(f.references, { fournisseur: 'AB854CP28TYBPWN8EXQM', transaction: 'cp-AB854' });
  assert.strictEqual(f.periode, null);
  assert.strictEqual(f.verifiable, true);
  assert.strictEqual(f.nonVerifiable, null);
  assert.strictEqual(f.evenements[0].payeur, '••• 03');
  const texte = JSON.stringify(f);
  assert.ok(!texte.includes('ami@exemple.cm'), 'l\'adresse ne sort jamais en clair');
  assert.ok(!texte.includes('699000003'), 'le numéro du payeur non plus');

  const reussi = R.ficheAchat({
    ...ligne, status: P.SUCCEEDED, confirmed_at: maintenant, receipt_sent_at: maintenant,
    starts_at: new Date('2027-03-31T22:59:59Z'), ends_at: new Date('2028-03-31T22:59:59Z'),
  }, { ttlMs: 30 * 60_000, raison: 'L\'issue de ce paiement est déjà tranchée.', maintenant });
  assert.strictEqual(reussi.expireVers, null);
  assert.deepStrictEqual(reussi.periode, { debut: '2027-03-31T22:59:59.000Z', fin: '2028-03-31T22:59:59.000Z' });
  assert.strictEqual(reussi.recu.envoyeLe, maintenant.toISOString());
  assert.strictEqual(reussi.verifiable, false);

  const vieux = R.ficheAchat({ ...ligne, receipt_email: null, created_at: new Date('2025-11-30T10:00:00Z') },
    { ttlMs: 1, raison: null, maintenant });
  assert.strictEqual(vieux.recu.adresseEffacee, true, 'effacée après 12 mois : la page le dit');
  const sansAdresse = R.ficheAchat({ ...ligne, receipt_email: null }, { ttlMs: 1, raison: null, maintenant });
  assert.deepStrictEqual(sansAdresse.recu, { email: null, envoyeLe: null, adresseEffacee: false });
});

test('décompte par statut et argent encaissé', () => {
  const r = R.resumer([
    { status: P.CREATED, n: 1, montant: 3800, devise: 'XAF' },
    { status: P.PENDING, n: 2, montant: 7600, devise: 'XAF' },
    { status: P.SUCCEEDED, n: 3, montant: '36000', devise: 'XAF' },
    { status: P.EXPIRED, n: 1, montant: 6500, devise: 'XAF' },
  ]);
  assert.deepStrictEqual(r, {
    tous: 7, en_attente: 3, reussi: 3, echoue: 0, expire: 1, rembourse: 0, encaisse: { montant: 36000, devise: 'XAF' },
  });
  assert.deepStrictEqual(R.resumer([]).encaisse, { montant: 0, devise: null });
});

if (!process.exitCode) console.log(`✓ achats du site (back-office) : ${ok} tests`);
