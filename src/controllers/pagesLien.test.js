/**
 * Pages des liens partagés sur la charte d'alanyabox.com (lot 7) —
 * `node src/controllers/pagesLien.test.js`.
 *
 * Vrai Express, vrai routeur `qrLanding` ; seuls la base, le magasin des
 * jetons de contact et le stockage sont doublés. Éprouve, pour les quatre
 * pages (contact, groupe, pack, lien expiré) :
 *   - le balisage des gabarits du site (classes de CLASSES, rien d'autre) ;
 *   - la feuille et le script appelés par leurs noms STABLES (/style.css,
 *     /site.js) sur le site, jamais par un nom à empreinte ;
 *   - le script de tête identique à celui du site (empreinte de la CSP) ;
 *   - ni cache, ni référent, ni indexation ; pas de photo du contact ;
 *   - la redirection des anciens liens www.alanya237.com (301), sauf pour les
 *     fichiers d'association, servis sur place.
 */
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const http = require('http');
const express = require('express');

delete process.env.SITE_PUBLIC_URL;
delete process.env.QR_BASE_URL;
delete process.env.QR_PLAY_STORE_URL;
delete process.env.QR_APP_STORE_URL;
process.env.QR_ANDROID_SHA256 = 'AA:BB';

const resolu = (rel) => require.resolve(path.join(__dirname, rel));
const remplace = (rel, exports) => {
  require.cache[resolu(rel)] = { id: resolu(rel), filename: resolu(rel), loaded: true, exports };
};

const JETON_GROUPE = 'K7mQ2pVt9LwR4hZc';
const JETON_PACK = 'Zz09_-Zz09_-Zz09_-Zz09_-';
const JETON_CONTACT = 'c0nTacT-t0k3n_ab12';
const PHOTO = 'https://f000.backblazeb2.com/file/photos/avatar-9.jpg';

const etat = { panneBase: false };

remplace('../config/db', {
  execute: async (sql, params) => {
    if (etat.panneBase) throw new Error('ER_ACCESS_DENIED_ERROR: talky');
    if (/FROM conv_invite_link/.test(sql)) {
      return [params[0] === JETON_GROUPE
        ? [{ conversID: 10, GroupName: 'Famille Mbarga', memberCount: 12 }]
        : []];
    }
    if (/sticker_settings/.test(sql)) return [[{ enabled: 1, creation_enabled: 1 }]];
    if (/FROM sticker_pack p/.test(sql)) {
      return [params[0] === JETON_PACK
        ? [{ name_i18n: { fr: 'Expressions' }, count: 24, owner_id: 9, code: 'u_9_ab', share_token: JETON_PACK }]
        : []];
    }
    if (/FROM users/.test(sql)) {
      // La page ne doit plus lire la photo : si la requête la demandait, la
      // ligne la porterait et le test le verrait.
      return [[{ nom: 'Chris Manuel', pseudo: 'chris.manuel', alanyaPhone: '12345678', avatar_url: /avatar_url/.test(sql) ? PHOTO : undefined }]];
    }
    return [[]];
  },
});
remplace('../services/mediaStorage', {});
remplace('../utils/stickerAsset', { LIMITES: {} });
remplace('../services/stickerAssetService', { depsSql: () => ({}) });
remplace('../socket/state/qrContactTokens', {
  get: async (t) => (t === JETON_CONTACT ? { alanyaID: 9 } : null),
});
remplace('./qrController', { qrPermanentAutorise: () => false });

const { CLASSES, SCRIPT_TETE } = require('../utils/landingPage');
const router = require('../routes/qrLanding');

// Empreinte du script de tête autorisée par la CSP du site
// (maquettes-sites/production/empreinte-script-tete.txt, 31/12/2026).
const EMPREINTE_SITE = 'sha256-avQkvuPJ9JQZU1nVhoA7C2Z/8E7/SmyLXSPW8LyouaA=';

const app = express();
app.use('/', router);

