/**
 * Limiteur du contenu du site derrière le relais d'alanyabox.com —
 * `node src/middleware/siteContenuLimiter.test.js`.
 *
 * La synchronisation du serveur BD lit /api/site/contenu en direct, avec l'adresse du serveur.
 * Les visiteurs qui passent par le relais arrivent avec la même adresse : sans clé par visiteur,
 * l'un d'eux pourrait épuiser le quota de la synchronisation et figer le site.
 */
const assert = require('assert');
const http = require('http');

process.env.SITE_RELAY_SECRET = 's'.repeat(40);
const express = require('express');
const { siteContenuLimiter } = require('./rateLimiter');

const app = express();
app.set('trust proxy', 1);
app.get('/contenu', siteContenuLimiter, (req, res) => res.json({ ok: true }));

async function main() {
  const serveur = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((r) => serveur.once('listening', r));
  const base = `http://127.0.0.1:${serveur.address().port}/contenu`;
  const demander = (entetes) => fetch(base, { headers: entetes }).then((r) => r.status);
  const relais = (ip) => ({ 'X-Site-Relay': process.env.SITE_RELAY_SECRET, 'X-Site-Client-IP': ip });
  try {
    for (let i = 0; i < 120; i++) assert.strictEqual(await demander(relais('10.0.0.1')), 200);
    assert.strictEqual(await demander(relais('10.0.0.1')), 429, 'le visiteur relayé a épuisé son quota');
    assert.strictEqual(await demander({}), 200, 'la synchronisation (en direct, même adresse) garde le sien');
    assert.strictEqual(await demander(relais('10.0.0.2')), 200, 'un autre visiteur aussi');

    // Faux relais : l'adresse transmise est ignorée, la clé est celle de la connexion.
    const faux = { 'X-Site-Relay': 'mauvais-secret-'.padEnd(40, 'x'), 'X-Site-Client-IP': '10.0.0.3' };
    for (let i = 0; i < 119; i++) assert.strictEqual(await demander(faux), 200);
    assert.strictEqual(await demander({}), 429, 'sans le bon secret, même quota que la connexion');
    console.log('✓ limiteur du contenu : la synchronisation garde son quota derrière le relais');
  } finally {
    serveur.close();
  }
}

main().catch((e) => {
  console.error(`✗ ${e.message}`);
  process.exitCode = 1;
});
