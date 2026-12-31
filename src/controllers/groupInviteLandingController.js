// Page d'accueil publique d'un lien d'invitation de groupe (`GET /g/:token`).
//
// Même régime que la page d'un pack de stickers (`/s/:token`) : publique, sans
// compte, ELLE N'INSCRIT À RIEN. Elle dit le nom du groupe et son nombre de
// membres — ce que le lien donne déjà à qui le détient — et transporte le jeton
// jusqu'à l'app, qui montre l'aperçu et attend un appui sur « Rejoindre ».
//
// Ce que la page ne dit JAMAIS : qui a créé le groupe, qui en est membre, un
// identifiant, la photo (elle circulerait hors de l'app), la description.
//
// Jeton mal formé, inconnu ou réinitialisé : la MÊME page neutre en 404, pas
// d'énumération. Panne de base : cette même page en 500. Toujours
// `Cache-Control: no-store` : une réinitialisation doit se voir tout de suite.

const { groupeParJeton } = require('../services/groupInviteService');
const {
  APP_SCHEME, INSEC, pageLien, pageExpiree, envoyerPage,
} = require('../utils/landingPage');

const pageIntrouvable = () => pageExpiree({
  titre: 'Lien AlanyaBox indisponible',
  h1: 'Ce lien ne fonctionne plus',
  note: 'Il a peut-être été réinitialisé par un administrateur du groupe. '
    + 'Demandez un nouveau lien à un membre.',
});

const libelleMembres = (n) => `${n}${INSEC}membre${n > 1 ? 's' : ''}`;

function pageGroupe({ nom, memberCount, token }) {
  return pageLien({
    titre: `${nom} · groupe AlanyaBox`,
    classe: 'groupe',
    avant: 'Vous êtes invité à rejoindre',
    nom,
    details: `\n    <p class="ident">Groupe · ${libelleMembres(Number(memberCount) || 0)}</p>`,
    lienApp: `${APP_SCHEME}://group/${encodeURIComponent(token)}`,
    note: `Après l'installation, rouvrez ce lien${INSEC}: AlanyaBox vous proposera de rejoindre `
      + 'le groupe. Cette page ne vous inscrit à rien.',
  });
}

const showGroupInviteLanding = async (req, res) => {
  try {
    const token = String(req.params.token || '');
    const groupe = await groupeParJeton(token);
    if (!groupe || !groupe.name) return envoyerPage(res, 404, pageIntrouvable());
    return envoyerPage(res, 200, pageGroupe({ nom: groupe.name, memberCount: groupe.memberCount, token }));
  } catch (error) {
    console.error('[groupInviteLanding] ERROR:', error.code || error.message);
    return envoyerPage(res, 500, pageIntrouvable());
  }
};

module.exports = { showGroupInviteLanding, pageGroupe, pageIntrouvable };
