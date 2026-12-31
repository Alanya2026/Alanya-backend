const bcrypt = require('bcryptjs');
const pool = require('../../config/db');
const {
  normalize,
  validate,
  formatDisplay,
} = require('../../utils/alanyaPhone');
const {
  isReserved,
  isHeld,
  generateUniquePhone,
  phoneExists,
} = require('../../services/alanyaPhoneService');
const { recordPhoneChange } = require('../../services/alanyaPhoneOrders');
const { PHONE_CHANGE_SOURCE } = require('../../constants/billing');
const { sendMail, renderHtmlEmail, escapeHtml } = require('../../services/mailService');
const { sendToUser } = require('../../services/notificationService');
const { mailPhoneChange } = require('../../services/phoneChangeNotify');
const recoveryCode = require('../../services/recoveryCodeService');
const { _buildUserMailFrom, _appName } = require('./helpers');
const { ACCOUNT_TYPE } = require('../../constants/accountTypes');
const { ACCOUNT_TYPES, isSuperAdmin } = require('../../constants/adminRoles');
const { guardDisplayNames } = require('../../utils/displayNameGuard');
const { ensureDefaultContactLists } = require('../../utils/defaultContactLists');

const SALT_ROUNDS = 10;

const countryExists = async (idPays) => {
  const id = Number(idPays);
  if (!Number.isFinite(id) || id <= 0) return false;
  const [rows] = await pool.execute('SELECT idPays FROM pays WHERE idPays = ?', [id]);
  return rows.length > 0;
};

const _defaultAvatar = (gender) => {
  if (gender === 'female') {
    return process.env.AVATAR_DEFAULT_FEMALE || 'NON DEFINI';
  }
  return process.env.AVATAR_DEFAULT_MALE || 'NON DEFINI';
};

const _notifyCredentials = async ({ email, nom, alanyaPhone, password }) => {
  if (!email) return;
  const formatted = formatDisplay(alanyaPhone);
  const subject = `Vos identifiants ${_appName}`;
  const text =
    `Bonjour ${nom || 'utilisateur'},\n\n` +
    `Votre compte ${_appName} a été créé.\n\n` +
    `Téléphone AlanyaBox : ${formatted}\n` +
    `Mot de passe : ${password}\n\n` +
    `Conservez ces informations en lieu sûr.\n`;
  const html = renderHtmlEmail({
    title: subject,
    preheader: `Téléphone AlanyaBox : ${formatted}`,
    eyebrow: _appName,
    heading: 'Vos identifiants de connexion',
    intro: `Bonjour ${escapeHtml(nom || 'utilisateur')}, votre compte a été créé par un administrateur.`,
    bodyHtml: `
      <p><strong>Téléphone AlanyaBox</strong><br><span style="font-size:22px;font-weight:700;letter-spacing:.12em">${escapeHtml(formatted)}</span></p>
      <p><strong>Mot de passe</strong><br><code>${escapeHtml(password)}</code></p>
      <p>Conservez ces informations en lieu sûr.</p>`,
    accent: '#1f2937',
  });
  await sendMail({
    from: _buildUserMailFrom(),
    to: email,
    subject,
    text,
    html,
  });
};

const _notifyPhoneChange = async ({ user, oldPhone, newPhone }) => {
  await mailPhoneChange({ user, oldPhone, newPhone, origin: 'admin' });

  await sendToUser(user.alanyaID, {
    type: 'account',
    title: 'Numéro AlanyaBox modifié',
    body: `Nouveau numéro : ${formatDisplay(newPhone)}`,
    event: 'phone_change',
    oldPhone,
    newPhone,
  });
};

/**
 * Un utilisateur est en train de payer ce numéro. Le lui prendre ferait
 * échouer un changement déjà payé : l'administration attend, comme tout le
 * monde, la fin de la mise de côté ou du paiement.
 */
const PHONE_HELD_MESSAGE = 'Un utilisateur est en train d\'acheter ce numéro';

const _resolvePhoneForCreate = async (req, body) => {
  const isAdmin = (req.user.typeCompte ?? 0) >= 1;
  const manual = body.alanyaPhone != null && String(body.alanyaPhone).trim() !== '';

  if (manual) {
    const canonical = normalize(body.alanyaPhone);
    const v = validate(canonical);
    if (!v.ok) return { error: v.error, code: v.code, status: 400 };

    const reserved = await isReserved(canonical);
    if (reserved && !isAdmin) {
      return { error: 'Ce numéro est réservé', code: 'FORBIDDEN', status: 403 };
    }
    if (await phoneExists(canonical)) {
      return { error: 'Ce numéro est déjà utilisé', code: 'PHONE_ALREADY_EXISTS', status: 409 };
    }
    if (await isHeld(canonical)) {
      return { error: PHONE_HELD_MESSAGE, code: 'PHONE_HELD', status: 409 };
    }

    return { canonical, tier: v.tier };
  }

  const canonical = await generateUniquePhone(8);
  return { canonical, tier: 8 };
};

