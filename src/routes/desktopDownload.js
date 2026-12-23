// Téléchargement de l'application de bureau du coffre-fort, à la racine du
// domaine, hors /api : alanya237.com/coffre (voir desktopDownloadController).

const express = require('express');
const router = express.Router();
const { showDesktopPage, showVersion, sendFile } = require('../controllers/desktopDownloadController');
const { showAndroidPage, sendApkFile, sendIcon } = require('../controllers/androidDownloadController');

router.get('/coffre', showDesktopPage);
router.get('/coffre/version.json', showVersion);
router.get('/coffre/files/:nom', sendFile);
// Application Android : une page, puis les fichiers qu'elle propose.
router.get('/android', showAndroidPage);
router.get('/android/icone.png', sendIcon);
router.get('/android/fichiers/:nom', sendApkFile);

module.exports = router;
