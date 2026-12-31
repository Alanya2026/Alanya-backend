const bcrypt = require('bcryptjs');
const pool = require('../../config/db');
const {
  generateAccessToken,
  generateRefreshToken,
} = require('../../middleware/authCustom');

// Coût 10, comme les mots de passe enregistrés : la comparaison avec ce leurre
// prend le même temps qu'une vraie. Il ne correspond à aucun mot de passe.
const HASH_LEURRE = bcrypt.hashSync('leurre-sans-compte', 10);

// Login admin  dédié web : email + password, refuse type_compte = 0
const adminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe requis', code: 'EMAIL_REQUIRED' });
    }

    const [rows] = await pool.execute(
      `SELECT alanyaID, nom, pseudo, alanyaPhone, email, password,
              avatar_url, type_compte, exclus
       FROM users WHERE email = ?`,
      [String(email).toLowerCase().trim()]
    );

    // Le mot de passe est TOUJOURS vérifié, et vérifié avant tout le reste :
    // un e-mail inconnu, un compte sans droit d'accès ou un compte banni
    // répondent alors comme un mauvais mot de passe, dans le même temps. Avant,
    // « Accès admin requis » et « Compte banni » sortaient sans mot de passe
    // juste : n'importe qui pouvait dresser la liste des comptes du panneau.
    const u = rows[0];
    const ok = await bcrypt.compare(String(password), u?.password || HASH_LEURRE);
    if (!u || !u.password || !ok) {
      return res.status(401).json({ error: 'Identifiants invalides', code: 'INVALID_CREDENTIALS' });
    }
    if (u.exclus === 1) {
      return res.status(403).json({ error: 'Compte banni', code: 'ACCOUNT_BANNED' });
    }
    if ((u.type_compte ?? 0) < 1) {
      return res.status(403).json({ error: 'Accès admin requis', code: 'INSUFFICIENT_ROLE' });
    }

    const payload = { alanyaID: u.alanyaID, email: u.email };
    res.json({
      accessToken: generateAccessToken(payload),
      refreshToken: generateRefreshToken(payload),
      user: {
        alanyaID: u.alanyaID,
        nom: u.nom,
        pseudo: u.pseudo,
        email: u.email,
        alanyaPhone: u.alanyaPhone,
        avatar_url: u.avatar_url,
        type_compte: u.type_compte,
      },
    });
  } catch (error) {
    console.error('[Admin] login error:', error.message);
    res.status(500).json({ error: 'Erreur serveur', code: 'INTERNAL' });
  }
};

module.exports = { adminLogin };
