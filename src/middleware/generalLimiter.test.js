/**
 * Limiteur général derrière le relais d'alanyabox.com — `node src/middleware/generalLimiter.test.js`.
 *
 * Tous les visiteurs du site arrivent par le relais nginx du serveur BD, donc avec la même
 * adresse. Le relais authentifié (X-Site-Relay) transmet l'adresse du visiteur : chacun a alors
 * son propre quota de 300 requêtes par minute. Sans relais authentifié, l'en-tête transmis est
 * ignoré et tout le monde partage le quota de l'adresse de connexion.
 */
const assert = require('assert');
const http = require('http');

process.env.SITE_RELAY_SECRET = 's'.repeat(40);
const express = require('express');
const { generalLimiter } = require('./rateLimiter');

const app = express();
app.set('trust proxy', 1);
app.use(generalLimiter);
app.get('/x', (req, res) => res.json({ ok: true }));

async function main() {
  const serveur = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((r) => serveur.once('listening', r));
  const base = `http://127.0.0.1:${serveur.address().port}/x`;
  const demander = (entetes) => fetch(base, { headers: entetes }).then((r) => r.status);
  const relais = (ip) => ({ 'X-Site-Relay': process.env.SITE_RELAY_SECRET, 'X-Site-Client-IP': ip });
  try {
    for (let i = 0; i < 300; i++) assert.strictEqual(await demander(relais('10.0.0.1')), 200);
    assert.strictEqual(await demander(relais('10.0.0.1')), 429, 'le visiteur A a épuisé son quota');
    assert.strictEqual(await demander(relais('10.0.0.2')), 200, 'le visiteur B garde le sien');

    // Faux relais : l'adresse transmise est ignorée, tous partagent le quota de la connexion.
    const faux = (ip) => ({ 'X-Site-Relay': 'mauvais-secret-'.padEnd(40, 'x'), 'X-Site-Client-IP': ip });
    for (let i = 0; i < 300; i++) assert.strictEqual(await demander(faux(`10.1.${i >> 8}.${i & 255}`)), 200);
    assert.strictEqual(await demander(faux('10.9.9.9')), 429, 'sans le bon secret, une seule clé');
    assert.strictEqual(await demander({}), 429, 'même clé que les requêtes sans en-tête');
    console.log('✓ limiteur général : un quota par visiteur derrière le relais authentifié, sinon par connexion');
  } finally {
    serveur.close();
  }
}

main().catch((e) => {
  console.error(`✗ ${e.message}`);
  process.exitCode = 1;
});
