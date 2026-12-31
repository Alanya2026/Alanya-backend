/**
 * Page de téléchargement de l'application pour Android : alanya237.com/android.
 *
 * Le lien mène à une PAGE, jamais directement à un téléchargement : c'est la
 * personne qui appuie sur le bouton (décision du 23/12/2026). Bouton principal :
 * l'APK arm64 (presque tous les téléphones, bien plus léger) ; en dessous, sans
 * jargon, l'APK universel pour un téléphone qui refuse le premier.
 *
 * Fichiers : GET /android/fichiers/:nom, seulement ceux qu'annonce android.json
 * (déposé par le workflow « APK Android » de l'application, voir
 * utils/androidApk.js). Icône : GET /android/icone.png.
 */

const path = require('path');
const {
  renderPage, escapeHtml: esc, langueDe, adresseSupport,
} = require('./legalController');
const { lireApk, fichiersApk, dossierApk } = require('../utils/androidApk');
const { taille } = require('./desktopDownloadController');

const ICONE = path.join(__dirname, '..', '..', 'assets', 'brand', 'alanyabox-icone-192.png');
const NOM_SUR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.apk$/;

const dateLisible = (iso, langue) => {
  if (!iso) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(langue === 'fr' ? 'fr-FR' : 'en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
};

const TEXTES = {
  fr: {
    titre: 'AlanyaBox pour Android',
    description: "Télécharger l'application AlanyaBox pour les téléphones Android : messagerie, appels et coffre-fort.",
    h1: 'AlanyaBox pour Android',
    chapo: 'Messagerie, appels et coffre-fort, sur votre téléphone.',
    maj: (d) => `Mise à jour du ${d}`,
    bientot: 'Bientôt disponible. Revenez dans quelques jours.',
    bouton: 'Télécharger pour Android',
    secours: "Si l'installation ne marche pas, téléchargez cette version :",
    boutonSecours: 'Télécharger',
    installer: 'Installer',
    etapes: [
      'Appuyez sur « Télécharger pour Android » et attendez la fin du téléchargement.',
      "Ouvrez le fichier. Si le téléphone demande d'autoriser l'installation depuis le navigateur, appuyez sur « Paramètres », activez l'autorisation, puis revenez.",
      'Appuyez sur « Installer ». Si Google Play Protect signale une application inconnue, appuyez sur « Plus de détails », puis « Installer quand même ».',
      "Si l'application est déjà sur le téléphone, elle est mise à jour : vos discussions et votre coffre restent en place.",
    ],
    pc: 'Sur ordinateur ? AlanyaBox existe aussi pour Windows et Linux.',
    empreintes: 'Empreintes SHA-256',
  },
  en: {
    titre: 'AlanyaBox for Android',
    description: 'Download the AlanyaBox app for Android phones: messaging, calls and SafeBox.',
    h1: 'AlanyaBox for Android',
    chapo: 'Messaging, calls and SafeBox, on your phone.',
    maj: (d) => `Updated ${d}`,
    bientot: 'Coming soon. Check back in a few days.',
    bouton: 'Download for Android',
    secours: "If it doesn't install, download this version:",
    boutonSecours: 'Download',
    installer: 'Install',
    etapes: [
      'Tap “Download for Android” and wait for the download to finish.',
      'Open the file. If the phone asks you to allow installs from the browser, tap “Settings”, turn it on, then go back.',
      'Tap “Install”. If Google Play Protect warns about an unknown app, tap “More details”, then “Install anyway”.',
      'If the app is already on the phone, it is updated: your chats and your SafeBox stay in place.',
    ],
    pc: 'On a computer? AlanyaBox is also available for Windows and Linux.',
    empreintes: 'SHA-256 checksums',
  },
};

// Flèche de téléchargement, dessinée en ligne (pas de fichier en plus).
const FLECHE = '<svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';

const STYLE = `<style>
  .apk-tete { display:flex; align-items:center; gap:18px; margin:0 0 24px; }
  .apk-tete img { width:80px; height:80px; flex:none; border-radius:22px; background:#fff; padding:6px;
    box-shadow:0 1px 2px rgba(26,28,34,.08), 0 6px 18px rgba(26,28,34,.10); }
  .apk-tete h1 { margin:0 0 2px; }
  .apk-tete p { margin:0; color:var(--muted); font-size:15px; }
  .apk-carte { background:var(--card); border:1px solid var(--line); border-radius:20px; padding:22px;
    margin:0 0 32px; box-shadow:0 1px 2px rgba(26,28,34,.04); }
  .apk-carte .maj { margin:0 0 14px; text-align:center; }
  .apk-btn { display:flex; align-items:center; justify-content:center; gap:10px; width:100%;
    padding:16px 20px; border-radius:14px; background:var(--brand); color:#fff; font-size:17px;
    font-weight:650; text-decoration:none; transition:filter .15s; }
  .apk-btn:hover, .apk-btn:focus-visible { filter:brightness(1.08); }
  .apk-btn:focus-visible { outline:3px solid color-mix(in srgb, var(--brand) 40%, transparent); outline-offset:2px; }
  .apk-libelle { display:flex; flex-direction:column; align-items:center; line-height:1.3; }
  .apk-libelle small { font-size:14px; font-weight:500; opacity:.85; }
  .apk-taille { font-weight:500; opacity:.85; white-space:nowrap; }
  .apk-secours { margin:20px 0 0; padding:18px 0 0; border-top:1px solid var(--line); text-align:center; }
  .apk-secours p { margin:0 0 12px; color:var(--muted); font-size:15px; }
  .apk-btn.sec { background:transparent; color:var(--brand); border:1.5px solid var(--line);
    font-size:15px; padding:12px 18px; width:auto; display:inline-flex; }
  .apk-btn.sec svg { width:18px; height:18px; }
  .apk-etapes { list-style:none; padding:0; margin:12px 0 0; counter-reset:etape; }
  .apk-etapes li { counter-increment:etape; position:relative; padding:4px 0 18px 46px; }
  .apk-etapes li::before { content:counter(etape); position:absolute; left:0; top:2px; width:30px; height:30px;
    border-radius:50%; background:color-mix(in srgb, var(--brand) 14%, var(--card)); color:var(--brand);
    font-weight:700; font-size:15px; display:grid; place-items:center; }
  .apk-pc { margin:8px 0 0; font-size:15px; }
  .apk-empreintes { margin:32px 0 0; font-size:12px; color:var(--muted); word-break:break-all; }
  .apk-empreintes code { font-size:11px; }
  @media (prefers-color-scheme: dark) {
    /* Le bleu de la marque est trop sombre pour du texte sur fond sombre. */
    .apk-btn.sec, .apk-pc a { color:#A5B1FF; border-color:#3A3F55; }
    .apk-etapes li::before { color:#C5CCFF; background:#2A3050; }
  }
</style>`;

function corps(langue, apk) {
  const t = TEXTES[langue];
  const tete = `<div class="apk-tete"><img src="/android/icone.png" alt="" width="80" height="80">
<div><h1>${esc(t.h1)}</h1><p>${esc(t.chapo)}</p></div></div>`;
  if (!apk) return `${STYLE}${tete}<div class="apk-carte"><p style="margin:0;text-align:center">${esc(t.bientot)}</p></div>`;
  const lien = (f) => `/android/fichiers/${encodeURIComponent(f.file)}`;
  const poids = (f) => (f.bytes ? ` <span class="apk-taille">·\u00a0${esc(taille(f.bytes, langue)).replace(' ', '\u00a0')}</span>` : '');
  // « Installer quand même » ne se coupe pas après le guillemet.
  const insecable = (x) => x.replace(/« /g, '«\u00a0').replace(/ »/g, '\u00a0»');
  const date = dateLisible(apk.date, langue);
  const fichiers = fichiersApk(apk).filter((f) => f.sha256);
  return `${STYLE}${tete}
<div class="apk-carte">
${date ? `<p class="maj">${esc(t.maj(date))}</p>` : ''}
<a class="apk-btn" href="${lien(apk.principal)}" download>${FLECHE}<span class="apk-libelle">${esc(t.bouton)}${apk.principal.bytes ? `<small>${esc(taille(apk.principal.bytes, langue))}</small>` : ''}</span></a>
${apk.secours ? `<div class="apk-secours"><p>${esc(t.secours)}</p>
<a class="apk-btn sec" href="${lien(apk.secours)}" download>${FLECHE}<span>${esc(t.boutonSecours)}${poids(apk.secours)}</span></a></div>` : ''}
</div>
<h2>${esc(t.installer)}</h2>
<ol class="apk-etapes">${t.etapes.map((e) => `<li>${esc(insecable(e))}</li>`).join('')}</ol>
<p class="apk-pc"><a href="/coffre?lang=${langue}">${esc(t.pc)}</a></p>
${fichiers.length ? `<p class="apk-empreintes">${esc(t.empreintes)}<br>${fichiers
    .map((f) => `${esc(f.file)}<br><code>${esc(f.sha256)}</code>`)
    .join('<br>')}</p>` : ''}`;
}

/** GET /android : la page, jamais un téléchargement direct. */
async function showAndroidPage(req, res, next) {
  try {
    const langue = langueDe(req);
    const t = TEXTES[langue];
    const support = esc(await adresseSupport());
    // Courte : une nouvelle version doit vite y apparaître.
    res.set('Cache-Control', 'public, max-age=60');
    res.type('html').send(renderPage({
      titre: t.titre,
      description: t.description,
      chemin: '/android',
      langue,
      corps: corps(langue, lireApk()),
      support,
    }));
  } catch (error) {
    next(error);
  }
}

/** GET /android/fichiers/:nom : seulement un APK annoncé par android.json. */
function sendApkFile(req, res) {
  const nom = String(req.params.nom || '');
  const annonces = fichiersApk(lireApk()).map((f) => f.file);
  if (!NOM_SUR.test(nom) || !annonces.includes(nom)) {
    return res.status(404).type('text').send('Introuvable');
  }
  // Nom propre à chaque version : le fichier ne change jamais.
  res.set('Cache-Control', 'public, max-age=86400');
  return res.download(path.join(dossierApk(), nom), nom, (err) => {
    if (err && !res.headersSent) res.status(404).type('text').send('Introuvable');
  });
}

/** GET /android/icone.png */
function sendIcon(req, res) {
  res.set('Cache-Control', 'public, max-age=604800');
  return res.sendFile(ICONE, (err) => {
    if (err && !res.headersSent) res.status(404).type('text').send('Introuvable');
  });
}

module.exports = { showAndroidPage, sendApkFile, sendIcon };
