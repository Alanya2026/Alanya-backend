/**
 * Adaptateur CinetPay contre un faux réseau —
 * `node src/services/payments/providers/cinetpay.test.js`.
 *
 * Les formes des réponses sont celles des SDK officiels (cinetpay-python,
 * cinetpay-js, API v1) : à confronter au bac à sable dès que les clés existent.
 */
const assert = require('assert');
const cinetpay = require('./cinetpay');

const ENV_TEST = { CINETPAY_API_KEY: 'sk_test_cle', CINETPAY_API_PASSWORD: 'mot-de-passe' };
const ENV_LIVE = { CINETPAY_API_KEY: 'sk_live_cle', CINETPAY_API_PASSWORD: 'mot-de-passe' };

let ok = 0;
const essais = [];
const test = (nom, fn) => essais.push([nom, fn]);

/** Un faux CinetPay : rejoue `reponses` dans l'ordre, garde les requêtes. */
function fauxReseau(reponses) {
  const requetes = [];
  cinetpay._reset();
  cinetpay._setFetch(async (url, opts) => {
    requetes.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : undefined });
    const r = reponses.shift();
    if (!r) throw new Error(`requête inattendue : ${opts.method} ${url}`);
    if (r instanceof Error) throw r;
    return { status: r.http ?? 200, text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)) };
  });
  return requetes;
}

const CONNEXION = { body: { code: 200, status: 'OK', access_token: 'jwt-1', token_type: 'Bearer', expires_in: 86400 } };
const CHECKOUT = {
  reference: 'AB0123456789ABCDEFGH',
  description: 'Abonnement AlanyaBox Confort (1 an)',
  email: 'ami@exemple.cm',
  successUrl: 'https://alanyabox.com/api/site/achats/AB0123456789ABCDEFGH/retour',
  failedUrl: 'https://alanyabox.com/api/site/achats/AB0123456789ABCDEFGH/retour',
  notifyUrl: 'https://alanyabox.com/api/payments/webhook/cinetpay',
};

test('configuration : bac à sable par défaut, production avec une clé sk_live_', () => {
  assert.strictEqual(cinetpay.config(ENV_TEST).baseUrl, cinetpay.SANDBOX);
  assert.strictEqual(cinetpay.config(ENV_LIVE).baseUrl, cinetpay.LIVE);
  assert.strictEqual(cinetpay.config({ ...ENV_LIVE, CINETPAY_BASE_URL: 'https://api.cinetpay.net/' }).baseUrl, cinetpay.SANDBOX);
  assert.strictEqual(cinetpay.isConfigured({}), false);
  assert.strictEqual(cinetpay.isLive(ENV_TEST), false);
  assert.strictEqual(cinetpay.isLive(ENV_LIVE), true);
  assert.deepStrictEqual(cinetpay.channels, [], 'aucun paiement depuis l\'application');
});

test('création : connexion, puis POST /v1/payment avec la référence du site', async () => {
  const req = fauxReseau([CONNEXION, {
    body: {
      code: 200, status: 'OK', payment_token: 'tok', notify_token: 'nt-secret',
      transaction_id: 'cp-txn-1', merchant_transaction_id: CHECKOUT.reference,
      payment_url: 'https://secure.cinetpay.net/payment/tok',
    },
  }]);
  const r = await cinetpay.initiate({ amount: 12000, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST);
  assert.deepStrictEqual(r, {
    providerRef: CHECKOUT.reference,
    status: 'pending',
    nextAction: { type: 'redirect', url: 'https://secure.cinetpay.net/payment/tok' },
    notifyToken: 'nt-secret',
    providerTxn: 'cp-txn-1',
  });
  assert.strictEqual(req[0].url, 'https://api.cinetpay.net/v1/oauth/login');
  assert.deepStrictEqual(req[0].body, { api_key: 'sk_test_cle', api_password: 'mot-de-passe' });
  assert.strictEqual(req[1].url, 'https://api.cinetpay.net/v1/payment');
  assert.strictEqual(req[1].headers.Authorization, 'Bearer jwt-1');
  assert.deepStrictEqual(req[1].body, {
    currency: 'XAF',
    merchant_transaction_id: CHECKOUT.reference,
    amount: 12000,
    lang: 'fr',
    designation: CHECKOUT.description,
    client_email: CHECKOUT.email,
    client_first_name: 'Client',
    client_last_name: 'AlanyaBox',
    success_url: CHECKOUT.successUrl,
    failed_url: CHECKOUT.failedUrl,
    notify_url: CHECKOUT.notifyUrl,
    channel: 'PUSH',
  });
});

test('création : le jeton sert 23 h, une seule connexion pour plusieurs appels', async () => {
  const page = { body: { payment_url: 'https://secure.cinetpay.net/p/1', notify_token: 'n' } };
  const req = fauxReseau([CONNEXION, page, { ...page }]);
  await cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST);
  await cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST);
  assert.deepStrictEqual(req.map((r) => r.url.replace(cinetpay.SANDBOX, '')), ['/v1/oauth/login', '/v1/payment', '/v1/payment']);
});