const classesDe = (html) => new Set(
  [...html.matchAll(/\bclass="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/).filter(Boolean)),
);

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
  const serveur = http.createServer(app);
  await new Promise((r) => serveur.listen(0, '127.0.0.1', r));
  const port = serveur.address().port;
  const get = (chemin, host = 'private.alanya.cloud') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: chemin, headers: { host } }, (res) => {
      let corps = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { corps += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, texte: corps }));
    }).on('error', reject);
  });
  const sansBruit = async (fn) => {
    const e = console.error; console.error = () => {};
    try { return await fn(); } finally { console.error = e; }
  };

  const pages = {};
  try {
    pages.groupe = await get(`/g/${JETON_GROUPE}`);
    pages.pack = await get(`/s/${JETON_PACK}`);
    pages.contact = await get(`/q/c/${JETON_CONTACT}`);
    pages.expiree = await get('/g/inconnuInconnu01');

    await test('statuts, type, ni cache ni référent ni indexation', () => {
      for (const [nom, p] of Object.entries(pages)) {
        assert.strictEqual(p.status, nom === 'expiree' ? 404 : 200, nom);
        assert.match(p.headers['content-type'], /text\/html/, nom);
        assert.strictEqual(p.headers['cache-control'], 'no-store', nom);
        assert.strictEqual(p.headers['referrer-policy'], 'no-referrer', nom);
        assert.ok(p.texte.includes('<meta name="referrer" content="no-referrer">'), `${nom} : référent coupé dans la page`);
        assert.match(p.texte, /<meta name="robots" content="noindex/, nom);
      }
    });

    await test('feuille et script du site par leurs noms stables, jamais à empreinte', () => {
      for (const [nom, p] of Object.entries(pages)) {
        assert.ok(p.texte.includes('<link rel="stylesheet" href="https://alanyabox.com/style.css">'), nom);
        assert.ok(p.texte.includes('<script src="https://alanyabox.com/site.js" defer></script>'), nom);
        assert.ok(!/(style|site)\.[0-9a-f]{6,}\.(css|js)/.test(p.texte), `${nom} : aucun nom à empreinte`);
        assert.ok(!/<style>/.test(p.texte), `${nom} : plus de feuille embarquée`);
      }
    });

    await test('script de tête : celui du site, au caractère près (CSP)', () => {
      const empreinte = `sha256-${crypto.createHash('sha256').update(SCRIPT_TETE).digest('base64')}`;
      assert.strictEqual(empreinte, EMPREINTE_SITE);
      for (const [nom, p] of Object.entries(pages)) {
        const scripts = [...p.texte.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
        assert.deepStrictEqual(scripts, [SCRIPT_TETE], `${nom} : un seul script en ligne, celui du site`);
      }
    });

    await test('balisage des gabarits : les classes du site, toutes et rien d\'autre', () => {
      const toutes = new Set();
      for (const [nom, p] of Object.entries(pages)) {
        for (const c of classesDe(p.texte)) {
          assert.ok(CLASSES.includes(c), `${nom} : classe hors des gabarits « ${c} »`);
          toutes.add(c);
        }
        assert.match(p.texte, /<body class="lien-corps">\s*<svg[^>]*display:none[\s\S]*?<\/svg>\s*<main class="atterrissage motif">/, nom);
        assert.match(p.texte, /<a class="logo grand" href="https:\/\/alanyabox\.com\/"/, nom);
        assert.match(p.texte, /<p class="sous-lien"><a href="https:\/\/alanyabox\.com\/">alanyabox\.com<\/a><a href="https:\/\/alanyabox\.com\/confidentialite">Confidentialité<\/a><a href="https:\/\/alanyabox\.com\/conditions">Conditions<\/a><\/p>/, nom);
      }
      assert.deepStrictEqual([...toutes].sort(), [...CLASSES].sort(), 'chaque classe des gabarits sert');
    });

    await test('groupe : losange, nom, membres, bouton au schéma applicatif', () => {
      const t = pages.groupe.texte;
      assert.ok(t.includes('<span class="initiale groupe">F</span>'));
      assert.ok(t.includes('<p class="avant">Vous êtes invité à rejoindre</p>'));
      assert.ok(t.includes('<h1>Famille Mbarga</h1>'));
      assert.ok(t.includes('<p class="ident">Groupe · 12\u00a0membres</p>'));
      assert.ok(t.includes(`<a class="btn btn-rouge" href="alanya://group/${JETON_GROUPE}">Ouvrir dans AlanyaBox</a>`));
      assert.ok(t.includes('<a class="btn btn-contour" href="https://alanyabox.com/android"><svg aria-hidden="true"><use href="#i-download"/></svg>Télécharger sur Android</a>'));
      assert.ok(!t.includes('Télécharger sur iPhone'), 'sans App Store réglé, pas de bouton iPhone');
      assert.strictEqual(t.split(JETON_GROUPE).length - 1, 1, 'le jeton n\'est que dans le bouton');
    });

    await test('pack : losange rouge, nombre de stickers', () => {
      const t = pages.pack.texte;
      assert.ok(t.includes('<span class="initiale sticker">E</span>'));
      assert.ok(t.includes('<h1>Expressions</h1>'));
      assert.ok(t.includes('<p class="ident">24\u00a0stickers</p>'));
      assert.ok(t.includes(`href="alanya://sticker/${JETON_PACK}"`));
      assert.ok(!t.includes('u_9_ab'), 'pas le code du pack');
    });

    await test('contact : initiale, pseudo, ID, pas de photo', () => {
      const t = pages.contact.texte;
      assert.ok(t.includes('<span class="initiale">C</span>'));
      assert.ok(t.includes('<h1>Chris Manuel</h1>'));
      assert.ok(t.includes('<p class="pseudo">@chris.manuel</p>'));
      assert.ok(t.includes('<p class="ident">ID AlanyaBox 12 34 56 78</p>'));
      assert.ok(t.includes(`href="alanya://q/c/${JETON_CONTACT}"`));
      assert.ok(t.includes('valable une dizaine de minutes'));
      assert.ok(!t.includes(PHOTO) && !t.includes('backblaze'), 'la photo ne quitte pas l\'app');
      const images = [...t.matchAll(/<img [^>]*src="([^"]+)"/g)].map((m) => m[1]);
      assert.deepStrictEqual(images, [
        'https://alanyabox.com/assets/alanyabox-picto-inverse.png',
        'https://alanyabox.com/assets/alanyabox-mot-blanc.png',
      ], 'seulement le logo du site');
    });

    await test('lien expiré : page neutre du gabarit, retour au site', async () => {
      const t = pages.expiree.texte;
      assert.ok(t.includes('<span class="initiale vide">?</span>'));
      assert.ok(t.includes('<h1>Ce lien ne fonctionne plus</h1>'));
      assert.ok(t.includes('<a class="lien" href="https://alanyabox.com/">Découvrir AlanyaBox <svg class="fleche" aria-hidden="true"><use href="#i-arrow"/></svg></a>'));
      assert.ok(!/alanya:\/\/|Famille|btn-rouge/.test(t), 'rien du groupe, aucun bouton d\'ouverture');
      const permanent = await get('/q/u/nimporteQuelJeton');
      assert.strictEqual(permanent.status, 404, 'code permanent fermé');
      assert.ok(permanent.texte.includes('<h1>Ce code n&#39;est plus valide</h1>'), 'texte constant, échappé comme le reste');
      assert.strictEqual(permanent.headers['cache-control'], 'no-store');
    });

    await test('échappement strict du nom', async () => {
      const { pageGroupe } = require('./groupInviteLandingController');
      const html = pageGroupe({ nom: '<script>alert("x")</script> & \'q\'', memberCount: 1, token: JETON_GROUPE });
      assert.ok(!html.includes('<script>alert'), 'aucune balise injectée');
      assert.ok(html.includes('<h1>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;</h1>'));
      assert.ok(html.includes('<span class="initiale groupe">&lt;</span>'));
      assert.ok(html.includes('1\u00a0membre<'), 'singulier');
    });

    await test('ancien nom www.alanya237.com : 301 vers alanyabox.com, sans cache', async () => {
      for (const chemin of [`/g/${JETON_GROUPE}`, `/s/${JETON_PACK}`, `/q/c/${JETON_CONTACT}`, '/q/u/abc', `/g/${JETON_GROUPE}?source=qr`]) {
        for (const hote of ['www.alanya237.com', 'alanya237.com']) {
          const r = await get(chemin, hote);
          assert.strictEqual(r.status, 301, `${hote}${chemin}`);
          assert.strictEqual(r.headers.location, `https://alanyabox.com${chemin}`);
          assert.strictEqual(r.headers['cache-control'], 'no-store');
        }
      }
    });

    await test('fichiers d\'association : servis sur l\'ancien nom comme sur le relais', async () => {
      for (const hote of ['www.alanya237.com', 'private.alanya.cloud']) {
        const r = await get('/.well-known/assetlinks.json', hote);
        assert.strictEqual(r.status, 200, hote);
        const paquets = JSON.parse(r.texte).map((x) => x.target.package_name);
        assert.deepStrictEqual(paquets, ['com.alanyabox.com', 'com.alanya237.alanya'], hote);
      }
    });

    await test('panne de base : page neutre en 500, sans fuite', async () => {
      etat.panneBase = true;
      try {
        for (const chemin of [`/q/c/${JETON_CONTACT}`, `/g/${JETON_GROUPE}`]) {
          const r = await sansBruit(() => get(chemin));
          assert.strictEqual(r.status, 500, chemin);
          assert.strictEqual(r.headers['cache-control'], 'no-store', chemin);
          assert.ok(r.texte.includes('<span class="initiale vide">?</span>'), chemin);
          assert.ok(!/ER_|talky/.test(r.texte), chemin);
        }
      } finally {
        etat.panneBase = false;
      }
    });
  } finally {
    serveur.close();
  }
  if (!process.exitCode) console.log(`✓ pages des liens : ${ok} tests`);
})().catch((e) => { console.error(e); process.exit(1); });
