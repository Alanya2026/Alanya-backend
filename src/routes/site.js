const express = require('express');

const router = express.Router();
const { siteContenuLimiter } = require('../middleware/rateLimiter');
const { getContenu } = require('../controllers/siteController');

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

module.exports = router;
