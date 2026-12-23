/**
 * APK Android, déposé sur le VPS par le workflow « APK Android » de
 * l'application (push sur main), à côté des fichiers du coffre de bureau
 * (DESKTOP_DOWNLOADS_DIR, par défaut downloads/coffre) :
 *
 *   android.json   { "date": "2026-12-23",
 *                    "arm64":     { "file": "AlanyaBox-1.0.0-26-arm64.apk", "bytes": 1, "sha256": "…" },
 *                    "universel": { "file": "AlanyaBox-1.0.0-26.apk",       "bytes": 1, "sha256": "…" } }
 *   les APK qu'elle annonce
 *
 * L'APK arm64 (presque tous les téléphones, bien plus léger) est le bouton
 * principal ; l'universel est le secours quand il ne s'installe pas (Android
 * 32 bits). Une fiche d'avant (un seul APK : { date, file, bytes, sha256 })
 * reste lue : un seul bouton.
 *
 * Fiche à part de version.json, que le workflow du PC réécrit. Page :
 * GET /android ; fichiers : GET /android/fichiers/:nom (desktopDownloadController).
 * Tant qu'elle manque, les boutons « Télécharger sur Android » restent cachés.
 */

const fs = require('fs');
const path = require('path');

const dossier = () =>
  process.env.DESKTOP_DOWNLOADS_DIR || path.join(__dirname, '..', '..', 'downloads', 'coffre');

const NOM_APK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.apk$/;
const SHA = /^[0-9a-f]{64}$/;
const LIEN_ANDROID = '/android';

function fiche(x) {
  if (!x || typeof x !== 'object' || !NOM_APK.test(String(x.file))) return null;
  const bytes = Number(x.bytes);
  return {
    file: String(x.file),
    bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : null,
    sha256: SHA.test(String(x.sha256)) ? String(x.sha256) : null,
  };
}

/**
 * `{ date, principal, secours }` : le fichier du bouton principal, et celui
 * du secours (null s'il n'y en a qu'un). Null si rien n'est sûr.
 */
function validerApk(j) {
  if (!j || typeof j !== 'object') return null;
  const nouvelle = j.arm64 !== undefined || j.universel !== undefined;
  const arm64 = nouvelle ? fiche(j.arm64) : null;
  const universel = nouvelle ? fiche(j.universel) : fiche(j);
  const principal = arm64 || universel;
  if (!principal) return null;
  return {
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(j.date)) ? String(j.date) : null,
    principal,
    secours: arm64 && universel && universel.file !== arm64.file ? universel : null,
  };
}

/** Les fichiers que la fiche annonce : les seuls servis. */
const fichiersApk = (f) => (f ? [f.principal, f.secours].filter(Boolean) : []);

let _cache = { mtimeMs: -1, fiche: null };

/** android.json relu quand il change ; null s'il manque ou ne se lit pas. */
function lireApk() {
  const fichier = path.join(dossier(), 'android.json');
  let st;
  try {
    st = fs.statSync(fichier);
  } catch {
    _cache = { mtimeMs: -1, fiche: null };
    return null;
  }
  if (st.mtimeMs === _cache.mtimeMs) return _cache.fiche;
  let f = null;
  try {
    f = validerApk(JSON.parse(fs.readFileSync(fichier, 'utf8')));
  } catch {
    f = null;
  }
  _cache = { mtimeMs: st.mtimeMs, fiche: f };
  return f;
}

/** Lien du bouton « Télécharger sur Android » : le Play Store s'il est réglé, sinon la page /android. */
const lienAndroid = (playUrl) => playUrl || (lireApk() ? LIEN_ANDROID : '');

module.exports = { lireApk, validerApk, fichiersApk, lienAndroid, LIEN_ANDROID, dossierApk: dossier };