const createUser = async (req, res) => {
  try {
    const {
      nom,
      pseudo,
      password,
      email,
      idPays,
      avatarGender,
      type_compte,
      account_type: bodyAccountType,
    } = req.body || {};

    if (!nom || !pseudo || !password) {
      return res.status(400).json({ error: 'nom, pseudo et password requis', code: 'NOM_REQUIRED' });
    }

    const resolvedAccountType = bodyAccountType != null ? Number(bodyAccountType) : 0;
    if (![0, 1].includes(resolvedAccountType)) {
      // Le compte officiel a son propre point d'entrée : il n'a ni nom, ni
      // e-mail, ni mot de passe à saisir, et il est unique. Le faire passer par
      // la création générique rouvrirait toutes ces portes.
      return res.status(400).json({
        error: resolvedAccountType === ACCOUNT_TYPE.OFFICIEL
          ? 'Le compte officiel se crée via POST /admin/official-account'
          : 'account_type invalide',
        code: resolvedAccountType === ACCOUNT_TYPE.OFFICIEL ? 'OFFICIAL_WRONG_ENDPOINT' : 'INVALID_ACCOUNT_TYPE',
      });
    }

    const nameGuard = guardDisplayNames({
      nom: nom.trim(),
      pseudo: pseudo.trim(),
      accountType: resolvedAccountType,
    });
    if (!nameGuard.ok) {
      return res.status(400).json({ error: nameGuard.message, code: nameGuard.code });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Le mot de passe doit faire au moins 6 caractères', code: 'INVALID_PASSWORD' });
    }

    const phoneResult = await _resolvePhoneForCreate(req, req.body);
    if (phoneResult.error) {
      return res.status(phoneResult.status).json({ error: phoneResult.error, code: phoneResult.code });
    }
    const { canonical, tier } = phoneResult;

    const isSuper = isSuperAdmin(req.user.typeCompte);
    let resolvedType = 0;
    if (isSuper && type_compte != null) {
      const t = Number(type_compte);
      if (!ACCOUNT_TYPES.includes(t)) {
        return res.status(400).json({ error: 'type_compte doit être 0, 1, 2, 3 ou 4', code: 'INVALID_ACCOUNT_TYPE' });
      }
      resolvedType = t;
    }
    // Un compte public est une cible d'usurpation : il ne doit jamais ouvrir
    // le back-office. Les deux axes sont mutuellement exclusifs.
    if (resolvedAccountType !== ACCOUNT_TYPE.PERSONNEL && resolvedType >= 1) {
      return res.status(409).json({
        error: 'Un compte business ou officiel ne peut pas être administrateur (type_compte >= 1)', code: 'INVALID_ACCOUNT',
      });
    }

    const trimmedEmail = email ? String(email).toLowerCase().trim() : null;
    if (tier !== 3 && !trimmedEmail) {
      return res.status(400).json({ error: 'Email requis pour ce type de compte', code: 'ACCOUNT_REQUIRED' });
    }
    if (trimmedEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(trimmedEmail)) {
        return res.status(400).json({ error: 'Email invalide', code: 'INVALID_EMAIL' });
      }
      const [existingEmail] = await pool.execute(
        'SELECT alanyaID FROM users WHERE email = ?',
        [trimmedEmail]
      );
      if (existingEmail.length > 0) {
        return res.status(409).json({ error: 'Cette adresse email est déjà utilisée', code: 'EMAIL_TAKEN' });
      }
    }

    const resolvedIdPays = idPays != null ? Number(idPays) : 10;
    if (!(await countryExists(resolvedIdPays))) {
      return res.status(400).json({ error: 'Pays invalide', code: 'INVALID_COUNTRY' });
    }

    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS);
    const isFemale = avatarGender === 'female';
    const avatarUrl = _defaultAvatar(isFemale ? 'female' : 'male');

    // `avatarGender` ne servait jusqu'ici qu'à choisir un avatar par défaut, sans
    // jamais être conservé. Maintenant que la colonne existe, on l'y persiste —
    // uniquement quand il a été explicitement fourni : le repli « male » de la
    // ligne au-dessus est un choix d'illustration, pas une déclaration de genre.
    const genre = avatarGender === 'female' ? 'femme'
      : avatarGender === 'male' ? 'homme'
      : null;

    // Comme à l'inscription : aucun compte ne doit exister sans voie de secours.
    const { encrypted: recoveryEncrypted } = recoveryCode.issue();

    const [result] = await pool.execute(
      `INSERT INTO users
        (nom, pseudo, alanyaPhone, email, password, idPays, avatar_url,
         type_compte, account_type, genre, recovery_code_enc, fcm_token, device_ID, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INDEFINI', 'INDEFINI', NOW())`,
      [
        nom.trim(),
        pseudo.trim(),
        canonical,
        trimmedEmail,
        hashedPassword,
        resolvedIdPays,
        avatarUrl,
        resolvedType,
        resolvedAccountType,
        genre,
        recoveryEncrypted,
      ]
    );

    // is_online/last_seen vivent dans user_presence (audit scalabilité,
    // fractionnement par colonnes).
    await pool.execute(
      'INSERT INTO user_presence (alanyaID, is_online, last_seen) VALUES (?, 0, NOW())',
      [result.insertId],
    );

    await ensureDefaultContactLists(result.insertId);

    const [rows] = await pool.execute(
      `SELECT u.alanyaID, u.nom, u.pseudo, u.alanyaPhone, u.email, u.avatar_url,
              u.type_compte, up.is_online AS is_online, up.last_seen AS last_seen,
              u.created_at, u.idPays, p.libelle AS pays_libelle
       FROM users u
       LEFT JOIN pays p ON u.idPays = p.idPays
       LEFT JOIN user_presence up ON up.alanyaID = u.alanyaID
       WHERE u.alanyaID = ?`,
      [result.insertId]
    );

    _notifyCredentials({
      email: trimmedEmail,
      nom: nom.trim(),
      alanyaPhone: canonical,
      password,
    }).catch((err) => console.error('[Admin] createUser mail error:', err.message));

    res.status(201).json(rows[0]);
  } catch (error) {
    console.error('[Admin] createUser error:', error.message);
    res.status(500).json({ error: 'Erreur serveur', code: 'INTERNAL' });
  }
};

