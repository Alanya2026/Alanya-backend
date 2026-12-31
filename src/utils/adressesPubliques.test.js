/**
 * Adresses publiques (lot 7) — `node src/utils/adressesPubliques.test.js`.
 *
 * Éprouve :
 *   - la lecture de SITE_PUBLIC_URL et QR_BASE_URL : défaut alanyabox.com,
 *     valeur mal formée, non https ou avec identifiants refusée ;
 *   - les liens fabriqués par le serveur (QR d'identité, de contact, de
 *     connexion ; invitation de groupe) : sur alanyabox.com ;
 *   - la redirection des anciens liens www.alanya237.com/g/… (301, sans cache),
 *     jamais en boucle, jamais hors de l'hôte des liens.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');

delete process.env.SITE_PUBLIC_URL;
delete process.env.QR_BASE_URL;

const {
  DEFAUT, ANCIENS_HOTES, SITE_URL, LIENS_URL, origine, lireAdresses,
  hoteDemande, adresseRedirection, redirigerAncienHote,
} = require('./adressesPubliques');
const { identityPayload, contactPayload, loginPayload, QR_BASE_URL } = require('./qrToken');
const { inviteUrl } = require('../services/groupInviteService');

let ok = 0;
const test = async (nom, fn) => {
  try {
    await fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.stack}`);
    process.exitCode = 1;
  }
};

(async () => {
  await test('défaut : le site et les liens sont sur https://alanyabox.com', () => {
    assert.strictEqual(DEFAUT, 'https://alanyabox.com');
    assert.strictEqual(SITE_URL, 'https://alanyabox.com');
    assert.strictEqual(LIENS_URL, 'https://alanyabox.com');
    assert.strictEqual(QR_BASE_URL, 'https://alanyabox.com');
  });

  await test('liens fabriqués par le serveur : QR et invitation de groupe sur alanyabox.com', () => {
    assert.strictEqual(contactPayload('tok_C-1'), 'https://alanyabox.com/q/c/tok_C-1');
    assert.strictEqual(identityPayload('pub-1'), 'https://alanyabox.com/q/u/pub-1');
    assert.strictEqual(loginPayload('sess', 'secret'), 'https://alanyabox.com/q/l/sess.secret');
    assert.strictEqual(inviteUrl('K7mQ2pVt9LwR4hZc'), 'https://alanyabox.com/g/K7mQ2pVt9LwR4hZc');
    for (const lien of [contactPayload('a'), identityPayload('a'), inviteUrl('a')]) {
      assert.ok(!lien.includes('alanya237'), `plus d'ancien domaine : ${lien}`);
    }
  });

  await test('origine : normalisée, sans chemin ni barre finale', () => {
    const d = 'https://defaut.example';
    assert.strictEqual(origine('https://alanyabox.com/', d), 'https://alanyabox.com');
    assert.strictEqual(origine('  https://ALANYABOX.com//  ', d), 'https://alanyabox.com');
    assert.strictEqual(origine('https://alanyabox.com/chemin?x=1#a', d), 'https://alanyabox.com');
    assert.strictEqual(origine('https://alanyabox.com:8443', d), 'https://alanyabox.com:8443');
    assert.strictEqual(origine('http://localhost:3000/', d), 'http://localhost:3000');
    assert.strictEqual(origine('http://127.0.0.1:3000', d), 'http://127.0.0.1:3000');
  });

  await test('origine : vide ou refusée → défaut, avec un avertissement si posée', () => {
    const d = 'https://defaut.example';
    const avis = [];
    const avertir = (m) => avis.push(m);
    for (const vide of [undefined, null, '', '   ']) {
      assert.strictEqual(origine(vide, d, { avertir }), d);
    }
    assert.strictEqual(avis.length, 0, 'une variable absente n\'est pas une erreur');
    for (const refusee of [
      'alanyabox.com', // sans schéma
      'http://alanyabox.com', // en clair hors du poste
      'ftp://alanyabox.com',
      'javascript:alert(1)',
      'https://user:mdp@alanyabox.com',
      'https://user@alanyabox.com',
      'https://',
      'n importe quoi',
    ]) {
      assert.strictEqual(origine(refusee, d, { avertir, nom: 'QR_BASE_URL' }), d, refusee);
    }
    assert.strictEqual(avis.length, 8);
    assert.match(avis[0], /QR_BASE_URL refusée/);
  });

  await test('lireAdresses : sans QR_BASE_URL, les liens suivent le site', () => {
    assert.deepStrictEqual(lireAdresses({}), { site: DEFAUT, liens: DEFAUT });
    assert.deepStrictEqual(
      lireAdresses({ SITE_PUBLIC_URL: 'https://alanyabox.test/' }),
      { site: 'https://alanyabox.test', liens: 'https://alanyabox.test' },
    );
    assert.deepStrictEqual(
      lireAdresses({ QR_BASE_URL: 'https://www.alanya237.com' }),
      { site: DEFAUT, liens: 'https://www.alanya237.com' },
      'retour arrière possible par la variable',
    );
    assert.deepStrictEqual(
      lireAdresses({ QR_BASE_URL: 'http://www.alanya237.com', SITE_PUBLIC_URL: 'pas une adresse' }),
      { site: DEFAUT, liens: DEFAUT },
    );
  });

  await test('hoteDemande : minuscules, sans port', () => {
    assert.strictEqual(hoteDemande({ headers: { host: 'WWW.Alanya237.com:443' } }), 'www.alanya237.com');
    assert.strictEqual(hoteDemande({ get: () => 'private.alanya.cloud' }), 'private.alanya.cloud');
    assert.strictEqual(hoteDemande({ headers: { host: '[::1]:3000' } }), '[::1]');
    assert.strictEqual(hoteDemande({}), '');
    assert.strictEqual(hoteDemande(undefined), '');
  });

  await test('adresseRedirection : seulement depuis un ancien nom, vers l\'hôte des liens', () => {
    const req = (host, originalUrl) => ({ headers: { host }, originalUrl });
    assert.deepStrictEqual(ANCIENS_HOTES, ['www.alanya237.com', 'alanya237.com']);
    assert.strictEqual(
      adresseRedirection(req('www.alanya237.com', '/g/K7mQ2pVt9LwR4hZc?utm=x')),
      'https://alanyabox.com/g/K7mQ2pVt9LwR4hZc?utm=x',
    );
    assert.strictEqual(adresseRedirection(req('alanya237.com', '/q/c/abc')), 'https://alanyabox.com/q/c/abc');
    // Le relais d'alanyabox.com pose Host: private.alanya.cloud : la page est rendue.
    assert.strictEqual(adresseRedirection(req('private.alanya.cloud', '/g/x')), null);
    assert.strictEqual(adresseRedirection(req('alanyabox.com', '/g/x')), null);
    assert.strictEqual(adresseRedirection(req('localhost:3000', '/g/x')), null);
    assert.strictEqual(adresseRedirection({ params: {} }), null, 'requête sans en-tête');
    // Retour arrière (QR_BASE_URL = l'ancien nom) : aucune boucle.
    assert.strictEqual(adresseRedirection(req('www.alanya237.com', '/g/x'), 'https://www.alanya237.com'), null);
    // Jamais ailleurs que sur l'hôte des liens.
    assert.strictEqual(adresseRedirection(req('www.alanya237.com', '//evil.example/g/x')), null);
  });

  await test('redirigerAncienHote : 301 sans cache depuis www, page rendue sinon', async () => {
    const app = express();
    app.get('/g/:token', redirigerAncienHote, (_req, res) => res.type('text').send('page'));
    const serveur = http.createServer(app);
    await new Promise((r) => serveur.listen(0, '127.0.0.1', r));
    const port = serveur.address().port;
    const get = (host, chemin) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: chemin, headers: { host } }, (res) => {
        let corps = '';
        res.on('data', (c) => { corps += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, corps }));
      }).on('error', reject);
    });
    try {
      let r = await get('www.alanya237.com', '/g/K7mQ2pVt9LwR4hZc');
      assert.strictEqual(r.status, 301);
      assert.strictEqual(r.headers.location, 'https://alanyabox.com/g/K7mQ2pVt9LwR4hZc');
      assert.strictEqual(r.headers['cache-control'], 'no-store');
      assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
      r = await get('private.alanya.cloud', '/g/K7mQ2pVt9LwR4hZc');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.corps, 'page');
    } finally {
      serveur.close();
    }
  });

  if (!process.exitCode) console.log(`✓ adresses publiques : ${ok} tests`);
})().catch((e) => { console.error(e); process.exit(1); });
