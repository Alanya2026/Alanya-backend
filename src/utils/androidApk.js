/**
 * APK Android publié à la main sur le VPS, à côté des fichiers du coffre de
 * bureau (DESKTOP_DOWNLOADS_DIR, par défaut downloads/coffre) :
 *
 *   android.json   { "date": "2026-12-23", "file": "AlanyaBox-2026-12-23.apk",
 *                    "bytes": 123, "sha256": "<64 hex>" }
 *   <file>         l'APK signé
 *
 * Fiche à part de version.json, que GitHub Actions réécrit à chaque version
 * du PC. Servi par GET /android (desktopDownloadController.sendApk) ; tant
 * qu'il manque, les boutons « Télécharger sur Android » restent cachés.
 */

const fs = require('fs');
const path = require('path');

const dossier = () =>
  process.env.DESKTOP_DOWNLOADS_DIR || path.join(__dirname, '..', '..', 'downloads', 'coffre');

const NOM_APK = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.apk$/;
const SHA = /^[0-9a-f]{64}$/;
const LIEN_ANDROID = '/android';

/** Ne garde que des champs sûrs : un fichier mal formé cache le bouton. */
function validerApk(j) {
  if (!j || typeof j !== 'object' || !NOM_APK.test(String(j.file))) return null;
  const bytes = Number(j.bytes);
  return {
    file: String(j.file),
    date: /^\d{4}-\d{2}-\d{2}$/.test(String(j.date)) ? String(j.date) : null,
    bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : null,
    sha256: SHA.test(String(j.sha256)) ? String(j.sha256) : null,
  };
}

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

/** Lien du bouton « Télécharger sur Android » : le Play Store s'il est réglé, sinon l'APK publié. */
const lienAndroid = (playUrl) => playUrl || (lireApk() ? LIEN_ANDROID : '');

module.exports = { lireApk, validerApk, lienAndroid, LIEN_ANDROID, dossierApk: dossier };
