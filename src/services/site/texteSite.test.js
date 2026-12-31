/**
 * Texte du site — `node src/services/site/texteSite.test.js`.
 *
 * Le rendu est la seule barrière entre ce qu'on tape dans le back-office et
 * le HTML du site : ces essais couvrent d'abord l'échappement et les liens.
 */
const assert = require('assert');
const { rendre, cible, ancreDe, typo } = require('./texteSite');

let ok = 0;
const test = (nom, fn) => {
  try {
    fn();
    ok += 1;
  } catch (e) {
    console.error(`✗ ${nom}\n  ${e.message}`);
    process.exitCode = 1;
  }
};

const NBSP = '\u00a0';
const FINE = '\u202f';
const html = (t, o) => rendre(t, o).html;

test('le HTML saisi reste du texte', () => {
  const r = rendre('<script>alert(1)</script> <img src=x onerror=alert(1)> & <b>gras</b>');
  assert.ok(!/<script|<img|<b>/.test(r.html), r.html);
  assert.ok(r.html.includes('&lt;script&gt;'));
  assert.ok(r.html.includes('&amp;'));
});

test('liens permis : https, mailto, pages du site, ancres', () => {
  assert.strictEqual(cible('https://myaccount.google.com/permissions'), 'https://myaccount.google.com/permissions');
  assert.strictEqual(cible('mailto:aide@exemple.com'), 'mailto:aide@exemple.com');
  assert.strictEqual(cible('offres'), '/offres');
  assert.strictEqual(cible('offres.html'), '/offres');
  assert.strictEqual(cible('/aide'), '/aide');
  assert.strictEqual(cible('conditions.html#fin'), '/conditions#fin');
  assert.strictEqual(cible('index.html'), '/');
  assert.strictEqual(cible('#drive'), '#drive');
});

test('liens refusés : javascript, data, http, pages inconnues, adresses douteuses', () => {
  for (const u of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', 'http://exemple.com',
    '//exemple.com', 'admin', '../etc', 'mailto:pas-une-adresse', 'mailto:a@b.c?cc=x@y.fr',
    'https://exemple.com/"onmouseover="x']) {
    assert.strictEqual(cible(u), null, u);
  }
  const r = rendre('Voir [ici](javascript:alert(1)).');
  assert.ok(!r.html.includes('href'), r.html);
  assert.strictEqual(r.erreurs.length, 1);
});

test('gras, italique, code et liens en ligne', () => {
  const h = html('Ouvrez *Profil › Mon compte*, puis **Supprimer** : `drive.file`, [offres](offres).');
  assert.ok(h.includes('<em>Profil › Mon compte</em>'), h);
  assert.ok(h.includes('<strong>Supprimer</strong>'), h);
  assert.ok(h.includes('<code>drive.file</code>'), h);
  assert.ok(h.includes('<a href="/offres">offres</a>'), h);
});

test('un astérisque isolé reste un astérisque', () => {
  assert.ok(html('5 * 3 = 15').includes('5 * 3'));
});

test('listes, numéros et continuation', () => {
  const h = html('- un\n- deux\n  suite\n\n1. a\n2. b');
  assert.strictEqual(h, '<ul><li>un</li><li>deux suite</li></ul><ol><li>a</li><li>b</li></ol>');
});

test('paragraphes : lignes jointes, blocs séparés', () => {
  assert.strictEqual(html('une\nphrase\n\nautre'), '<p>une phrase</p><p>autre</p>');
});

test('document : intertitres, ancres, chapeau et sommaire', () => {
  const r = rendre('Le chapeau.\n\nSuite.\n\n## 1. Votre compte {#compte}\n\nTexte.\n\n## 2. Coffre-fort\n\nTexte.', { document: true });
  assert.ok(r.html.startsWith('<p class="intro">Le chapeau.</p><p>Suite.</p>'), r.html);
  assert.ok(r.html.includes('<h2 id="compte">1. Votre compte</h2>'));
  assert.ok(r.html.includes('<h2 id="2-coffre-fort">2. Coffre-fort</h2>'));
  assert.deepStrictEqual(r.sections, [
    { ancre: 'compte', titre: '1. Votre compte' },
    { ancre: '2-coffre-fort', titre: '2. Coffre-fort' },
  ]);
  assert.deepStrictEqual(r.erreurs, []);
});

