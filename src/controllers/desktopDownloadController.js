/**
 * Page de téléchargement de l'application de bureau du coffre-fort
 * (« Alanya Coffre-fort », Windows et Linux) : alanya237.com/coffre.
 *
 * Conception : docs/conception/coffre-bureau.html, section 09. Le dépôt de
 * l'application est privé : ses fichiers sont servis ici, depuis un dossier
 * du VPS hors de git (DESKTOP_DOWNLOADS_DIR, par défaut downloads/coffre) :
 *
 *   version.json                       produit par GitHub Actions
 *   AlanyaCoffre-Setup-<v>.exe         installateur Windows
 *   alanya-coffre_<v>_amd64.deb        Ubuntu, Debian, Mint
 *   AlanyaCoffre-<v>.AppImage          autres distributions
 *
 * Routes : GET /coffre (la page), GET /coffre/version.json (lu par
 * l'application pour annoncer une nouvelle version), GET /coffre/files/:nom
 * (seulement les fichiers que version.json annonce), GET /android (l'APK du
 * téléphone, publié à la main : voir utils/androidApk.js).
 */

const fs = require('fs');
const path = require('path');
const { renderPage, escapeHtml: esc, langueDe } = require('./legalController');
const { lireApk, LIEN_ANDROID } = require('../utils/androidApk');

const dossier = () =>
  process.env.DESKTOP_DOWNLOADS_DIR || path.join(__dirname, '..', '..', 'downloads', 'coffre');

const NOM_SUR = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const SHA = /^[0-9a-f]{64}$/;
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** version.json relu quand il change ; null s'il manque ou ne se lit pas. */
let _cache = { mtimeMs: -1, version: null };

function lireVersion() {
  const fichier = path.join(dossier(), 'version.json');
  let st;
  try {
    st = fs.statSync(fichier);
  } catch {
    _cache = { mtimeMs: -1, version: null };
    return null;
  }
  if (st.mtimeMs === _cache.mtimeMs) return _cache.version;
  let v = null;
  try {
    v = valider(JSON.parse(fs.readFileSync(fichier, 'utf8')));
  } catch {
    v = null;
  }
  _cache = { mtimeMs: st.mtimeMs, version: v };
  return v;
}

/** Ne garde que des champs sûrs : un fichier mal formé ne casse pas la page. */
function valider(j) {
  if (!j || typeof j !== 'object' || !VERSION.test(String(j.version))) return null;
  const fiche = (x) => {
    if (!x || !NOM_SUR.test(String(x.file))) return null;
    const bytes = Number(x.bytes);
    return {
      file: String(x.file),
      bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : null,
      sha256: SHA.test(String(x.sha256)) ? String(x.sha256) : null,
    };
  };
  const texte = (x) => (typeof x === 'string' ? x.slice(0, 2000) : '');
  return {
    version: String(j.version),
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(j.date)) ? String(j.date) : null,
    notes: { fr: texte(j.notes?.fr), en: texte(j.notes?.en) },
    windows: fiche(j.windows),
    deb: fiche(j.deb),
    appimage: fiche(j.appimage),
  };
}

const taille = (octets, langue) => {
  if (!octets) return '';
  const mo = octets / (1024 * 1024);
  return `${mo.toLocaleString(langue === 'fr' ? 'fr-FR' : 'en-US', { maximumFractionDigits: 0 })} ${langue === 'fr' ? 'Mo' : 'MB'}`;
};