test('jeton expiré (code 1003) : renouvelé une fois, la requête rejouée', async () => {
  const req = fauxReseau([
    CONNEXION,
    { http: 401, body: { code: 1003, status: 'EXPIRED_TOKEN', description: 'Token expiré' } },
    { body: { code: 200, status: 'OK', access_token: 'jwt-2' } },
    { body: { code: 100, status: 'SUCCESS', merchant_transaction_id: CHECKOUT.reference } },
  ]);
  const r = await cinetpay.fetchStatus(CHECKOUT.reference, ENV_TEST);
  assert.strictEqual(r.outcome, 'succeeded');
  assert.strictEqual(req[3].headers.Authorization, 'Bearer jwt-2');
});

test('création refusée : aucune page de paiement, une erreur sans secret', async () => {
  fauxReseau([CONNEXION, { http: 422, body: { code: 1200, status: 'TRANSACTION_EXIST', description: 'existe déjà' } }]);
  await assert.rejects(
    () => cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST),
    (e) => /HTTP 422/.test(e.message) && !/mot-de-passe|sk_test|jwt/.test(e.message),
  );
  fauxReseau([CONNEXION, { body: { code: 200, payment_url: 'https://pirate.example/pay' } }]);
  await assert.rejects(() => cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST),
    /paiement non créé/, 'une page hors de cinetpay n\'est pas suivie');
  fauxReseau([{ http: 401, body: { code: 1005, status: 'INVALID_CREDENTIALS' } }]);
  await assert.rejects(() => cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST),
    (e) => /connexion refusée/.test(e.message) && !/mot-de-passe/.test(e.message));
});

test('création : montant, référence et adresses vérifiés avant tout appel', async () => {
  fauxReseau([]);
  await assert.rejects(() => cinetpay.initiate({ amount: 50, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST), /montant/);
  await assert.rejects(() => cinetpay.initiate({ amount: 3800.5, currency: 'XAF', checkout: CHECKOUT }, ENV_TEST), /montant/);
  await assert.rejects(() => cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: { ...CHECKOUT, reference: 'x'.repeat(31) } }, ENV_TEST), /référence/);
  await assert.rejects(() => cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: { ...CHECKOUT, notifyUrl: `https://a.cm/${'x'.repeat(120)}` } }, ENV_TEST), /120/);
  await assert.rejects(() => cinetpay.initiate({ amount: 3800, currency: 'XAF', msisdn: '237699000000' }, ENV_TEST), /page de paiement/);
  await assert.rejects(() => cinetpay.initiate({ amount: 3800, currency: 'XAF', checkout: CHECKOUT }, {}), /CINETPAY_API_KEY/);
});

