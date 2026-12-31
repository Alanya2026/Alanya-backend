const express = require('express');

const router = express.Router();
const { siteContenuLimiter } = require('../middleware/rateLimiter');
const {
  siteBeneficiaireLimiter, siteBeneficiaireEchecLimiter, siteBeneficiaireGlobalLimiter,
  siteAchatLimiter, siteAchatGlobalLimiter, siteStatutLimiter, siteSimulateurLimiter,
} = require('../middleware/siteAchatLimiter');
const { getContenu } = require('../controllers/siteController');
const {
  getBeneficiaire, postAchat, getAchat, retour, getSimulateur, postSimulateur,
} = require('../controllers/siteAchatController');

/**
 * @swagger
 * /api/site/contenu:
 *   get:
 *     summary: Contenu du site alanyabox.com (réglages, offres, questions, documents, applications)
 *     tags: [Site]
 *     parameters:
 *       - in: header
 *         name: If-None-Match
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Le contenu ; les champs « …Html » sont du HTML sûr
 *       304:
 *         description: Inchangé depuis l'ETag donné
 */
router.get('/contenu', siteContenuLimiter, getContenu);

/**
 * @swagger
 * /api/site/beneficiaire:
 *   get:
 *     summary: Nom masqué du titulaire d'un ID AlanyaBox, avant un achat sur le site
 *     description: >
 *       Sans authentification. « Ch*** M***. » : de quoi reconnaître un proche,
 *       pas de quoi apprendre un nom. Achat fermé, un ID inconnu ne se
 *       distingue pas d'un ID connu (403 ACHAT_FERME). Plafonds par visiteur
 *       et global contre l'énumération des comptes.
 *     tags: [Site]
 *     parameters:
 *       - in: query
 *         name: id
 *         required: true
 *         schema: { type: string, example: "12 34 56 78" }
 *     responses:
 *       200: { description: "{ id, nom }" }
 *       400: { description: ACHAT_ID_INVALIDE }
 *       403: { description: ACHAT_FERME }
 *       404: { description: ACHAT_ID_INCONNU }
 *       503: { description: ACHAT_INDISPONIBLE }
 */
router.get('/beneficiaire', siteBeneficiaireGlobalLimiter, siteBeneficiaireLimiter, siteBeneficiaireEchecLimiter, getBeneficiaire);

/**
 * @swagger
 * /api/site/achats:
 *   post:
 *     summary: Lance l'achat d'une offre pour un ID AlanyaBox
 *     description: >
 *       Sans authentification. Rend la page de paiement du fournisseur
 *       (`url`) et la référence de l'achat (`ref`), que la page de retour
 *       interroge. La période va au compte de l'ID, à la confirmation du
 *       fournisseur.
 *     tags: [Site]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [id, offre]
 *             properties:
 *               id: { type: string, example: "12345678" }
 *               offre: { type: string, example: confort_annuel }
 *               email: { type: string, description: "Adresse du reçu, facultative" }
 *     responses:
 *       201: { description: "{ ref, url, offre, montant, devise, beneficiaire }" }
 *       400: { description: ACHAT_ID_INVALIDE, ACHAT_OFFRE_INCONNUE, ACHAT_EMAIL_INVALIDE }
 *       403: { description: ACHAT_FERME }
 *       404: { description: ACHAT_ID_INCONNU }
 *       502: { description: ACHAT_FOURNISSEUR }
 *       503: { description: ACHAT_INDISPONIBLE }
 */
router.post('/achats', siteAchatGlobalLimiter, siteAchatLimiter, postAchat);

/**
 * @swagger
 * /api/site/achats/{ref}:
 *   get:
 *     summary: Statut d'un achat du site (en_attente, reussi, echoue, expire)
 *     tags: [Site]
 *     parameters:
 *       - in: path
 *         name: ref
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "{ ref, statut, offre, montant, devise, beneficiaire, jusquau, motif, reprendre, creeLe }" }
 *       404: { description: ACHAT_INTROUVABLE }
 */
router.get('/achats/:ref', siteStatutLimiter, getAchat);
// Retour du fournisseur, en GET ou en POST : 303 vers la page du site.
router.all('/achats/:ref/retour', retour);

// Fausse page de paiement du simulateur (développement, comptes testeurs).
router.get('/simulateur/:ref', siteSimulateurLimiter, getSimulateur);
router.post('/simulateur/:ref', siteSimulateurLimiter, express.urlencoded({ extended: false, limit: '2kb' }), postSimulateur);

module.exports = router;