test('intertitre hors document, ancre en double ou invalide : erreurs', () => {
  assert.strictEqual(rendre('## Titre').erreurs.length, 1);
  assert.strictEqual(rendre('## A {#x}\n\n## B {#x}', { document: true }).erreurs.length, 1);
  const r = rendre('## A {#"><script>}', { document: true });
  assert.ok(!r.html.includes('<script>'), r.html);
  assert.ok(r.erreurs.some((e) => /Ancre refusée/.test(e)));
});

test('encadrés : alerte, info avec icône, contenu rendu', () => {
  const r = rendre('> [!alerte] Supprimer votre compte\n> Vous pouvez :\n> - dans l\'application ;\n> - par e-mail.', { document: true });
  assert.ok(r.html.startsWith('<div class="encadre alerte"><span class="losange petit"><svg aria-hidden="true"><use href="#i-sos"/></svg></span><div><b class="titre-encadre">Supprimer votre compte</b><p>Vous pouvez'), r.html);
  assert.ok(r.html.includes('<ul><li>dans l\'application'), r.html);
  const info = rendre('> [!info compress] Transparence technique\n> Texte.', { document: true });
  assert.ok(info.html.includes('#i-compress'));
  assert.ok(info.html.startsWith('<div class="encadre">'));
  assert.strictEqual(rendre('> [!info licorne] X\n> y', { document: true }).erreurs.length, 1);
  assert.strictEqual(rendre('> [!autre] X\n> y', { document: true }).erreurs.length, 1);
});

test('jetons : en ligne, en bloc, dans un lien, inconnus', () => {
  const jetons = {
    support: { html: '<a href="mailto:aide@exemple.com">aide@exemple.com</a>', texte: 'aide@exemple.com' },
    grille: { bloc: '<ul><li>Impulsion</li></ul>' },
  };
  assert.strictEqual(html('Écrivez à {support}.', { jetons }), '<p>Écrivez à <a href="mailto:aide@exemple.com">aide@exemple.com</a>.</p>');
  assert.strictEqual(html('Offres :\n\n{grille}', { jetons }), `<p>Offres${NBSP}:</p><ul><li>Impulsion</li></ul>`);
  assert.strictEqual(html('[{support}](aide)', { jetons }), '<p><a href="/aide">aide@exemple.com</a></p>');
  assert.strictEqual(rendre('{inconnu}', { jetons }).erreurs[0], 'Jeton inconnu : {inconnu}');
  assert.ok(/seul dans son paragraphe/.test(rendre('Voir {grille} ici', { jetons }).erreurs[0]));
});

test('typographie française dans le texte, pas dans les balises', () => {
  assert.strictEqual(typo('Prix : 12 000 FCFA ? « oui »'), `Prix${NBSP}: 12${FINE}000${NBSP}FCFA${NBSP}? «${NBSP}oui${NBSP}»`);
  assert.strictEqual(typo('<a title="a : b">x : y</a>'), `<a title="a : b">x${NBSP}: y</a>`);
  assert.strictEqual(typo(typo('a : 3 800 Go')), typo('a : 3 800 Go'), 'appliquée deux fois, rien ne change');
});

test('ancre tirée d\'un titre accentué', () => {
  assert.strictEqual(ancreDe('5. Vérification d\'identité'), '5-verification-d-identite');
  assert.strictEqual(ancreDe('???'), 'section');
});

test('texte vide ou absent', () => {
  assert.deepStrictEqual(rendre(''), { html: '', sections: [], erreurs: [] });
  assert.deepStrictEqual(rendre(null), { html: '', sections: [], erreurs: [] });
});

if (!process.exitCode) console.log(`✓ texte du site : ${ok} tests`);
