// Page d'accueil publique d'un QR d'identité (`GET /q/u/:token`).
//
// Le QR encode une URL pour qu'un scan par un appareil photo générique mène
// quelque part plutôt que d'afficher une chaîne incompréhensible. Sans cette
// page, cette URL renvoyait le 404 brut d'Express.
//
// Cette page ne fait qu'UNE chose : identifier la personne et transporter le
// jeton jusqu'à l'application. Elle n'ajoute aucun contact — elle n'est pas
// authentifiée, elle ne sait pas qui la consulte. C'est l'app, une fois
// ouverte, qui résout le jeton et écrit le contact. Un lien ouvert par erreur
// dans un navigateur reste donc sans effet.

const pool = require('../config/db');
const qrContactTokens = require('../socket/state/qrContactTokens');
const { qrPermanentAutorise } = require('./qrController');

const {
  APP_SCHEME, INSEC, esc, pageLien, pageExpiree, envoyerPage,
} = require('../utils/landingPage');

/** Groupe l'Alanya ID par deux chiffres, comme l'app le fait à l'affichage. */
const _formatPhone = (phone) =>
  String(phone ?? '').replace(/\D/g, '').replace(/(\d{2})(?=\d)/g, '$1 ').trim();

const _pageIntrouvable = () =>
  pageExpiree({
    titre: 'Code AlanyaBox expiré',
    h1: "Ce code n'est plus valide",
    note: 'Il a peut-être été régénéré par son propriétaire. Demandez-lui de vous '
      + 'partager son code AlanyaBox à nouveau.',
  });

/**
 * Page d'identité commune aux deux familles de codes contact. `lienApp` est un
 * schéma applicatif et non un lien https : il ouvre l'app sans aucune
 * vérification de domaine. Quand l'app a vérifié l'association (App Links),
 * le lien https l'ouvre directement et cette page n'est même pas affichée.
 *
 * Pas de photo : comme le gabarit du site, l'initiale seulement. La photo
 * circulerait hors de l'app, chez qui tient le lien.
 */
const _pageIdentite = (res, u, { lienApp, noteValidite = '' }) => {
  const nom = (u.nom || '').trim() || (u.pseudo || '').trim() || 'Utilisateur AlanyaBox';
  const phone = _formatPhone(u.alanyaPhone);

  const details = [
    u.pseudo ? `\n    <p class="pseudo">@${esc(u.pseudo)}</p>` : '',
    phone ? `\n    <p class="ident">ID AlanyaBox ${esc(phone)}</p>` : '',
  ].join('');

  envoyerPage(res, 200, pageLien({
    titre: `${nom} sur AlanyaBox`,
    nom,
    details,
    lienApp,
    note: `Ouvrez ce lien depuis votre téléphone${INSEC}: AlanyaBox vous proposera d'ajouter `
      + `${esc(nom)} à vos contacts préférés.${noteValidite}`,
  }));
};

// Code PERMANENT (/q/u/) — réservé aux futurs comptes business : tant que le
// verrou de qrController est fermé, tout jeton permanent est présenté comme
// expiré, y compris ceux créés avant le verrouillage.
const showIdentityLanding = async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    if (!token || !qrPermanentAutorise(null)) {
      return envoyerPage(res, 404, _pageIntrouvable());
    }

    const [rows] = await pool.execute(
      `SELECT nom, pseudo, alanyaPhone
       FROM users
       WHERE qr_public_id = ? AND exclus = 0`,
      [token],
    );
    if (rows.length === 0) {
      return envoyerPage(res, 404, _pageIntrouvable());
    }

    _pageIdentite(res, rows[0], {
      lienApp: `${APP_SCHEME}://q/u/${encodeURIComponent(token)}`,
    });
  } catch (error) {
    console.error('[qrLanding] ERROR:', error);
    envoyerPage(res, 500, _pageIntrouvable());
  }
};

// Code ÉPHÉMÈRE (/q/c/) — la visite de cette page NE consomme PAS le jeton :
// seule la résolution par un utilisateur authentifié dans l'app le fait.
const showContactLanding = async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    const entry = token ? await qrContactTokens.get(token) : null;
    if (!entry) {
      return envoyerPage(res, 404, _pageIntrouvable());
    }

    const [rows] = await pool.execute(
      `SELECT nom, pseudo, alanyaPhone
       FROM users
       WHERE alanyaID = ? AND exclus = 0`,
      [entry.alanyaID],
    );
    if (rows.length === 0) {
      return envoyerPage(res, 404, _pageIntrouvable());
    }

    _pageIdentite(res, rows[0], {
      lienApp: `${APP_SCHEME}://q/c/${encodeURIComponent(token)}`,
      noteValidite: ' Ce code est valable une dizaine de minutes et pour une seule personne.',
    });
  } catch (error) {
    console.error('[qrLanding] ERROR:', error);
    envoyerPage(res, 500, _pageIntrouvable());
  }
};

module.exports = { showIdentityLanding, showContactLanding };