const TEXTES = {
  fr: {
    titre: 'AlanyaBox Coffre-fort pour Windows et Linux',
    description:
      "Le coffre-fort Alanya sur l'ordinateur : parcourir, ajouter, télécharger et ranger ses fichiers, et sauvegarder des dossiers du PC.",
    h1: 'AlanyaBox Coffre-fort sur ordinateur',
    chapo: "Votre coffre-fort Alanya sur Windows et Linux : parcourir et regarder vos fichiers, en ajouter par glisser-déposer, les télécharger, les ranger, et sauvegarder des dossiers du PC.",
    bientot: "Bientôt disponible. Revenez dans quelques jours.",
    version: (v, d) => `Version ${v}${d ? ` · ${d}` : ''}`,
    windows: 'Télécharger pour Windows',
    deb: 'Linux : Ubuntu, Debian, Mint (.deb)',
    appimage: 'Linux : autres distributions (AppImage)',
    nouveau: 'Nouveautés',
    installer: 'Installer',
    winTitre: 'Sous Windows (10 ou 11, 64 bits)',
    winEtapes: [
      'Ouvrez le fichier téléchargé.',
      "Windows affiche « Windows a protégé votre ordinateur » : l'installateur n'est pas signé (un certificat de signature est payant). Cliquez sur « Informations complémentaires », puis « Exécuter quand même ».",
      "Suivez l'installateur. « AlanyaBox Coffre-fort » apparaît dans le menu Démarrer.",
    ],
    linTitre: 'Sous Linux (64 bits)',
    linEtapes: [
      'Ubuntu, Debian, Mint : ouvrez le fichier .deb d\'un double-clic ; la logithèque l\'installe et l\'application apparaît dans le menu.',
      "Autres distributions : autorisez l'exécution de l'AppImage (clic droit › Propriétés › Autoriser l'exécution), puis ouvrez-la. Rien à installer.",
    ],
    connecter: 'Se connecter',
    connEtapes: [
      "Ouvrez l'application sur l'ordinateur : elle affiche un code QR.",
      'Sur votre téléphone, ouvrez Alanya › Compte et sécurité › Lier un nouvel appareil.',
      'Scannez le code, puis confirmez sur le téléphone.',
    ],
    mettreAJour: "Mettre à jour : quand une nouvelle version sort, l'application le signale. Téléchargez-la ici et installez-la par-dessus, sans perdre votre connexion.",
    androidTitre: 'Sur le téléphone Android',
    androidBouton: 'Télécharger pour Android',
    androidMaj: (d) => `Mise à jour du ${d}`,
    androidEtapes: [
      'Ouvrez cette page sur le téléphone et téléchargez le fichier.',
      "Ouvrez le fichier téléchargé. Si le téléphone demande d'autoriser l'installation depuis le navigateur, appuyez sur « Paramètres », activez l'autorisation, puis revenez en arrière.",
      "Appuyez sur « Installer ». Si Google Play Protect signale une application inconnue, appuyez sur « Plus de détails », puis « Installer quand même ».",
      "Si l'application est déjà sur le téléphone, elle est mise à jour : vos discussions et votre coffre restent en place.",
    ],
    empreintes: 'Empreintes SHA-256',
  },
  en: {
    titre: 'AlanyaBox SafeBox for Windows and Linux',
    description:
      'Your AlanyaBox SafeBox on the computer: browse, add, download and organise your files, and back up PC folders.',
    h1: 'AlanyaBox SafeBox on your computer',
    chapo: 'Your AlanyaBox SafeBox on Windows and Linux: browse and view your files, add them by drag and drop, download them, organise them, and back up PC folders.',
    bientot: 'Coming soon. Check back in a few days.',
    version: (v, d) => `Version ${v}${d ? ` · ${d}` : ''}`,
    windows: 'Download for Windows',
    deb: 'Linux: Ubuntu, Debian, Mint (.deb)',
    appimage: 'Linux: other distributions (AppImage)',
    nouveau: "What's new",
    installer: 'Install',
    winTitre: 'On Windows (10 or 11, 64-bit)',
    winEtapes: [
      'Open the downloaded file.',
      'Windows shows “Windows protected your PC”: the installer isn\'t signed (a signing certificate costs money). Click “More info”, then “Run anyway”.',
      'Follow the installer. “AlanyaBox Coffre-fort” appears in the Start menu.',
    ],
    linTitre: 'On Linux (64-bit)',
    linEtapes: [
      'Ubuntu, Debian, Mint: double-click the .deb file; the software centre installs it and the app appears in the menu.',
      'Other distributions: allow the AppImage to run (right-click › Properties › Allow executing), then open it. Nothing to install.',
    ],
    connecter: 'Sign in',
    connEtapes: [
      'Open the app on the computer: it shows a QR code.',
      'On your phone, open Alanya › Account and security › Link a new device.',
      'Scan the code, then confirm on the phone.',
    ],
    mettreAJour: 'Updating: when a new version comes out, the app tells you. Download it here and install it over the old one; you stay signed in.',
    androidTitre: 'On an Android phone',
    androidBouton: 'Download for Android',
    androidMaj: (d) => `Updated ${d}`,
    androidEtapes: [
      'Open this page on the phone and download the file.',
      'Open the downloaded file. If the phone asks you to allow installs from the browser, tap “Settings”, turn it on, then go back.',
      'Tap “Install”. If Google Play Protect warns about an unknown app, tap “More details”, then “Install anyway”.',
      'If the app is already on the phone, it is updated: your chats and your SafeBox stay in place.',
    ],
    empreintes: 'SHA-256 checksums',
  },
};