/**
 * PUT /admin/users/:id/phone — l'administration attribue un numéro.
 *
 * Elle passe outre les motifs réservés et la quarantaine (c'est une décision
 * humaine, et l'écran l'en avertit), jamais une mise de côté. Le changement
 * entre dans l'historique comme un achat : l'ancien numéro part en
 * quarantaine de la même façon.
 */
const updateUserPhone = async (req, res) => {
  const { id } = req.params;
  const canonical = normalize(req.body?.alanyaPhone);
  const v = validate(canonical);
  if (!v.ok) {
    return res.status(400).json({ error: v.error, code: v.code });
  }

  const conn = await pool.getConnection();
  let user;
  try {
    await conn.beginTransaction();
    const [users] = await conn.execute(
      'SELECT alanyaID, nom, email, alanyaPhone FROM users WHERE alanyaID = ? FOR UPDATE',
      [id]
    );
    user = users[0];
    if (!user) {
      await conn.rollback();
      return res.status(404).json({ error: 'Utilisateur introuvable', code: 'USER_NOT_FOUND' });
    }
    if (user.alanyaPhone === canonical) {
      await conn.rollback();
      return res.json({ message: 'Numéro inchangé', alanyaPhone: canonical });
    }
    if (await isHeld(canonical, { conn })) {
      await conn.rollback();
      return res.status(409).json({ error: PHONE_HELD_MESSAGE, code: 'PHONE_HELD' });
    }

    // Porté par un autre compte : la contrainte `uq_phone` tranche, sans
    // fenêtre entre un contrôle et l'écriture.
    await recordPhoneChange(conn, {
      alanyaID: user.alanyaID,
      oldPhone: user.alanyaPhone,
      newPhone: canonical,
      source: PHONE_CHANGE_SOURCE.ADMIN,
      changedBy: req.user.alanyaID,
    });
    await conn.commit();
  } catch (error) {
    await conn.rollback();
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Ce numéro est déjà utilisé', code: 'PHONE_ALREADY_EXISTS' });
    }
    console.error('[Admin] updateUserPhone error:', error.message);
    return res.status(500).json({ error: 'Erreur serveur', code: 'INTERNAL' });
  } finally {
    conn.release();
  }

  _notifyPhoneChange({ user, oldPhone: user.alanyaPhone, newPhone: canonical }).catch(
    (err) => console.error('[Admin] updateUserPhone notify error:', err.message)
  );
  res.json({ message: 'Numéro mis à jour', alanyaPhone: canonical });
};

module.exports = {
  createUser,
  updateUserPhone,
};