test('statut : le libellé fait foi, le reste attend', () => {
  const ref = CHECKOUT.reference;
  const lu = (data) => cinetpay.lireStatut(data, ref);
  assert.deepStrictEqual(lu({ code: 100, status: 'SUCCESS', merchant_transaction_id: ref }), { outcome: 'succeeded', eventType: 'SUCCESS' });
  assert.deepStrictEqual(lu({ code: 2005, status: 'INSUFFICIENT_BALANCE' }), { outcome: 'failed', failureCode: 'INSUFFICIENT_FUNDS', eventType: 'INSUFFICIENT_BALANCE' });
  assert.deepStrictEqual(lu({ code: 2010, status: 'FAILED' }), { outcome: 'failed', failureCode: 'PROVIDER_FAILED', eventType: 'FAILED' });
  for (const s of ['INITIATED', 'PENDING', 'EXPIRED', 'OK', 'AUTRE']) assert.strictEqual(lu({ status: s }).outcome, 'pending', s);
  assert.strictEqual(lu({ code: 100 }).outcome, 'succeeded', 'sans libellé, le code');
  assert.strictEqual(lu({ code: 100, status: 'PENDING' }).outcome, 'pending', 'le libellé l\'emporte sur le code');
  assert.strictEqual(lu({ code: 100, status: 'SUCCESS', merchant_transaction_id: 'AUTRE' }).outcome, 'pending',
    'la réponse d\'un autre paiement ne règle rien');
});

test('statut : GET /v1/payment/{référence} ; une référence inconnue attend', async () => {
  const req = fauxReseau([CONNEXION,
    { body: { code: 100, status: 'SUCCESS', merchant_transaction_id: CHECKOUT.reference, transaction_id: 't', user: { name: 'X', phone_number: '+237699000000' } } },
    { http: 404, body: { code: 404, status: 'NOT_FOUND' } },
    { http: 500, body: 'pas du JSON' }]);
  const r = await cinetpay.fetchStatus(CHECKOUT.reference, ENV_TEST);
  assert.strictEqual(r.outcome, 'succeeded');
  assert.strictEqual(r.raw.payeur, '+237699000000');
  assert.strictEqual(r.raw.name, undefined, 'le nom du payeur ne va pas au journal');
  assert.strictEqual(req[1].url, `https://api.cinetpay.net/v1/payment/${CHECKOUT.reference}`);
  assert.strictEqual(req[1].method, 'GET');
  assert.strictEqual((await cinetpay.fetchStatus(CHECKOUT.reference, ENV_TEST)).outcome, 'pending');
  await assert.rejects(() => cinetpay.fetchStatus(CHECKOUT.reference, ENV_TEST), /HTTP 500/);
});

test('notification : JSON ou formulaire, le jeton hors du journal', () => {
  const corps = { notify_token: 'nt-secret', merchant_transaction_id: CHECKOUT.reference, transaction_id: 't' };
  const json = cinetpay.parseWebhook({ headers: { 'content-type': 'application/json' }, rawBody: Buffer.from(JSON.stringify(corps)) });
  assert.strictEqual(json.providerRef, CHECKOUT.reference);
  assert.strictEqual(json.notifyToken, 'nt-secret');
  assert.strictEqual(json.raw.notify_token, '***');
  assert.ok(!JSON.stringify(json.raw).includes('nt-secret'));
  const form = cinetpay.parseWebhook({
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    rawBody: Buffer.from(new URLSearchParams(corps).toString()),
  });
  assert.strictEqual(form.providerRef, CHECKOUT.reference);
  assert.strictEqual(form.notifyToken, 'nt-secret');
  assert.throws(() => cinetpay.parseWebhook({ headers: {}, rawBody: Buffer.from('pas du json') }));
});

test('notification : jeton comparé à celui de la création', () => {
  const parsed = { notifyToken: 'nt-secret' };
  assert.strictEqual(cinetpay.verifyNotification(parsed, { provider_token: 'nt-secret' }), true);
  assert.strictEqual(cinetpay.verifyNotification(parsed, { provider_token: 'autre-jeton' }), false);
  assert.strictEqual(cinetpay.verifyNotification({ notifyToken: null }, { provider_token: 'nt-secret' }), false);
  assert.strictEqual(cinetpay.verifyNotification(parsed, null), null, 'paiement inconnu : rien à comparer');
  assert.strictEqual(cinetpay.verifyNotification(parsed, { provider_token: null }), null, 'création sans jeton');
});

(async () => {
  for (const [nom, fn] of essais) {
    try {
      await fn();
      ok += 1;
    } catch (e) {
      console.error(`✗ ${nom}\n  ${e.stack || e.message}`);
      process.exitCode = 1;
    }
  }
  cinetpay._reset();
  if (!process.exitCode) console.log(`✓ CinetPay : ${ok} tests`);
})();
