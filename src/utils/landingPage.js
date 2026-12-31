// Pages PUBLIQUES des liens partagés (hors /api, sans authentification) :
// contact (`/q/c/…`, `/q/u/…`), invitation de groupe (`/g/…`), pack de
// stickers (`/s/…`) et lien qui ne marche plus. Un seul échappement HTML, les
// mêmes boutons de téléchargement.
//
// Charte du site (lot 7, 31/12/2026) : ces pages sont servies sous
// alanyabox.com, par le relais nginx du site, et reprennent ses gabarits
// (maquettes-sites/production/modeles/lien-*.html, écrits par page_lien() de
// site.py) balise pour balise : mêmes classes (CLASSES, contrôlées aussi par
// production.py), même script de tête (SCRIPT_TETE, dont l'empreinte est
// autorisée par la politique de sécurité du site).
//
// Noms de fichiers : sur le site, la feuille et le script portent l'empreinte
// de leur contenu (style.<empreinte>.css), qui change à chaque version. Ces
// pages appellent les noms STABLES que le site publie aussi, /style.css et
// /site.js : des copies exactes, dans chaque version du site, revalidées à
// chaque visite. Une nouvelle version du site ne casse donc jamais ces pages,
// et le backend n'a rien à savoir des empreintes.
//
// Adresses absolues, sur le site (SITE_PUBLIC_URL) : la page reste habillée
// même lue ailleurs que par le relais.

const { SITE_URL } = require('./adressesPubliques');

const APP_SCHEME = process.env.QR_APP_SCHEME || 'alanya';
const PLAY_URL = process.env.QR_PLAY_STORE_URL || '';
const APPSTORE_URL = process.env.QR_APP_STORE_URL || '';

const INSEC = '\u00a0';

/** Échappement HTML — ces valeurs viennent de la base et finissent dans le DOM. */
const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * Script de tête des pages du site, au caractère près : la politique de
 * sécurité du site (en-tête posé par nginx) n'autorise que son empreinte
 * (maquettes-sites/production/empreinte-script-tete.txt). Il applique le
 * réglage « Animations » choisi sur le site avant l'affichage.
 */
const SCRIPT_TETE = "try{if(localStorage.getItem('alanyabox-animations')==='reduites'||matchMedia('(prefers-reduced-motion: reduce)').matches)document.documentElement.classList.add('calme')}catch(e){}";

/**
 * Classes des gabarits du site, toutes pages de lien confondues. Si les
 * gabarits changent de balisage, production.py s'arrête (CLASSES_PAGES_LIEN) :
 * reporter alors le changement ici et dans les pages ci-dessous.
 */
const CLASSES = Object.freeze([
  'lien-corps', 'atterrissage', 'motif', 'logo', 'grand', 'picto', 'mot',
  'carte-lien', 'initiale', 'groupe', 'sticker', 'vide', 'avant', 'pseudo', 'ident',
  'boutons', 'btn', 'btn-rouge', 'btn-contour', 'note', 'lien', 'fleche', 'sous-lien',
]);

// Les deux icônes des pages de lien, reprises du jeu d'icônes du site.
const ICONES = `<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">
  <defs>
    <symbol id="i-download" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5v11.5M7 10.5l5 5 5-5M4.5 20h15"/></symbol>
    <symbol id="i-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12h15M13.5 6l6 6-6 6"/></symbol>
  </defs>
</svg>`;

const icone = (nom, classe = '') =>
  `<svg${classe ? ` class="${classe}"` : ''} aria-hidden="true"><use href="#i-${nom}"/></svg>`;

/** Première lettre affichée dans le losange (un emoji compte pour une lettre). */
const initiale = (nom) => (Array.from(String(nom || '').trim())[0] || '?').toUpperCase();

/** Page complète : `carte` est le contenu, déjà échappé, de la carte blanche. */
const page = ({ titre, carte }) => {
  const site = esc(SITE_URL);
  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(titre)}</title>
<link rel="icon" href="${site}/assets/alanyabox-picto.png">
<script>${SCRIPT_TETE}</script>
<link rel="stylesheet" href="${site}/style.css">
<script src="${site}/site.js" defer></script>
</head>
<body class="lien-corps">
${ICONES}
<main class="atterrissage motif">
  <a class="logo grand" href="${site}/" aria-label="AlanyaBox, accueil"><img class="picto" src="${site}/assets/alanyabox-picto-inverse.png" alt=""><img class="mot" src="${site}/assets/alanyabox-mot-blanc.png" alt="AlanyaBox"></a>
  <div class="carte-lien">${carte}
  </div>
  <p class="sous-lien"><a href="${site}/">${esc(new URL(SITE_URL).host)}</a><a href="${site}/confidentialite">Confidentialité</a><a href="${site}/conditions">Conditions</a></p>
</main>
</body>
</html>
`;
};

/**
 * Boutons de téléchargement. Android : le Play Store s'il est réglé, sinon la
 * page /android du site (l'APK). iPhone : seulement si l'App Store est réglé.
 */
const boutonsStore = () => [
  `<a class="btn btn-contour" href="${esc(PLAY_URL || `${SITE_URL}/android`)}">${icone('download')}Télécharger sur Android</a>`,
  APPSTORE_URL && `<a class="btn btn-contour" href="${esc(APPSTORE_URL)}">${icone('download')}Télécharger sur iPhone</a>`,
].filter(Boolean).join('\n      ');

/**
 * Page d'un lien valide. `nom` et `avant` sont du texte ; `details` et `note`
 * du HTML déjà échappé par l'appelant. `lienApp` ouvre l'application par son
 * schéma (alanya://…), qui marche sans aucune vérification de domaine.
 */
const pageLien = ({ titre, classe = '', avant = '', nom, details = '', lienApp, note }) => page({
  titre,
  carte: `
    <span class="initiale${classe ? ` ${classe}` : ''}">${esc(initiale(nom))}</span>${avant ? `
    <p class="avant">${esc(avant)}</p>` : ''}
    <h1>${esc(nom)}</h1>${details}
    <div class="boutons">
      <a class="btn btn-rouge" href="${esc(lienApp)}">Ouvrir dans AlanyaBox</a>
      ${boutonsStore()}
    </div>
    <p class="note">${note}</p>`,
});

/** Page d'un lien qui ne marche plus : neutre, rien sur ce qu'il désignait. */
const pageExpiree = ({ titre, h1, note }) => page({
  titre,
  carte: `
    <span class="initiale vide">?</span>
    <h1>${esc(h1)}</h1>
    <p class="note">${esc(note)}</p>
    <a class="lien" href="${esc(SITE_URL)}/">Découvrir AlanyaBox ${icone('arrow', 'fleche')}</a>`,
});

/**
 * Envoi commun : jamais de cache (une réinitialisation ou une révocation doit
 * se voir tout de suite) ; jamais de référent (l'adresse porte le jeton).
 */
const envoyerPage = (res, statut, html) => res
  .status(statut)
  .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
  .type('html')
  .send(html);

module.exports = {
  APP_SCHEME, PLAY_URL, APPSTORE_URL, INSEC, SCRIPT_TETE, CLASSES,
  esc, initiale, page, pageLien, pageExpiree, boutonsStore, envoyerPage,
};
