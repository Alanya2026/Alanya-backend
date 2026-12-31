// Page d'accueil publique d'un lien de partage de pack (`GET /s/:token`).
//
// L'application partage `alanya://sticker/<jeton>`, que les messageries ne
// rendent pas cliquable ; le lien partagé est donc `https://<domaine>/s/<jeton>`
// et cette page fait la passerelle : nom du pack, nombre de stickers, bouton
// « Ouvrir dans AlanyaBox » (schéma applicatif) et repli vers les boutiques.
//
// Comme la page QR : publique, sans compte, ELLE N'INSTALLE RIEN. L'installation
// est faite par l'app, authentifiée, via `POST /api/stickers/share/:token/add`.
//
// Ce que la page ne dit JAMAIS : l'auteur, un identifiant de compte, le code du
// pack, une adresse de fichier. Le nom et le nombre sont ce que le lien donne
// déjà à qui le détient.
//
// Tout échec — jeton mal formé, inconnu, révoqué, pack archivé ou vide, module
// fermé, réglages illisibles — rend la MÊME page neutre en 404 : pas
// d'énumération. Une panne de base rend cette même page en 500. Toujours
// `Cache-Control: no-store` : une révocation doit être visible tout de suite.

const { apercuPartagePublic } = require('../services/stickerPackService');
const { peutCreerStickers } = require('../services/stickerSettingsService');
const { resoudre } = require('../utils/stickerI18n');
const {
  APP_SCHEME, INSEC, pageLien, pageExpiree, envoyerPage,
} = require('../utils/landingPage');

const LANGUE_PAGE = 'fr';

const pageIntrouvable = () => pageExpiree({
  titre: 'Lien AlanyaBox indisponible',
  h1: "Ce lien n'est plus valide",
  note: "Le pack a peut-être cessé d'être partagé par son propriétaire. Demandez-lui "
    + 'de vous envoyer un nouveau lien.',
});

/** « 1 sticker » / « 12 stickers ». */
const libelleCompte = (n) => `${n}${INSEC}sticker${n > 1 ? 's' : ''}`;

/**
 * Page d'un pack. `nom` vient de la base : la page l'échappe. Le jeton, déjà
 * validé (24 caractères sûrs), est encodé puis échappé comme n'importe quelle
 * valeur d'attribut.
 */
function pagePack({ nom, count, token }) {
  return pageLien({
    titre: `${nom} · stickers AlanyaBox`,
    classe: 'sticker',
    nom,
    details: `\n    <p class="ident">${libelleCompte(Number(count) || 0)}</p>`,
    lienApp: `${APP_SCHEME}://sticker/${encodeURIComponent(token)}`,
    note: `Ouvrez ce lien depuis votre téléphone${INSEC}: AlanyaBox vous proposera d'ajouter ce `
      + 'pack à vos stickers.',
  });
}

const showStickerShareLanding = async (req, res) => {
  try {
    // Module fermé (ou création fermée : le lien ne se résoudrait pas dans
    // l'app), ou réglages illisibles : page neutre, comme un lien révoqué.
    let ouvert = false;
    try {
      ouvert = await peutCreerStickers();
    } catch (e) {
      console.warn('[stickerLanding] réglages illisibles, fermé :', e.code || e.message);
    }
    if (!ouvert) return envoyerPage(res, 404, pageIntrouvable());

    const token = String(req.params.token || '');
    const apercu = await apercuPartagePublic(token);
    if (!apercu) return envoyerPage(res, 404, pageIntrouvable());

    // Nom résolu en français, repli de contrat ; nom vide = lien neutre.
    const nom = resoudre(apercu.nameI18n, LANGUE_PAGE).trim();
    if (!nom) return envoyerPage(res, 404, pageIntrouvable());

    return envoyerPage(res, 200, pagePack({ nom, count: apercu.count, token }));
  } catch (error) {
    console.error('[stickerLanding] ERROR:', error);
    return envoyerPage(res, 500, pageIntrouvable());
  }
};

module.exports = { showStickerShareLanding, pagePack, pageIntrouvable };