function corps(langue, v, apk = null) {
  const t = TEXTES[langue];
  const liste = (etapes) => `<ol>${etapes.map((e) => `<li>${esc(e)}</li>`).join('')}</ol>`;
  const bouton = (fiche, libelle, secondaire) =>
    fiche
      ? `<a class="cta${secondaire ? ' sec' : ''}" href="/coffre/files/${encodeURIComponent(fiche.file)}" download>${esc(libelle)}${fiche.bytes ? ` · ${esc(taille(fiche.bytes, langue))}` : ''}</a>`
      : '';
  const fiches = [...(v ? [v.windows, v.deb, v.appimage] : []), apk].filter(Boolean);
  const notes = v?.notes?.[langue];
  return `
<h1>${esc(t.h1)}</h1>
<p class="maj">${v ? esc(t.version(v.version, v.date)) : esc(t.bientot)}</p>
<p>${esc(t.chapo)}</p>
${v ? `<p>${bouton(v.windows, t.windows, false)}${bouton(v.deb, t.deb, true)}${bouton(v.appimage, t.appimage, true)}</p>` : ''}
${notes ? `<h2>${esc(t.nouveau)}</h2><p>${esc(notes)}</p>` : ''}
<h2>${esc(t.installer)}</h2>
<h3>${esc(t.winTitre)}</h3>
${liste(t.winEtapes)}
<h3>${esc(t.linTitre)}</h3>
${liste(t.linEtapes)}
<h2>${esc(t.connecter)}</h2>
${liste(t.connEtapes)}
<p>${esc(t.mettreAJour)}</p>
${apk ? `<h2>${esc(t.androidTitre)}</h2>
${apk.date ? `<p class="maj">${esc(t.androidMaj(apk.date))}</p>` : ''}
<p><a class="cta" href="${LIEN_ANDROID}" download>${esc(t.androidBouton)}${apk.bytes ? ` · ${esc(taille(apk.bytes, langue))}` : ''}</a></p>
${liste(t.androidEtapes)}` : ''}
${fiches.some((f) => f.sha256) ? `<h2>${esc(t.empreintes)}</h2><p style="font-size:13px;word-break:break-all">${fiches
    .filter((f) => f.sha256)
    .map((f) => `${esc(f.file)}<br><code>${esc(f.sha256)}</code>`)
    .join('<br>')}</p>` : ''}`;
}

/** GET /coffre */
function showDesktopPage(req, res) {
  const langue = langueDe(req);
  const t = TEXTES[langue];
  res.set('Cache-Control', 'public, max-age=300');
  res.type('html').send(renderPage({
    titre: t.titre,
    description: t.description,
    chemin: '/coffre',
    langue,
    corps: corps(langue, lireVersion(), lireApk()),
  }));
}

/** GET /coffre/version.json : 404 tant qu'aucune version n'est publiée. */
function showVersion(req, res) {
  const v = lireVersion();
  res.set('Cache-Control', 'no-cache');
  if (!v) return res.status(404).json({ error: 'Aucune version publiée', code: 'DESKTOP_VERSION_NOT_FOUND' });
  return res.json(v);
}

/** GET /coffre/files/:nom : seulement un fichier annoncé par version.json. */
function sendFile(req, res) {
  const v = lireVersion();
  const nom = String(req.params.nom || '');
  const annonces = v ? [v.windows, v.deb, v.appimage].filter(Boolean).map((f) => f.file) : [];
  if (!NOM_SUR.test(nom) || !annonces.includes(nom)) {
    return res.status(404).type('text').send('Introuvable');
  }
  res.set('Cache-Control', 'public, max-age=86400');
  return res.download(path.join(dossier(), nom), nom, (err) => {
    if (err && !res.headersSent) res.status(404).type('text').send('Introuvable');
  });
}

/** GET /android : le dernier APK publié, sous son nom daté. */
function sendApk(req, res) {
  const apk = lireApk();
  if (!apk) return res.status(404).type('text').send('Introuvable');
  // Adresse fixe, fichier qui change : pas de copie gardée par le navigateur.
  res.set('Cache-Control', 'no-cache');
  return res.download(path.join(dossier(), apk.file), apk.file, (err) => {
    if (err && !res.headersSent) res.status(404).type('text').send('Introuvable');
  });
}

module.exports = { showDesktopPage, showVersion, sendFile, sendApk, lireVersion, valider };
