const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const { noterCanal } = require('../utils/canalApp');

const JWT_SECRET         = process.env.JWT_SECRET          || 'talky-secret-key-change-in-production';
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET  || 'talky-refresh-secret-change-in-production';

// Access token : 15 minutes  
const generateAccessToken = (payload) => {
  return jwt.sign({ ...payload, type: 'access' }, JWT_SECRET, { expiresIn: '15m' });
};

// Refresh token : 30 jours
const generateRefreshToken = (payload) => {
  return jwt.sign({ ...payload, type: 'refresh' }, JWT_REFRESH_SECRET, { expiresIn: '30d' });
};

// Middleware pour les routes protégées  
const authCustom = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Pas de token fourni', code: 'TOKEN_REQUIRED' });
    }

    const token = authHeader.split('Bearer ')[1];

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ error: 'Token expiré', code: 'TOKEN_EXPIRED' });
      }
      return res.status(401).json({ error: 'Token invalide', code: 'TOKEN_INVALID' });
    }

    if (decoded.type !== 'access') {
      return res.status(401).json({ error: 'Type de token invalide', code: 'TOKEN_TYPE_INVALID' });
    }

    // Les tokens émis avant la migration 026 (sans appareilId) restent valides
    // — sinon le déploiement déconnecterait tout le monde d'un coup. La
    // révocation (bouton « Déconnecter » sur un appareil) n'est donc réelle
    // que pour les sessions ouvertes après cette migration.
    const [rows] = await pool.execute(
      `SELECT u.alanyaID, u.alanyaPhone, u.email, u.exclus, u.exclude_reason, u.delete_scheduled_at
       FROM users u
       LEFT JOIN appareils a ON a.id = ? AND a.alanyaID = u.alanyaID
       WHERE u.alanyaID = ?
         AND (
           u.exclus = 0
           OR (
             u.exclus = 1
             AND u.exclude_reason = 'self_delete_pending'
             AND u.delete_scheduled_at IS NOT NULL
             AND u.delete_scheduled_at > NOW()
           )
         )
         AND (a.id IS NULL OR a.revoked_at IS NULL)`,
      [decoded.appareilId ?? null, decoded.alanyaID]
    );

    if (rows.length === 0) {
      // La requête ci-dessus confond trois causes : compte inconnu, compte banni,
      // appareil révoqué. Le code le dit plutôt que d'en choisir une au hasard —
      // le repli 401 de l'application invite à se reconnecter, ce qui est juste
      // dans les trois cas.
      return res.status(401).json({ error: 'Utilisateur non trouvé, banni ou appareil déconnecté', code: 'SESSION_REJECTED' });
    }

    req.user = {
      alanyaID: rows[0].alanyaID,
      phone: rows[0].alanyaPhone,
      email: rows[0].email,
      appareilId: decoded.appareilId ?? null,
      deletionPending: rows[0].exclus === 1,
      deleteScheduledAt: rows[0].delete_scheduled_at,
    };
    // Version des stores : le compte est noté (textes sans appel à l'achat).
    noterCanal(req);
    next();
  } catch (error) {
    console.error('[AuthCustom] ERROR:', error.message);
    return res.status(401).json({ error: 'Échec d\'authentification', code: 'AUTH_FAILED' });
  }
};

module.exports = { authCustom, generateAccessToken, generateRefreshToken, JWT_SECRET, JWT_REFRESH_SECRET };