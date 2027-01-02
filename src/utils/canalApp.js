/**
 * Le canal de l'application (01/01/2027) : l'APK du site, Google Play ou
 * l'App Store. L'application l'envoie dans l'en-tête X-Alanya-Canal, comme
 * son niveau (X-Alanya-Niveau). Une application qui ne l'envoie pas est une
 * APK du site : toutes celles d'avant.
 *
 * Les versions des stores ne vendent rien et ne renvoient pas au paiement
 * (règle « Paiements » de Google Play ; règles 3.1.1 et 3.1.3(f) d'Apple) :
 * le serveur ne leur donne ni lien d'achat, ni paiement dans l'application,
 * ni texte qui invite à payer ailleurs. L'achat se fait sur alanyabox.com,
 * lié à l'ID AlanyaBox.
 *
 * Un compte qui a servi une fois depuis une version des stores est noté
 * (users.app_store, migration 141) : les textes que le serveur compose pour
 * lui ensuite (notifications de l'abonnement, annonces du compte officiel)
 * sont ceux des stores, quel que soit le téléphone qui les reçoit.
 */
const pool = require('../config/db');

const EN_TETE = 'x-alanya-canal';
const CANAUX = Object.freeze(['apk', 'play', 'appstore']);

/** Le paquet publié sur Google Play, pour le lien de sa fiche. */
const PAQUET_PLAY = process.env.PLAY_PACKAGE || 'com.alanyabox.com';

/** Une valeur reçue → un canal connu ; tout le reste (absent, inconnu) → l'APK. */
function lireCanal(valeur) {
  const v = String(valeur ?? '').trim().toLowerCase();
  return CANAUX.includes(v) ? v : 'apk';
}

function canalDeRequete(req) {
  return lireCanal(req && req.headers ? req.headers[EN_TETE] : undefined);
}

const estStore = (canal) => canal === 'play' || canal === 'appstore';

const requeteStore = (req) => estStore(canalDeRequete(req));

/** Une adresse https valable, sinon null. */
function lienHttps(valeur) {
  try {
    const u = new URL(String(valeur ?? ''));
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * La fiche du store, où mène la mise à jour obligatoire d'une version des
 * stores (jamais l'APK du site). null : l'application ouvre la sienne.
 * APPSTORE_URL : l'adresse de la fiche App Store, connue une fois l'app créée
 * dans App Store Connect (https://apps.apple.com/app/id…).
 */
function lienStore(canal) {
  if (canal === 'play') return `https://play.google.com/store/apps/details?id=${encodeURIComponent(PAQUET_PLAY)}`;
  if (canal === 'appstore') return lienHttps(process.env.APPSTORE_URL);
  return null;
}

/** Les comptes déjà notés par ce processus : une seule écriture par compte. */
const notes = new Set();

/**
 * Note le compte qui appelle depuis une version des stores. Sans attendre la
 * base : une erreur ici ne refuse jamais la requête.
 */
function noterCanal(req) {
  const id = req && req.user ? Number(req.user.alanyaID) : 0;
  if (!id || notes.has(id) || !requeteStore(req)) return;
  notes.add(id);
  pool.execute('UPDATE users SET app_store = 1 WHERE alanyaID = ? AND app_store = 0', [id])
    .catch((err) => {
      notes.delete(id);
      console.error('[canal] app_store :', err.message);
    });
}

/**
 * Le compte a-t-il servi depuis une version des stores ? Sans la colonne
 * (migration 141 pas encore passée), personne ne l'a fait : non.
 */
async function compteStore(alanyaID) {
  try {
    const [[row]] = await pool.execute('SELECT app_store FROM users WHERE alanyaID = ?', [alanyaID]);
    return Number(row && row.app_store) === 1;
  } catch (err) {
    console.error('[canal] lecture app_store :', err.message);
    return false;
  }
}

/**
 * Garde des routes de paiement dans l'application (abonnement, numéro
 * choisi) : une version des stores n'y a pas accès. Elle ne les montre pas ;
 * la garde couvre une requête faite à la main.
 */
function refuserAchatStore(req, res, next) {
  if (!requeteStore(req)) return next();
  return res.status(403).json({
    error: "L'achat n'est pas disponible dans cette version de l'application",
    code: 'ACHAT_STORE',
  });
}

module.exports = {
  EN_TETE,
  CANAUX,
  lireCanal,
  canalDeRequete,
  estStore,
  requeteStore,
  lienStore,
  noterCanal,
  compteStore,
  refuserAchatStore,
  _notes: notes,
};
