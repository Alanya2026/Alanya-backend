const crypto = require('crypto');
const admin = require('../config/firebase');
const pool = require('../config/db');
const { buildDirectConversationLookup } = require('../utils/directConversation');
const { resolveLastMessagePreview } = require('../utils/mediaAlbum');
const {
  resolveRelativeDates,
  compileToSql,
  evaluateInMemory,
  countAudience,
} = require('./criteriaResolver');
const { generateEventId, stringifyData } = require('../notifications/notificationContract');
const { enqueue } = require('./jobQueue');
const {
  SUPPORTED_CONTENT_LOCALES,
  normalizeLocale,
  resolveI18n,
  pickLocalized,
  defaultBroadcastPushBody,
} = require('../utils/localeContent');

const PUSH_BATCH = 500;
const USER_PAGE = 1000;
const CACHE_REFRESH_MS = 30_000;

let maxBroadcastId = null;
let cacheTimer = null;

async function initBroadcastCache() {
  try {
    const [[row]] = await pool.execute('SELECT COALESCE(MAX(id), 0) AS m FROM broadcast');
    maxBroadcastId = Number(row.m);
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    maxBroadcastId = 0;
  }
  if (cacheTimer) clearInterval(cacheTimer);
  cacheTimer = setInterval(() => {
    initBroadcastCache().catch(() => {});
  }, CACHE_REFRESH_MS);
}

async function findBroadcastByClientId(clientId) {
  const [rows] = await pool.execute(
    'SELECT id, status FROM broadcast WHERE client_id = ? LIMIT 1',
    [clientId],
  );
  return rows[0] || null;
}

async function estimateAudience(criteria, sentAt = new Date()) {
  return countAudience(pool, criteria, sentAt);
}

async function publishBroadcast({
  senderId,
  createdBy,
  kind = 0,
  content,
  contentEn = null,
  // Traductions par locale — `{ fr, en, zh }`. Remplace le couple
  // content/contentEn, conservé pour les appelants non migrés et pour la
  // double écriture des colonnes héritées.
  translations = null,
  type = 0,
  mediaUrl = null,
  backgroundColor = null,
  criteria,
  clientId,
  estimate = 0,
  scheduledAt = null,
}) {
  // Les colonnes héritées restent la source du contenu français et anglais
  // tant qu'elles ne sont pas supprimées : on les dérive des traductions
  // plutôt que d'exiger des appelants qu'ils passent les deux formes.
  if (translations) {
    content = translations.fr ?? content;
    contentEn = translations.en ?? contentEn;
  }

  if (scheduledAt) {
    const runAfter = new Date(scheduledAt);
    await enqueue(
      'broadcast_send',
      {
        senderId,
        createdBy,
        kind,
        content,
        contentEn,
        translations,
        type,
        mediaUrl,
        backgroundColor,
        criteria,
        clientId,
        estimate,
      },
      { dedupeKey: `broadcast_send:${clientId}`, runAfter },
    );
    return { scheduled: true, clientId, scheduledAt: runAfter.toISOString(), estimate };
  }

  const conn = await pool.getConnection();
  try {
    const [[lock]] = await conn.execute("SELECT GET_LOCK('broadcast_publish', 10) AS l");
    if (!lock.l) throw new Error('Publication diffusion occupée');

    const existing = await findBroadcastByClientId(clientId);
    if (existing) {
      await conn.execute("SELECT RELEASE_LOCK('broadcast_publish')");
      return { id: existing.id, status: existing.status, duplicate: true };
    }

    const sentAt = new Date();
    const resolvedCriteria = resolveRelativeDates(criteria, sentAt);
    const { count } = await countAudience(pool, resolvedCriteria, sentAt);

    await conn.beginTransaction();
    const [ins] = await conn.execute(
      `INSERT INTO broadcast
        (sender_id, created_by, kind, content, content_en, type, media_url, background_color,
         criteria, estimate, client_id, status, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?)`,
      [
        senderId,
        createdBy,
        kind,
        content,
        contentEn,
        type,
        mediaUrl,
        backgroundColor,
        JSON.stringify(resolvedCriteria),
        estimate || count,
        clientId,
        sentAt,
      ],
    );
    const broadcastId = ins.insertId;
    await writeContentI18n(conn, 'broadcast', broadcastId, translations);

    let statutId = null;
    if (kind === 1) {
      const expiredAt = new Date(sentAt.getTime() + 24 * 3600 * 1000);
      // La colonne du texte s'appelle `text`, pas `content` (migration 001).
      // Même gabarit que statutController.createStatus.
      const [st] = await conn.execute(
        `INSERT INTO statut (alanyaID, type, text, text_en, mediaUrl, backgroundColor,
                             createdAt, expiredAt, viewedBy, likedBy)
         VALUES (?, ?, ?, ?, ?, ?, NOW(), ?, 0, 0)`,
        [senderId, type, content ?? '', contentEn ?? null, mediaUrl, backgroundColor, expiredAt],
      );
      statutId = st.insertId;
      await conn.execute('UPDATE broadcast SET statut_id = ? WHERE id = ?', [statutId, broadcastId]);
      await writeContentI18n(conn, 'statut', statutId, translations);
    }

    await conn.commit();
    await conn.execute("SELECT RELEASE_LOCK('broadcast_publish')");

    await enqueue(
      'broadcast_prepare',
      { broadcastId },
      { dedupeKey: `broadcast_prepare:${broadcastId}` },
    );

    if (broadcastId > (maxBroadcastId || 0)) maxBroadcastId = broadcastId;
    return { id: broadcastId, status: 'preparing', estimate: estimate || count, statutId };
  } catch (e) {
    try { await conn.execute("SELECT RELEASE_LOCK('broadcast_publish')"); } catch (_) {}
    if (conn) await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

async function prepareBroadcast(broadcastId) {
  const [rows] = await pool.execute('SELECT * FROM broadcast WHERE id = ?', [broadcastId]);
  if (!rows.length) return;
  const b = rows[0];
  if (b.status !== 'preparing') return;

  const criteria = typeof b.criteria === 'string' ? JSON.parse(b.criteria) : b.criteria;
  const sentAt = b.sent_at;
  const { whereFragment, params } = compileToSql(criteria, { sentAt });

  let lastId = 0;
  let totalJobs = 0;

  while (true) {
    // LIMIT en littéral : mysql2 / certaines versions MySQL refusent LIMIT ?
    // en requête préparée (« Incorrect arguments to mysqld_stmt_execute »).
    const [users] = await pool.execute(
      `SELECT u.alanyaID FROM users u
       LEFT JOIN user_presence up ON up.alanyaID = u.alanyaID
       WHERE ${whereFragment} AND u.alanyaID > ?
       ORDER BY u.alanyaID ASC
       LIMIT ${USER_PAGE}`,
      [...params, lastId],
    );
    if (!users.length) break;

    const fromId = users[0].alanyaID;
    const toId = users[users.length - 1].alanyaID;
    await enqueue(
      'broadcast_push',
      { broadcastId, idFrom: fromId, idTo: toId },
      { dedupeKey: `broadcast_push:${broadcastId}:${fromId}:${toId}` },
    );
    totalJobs += 1;
    lastId = toId;
    if (users.length < USER_PAGE) break;
  }

  await pool.execute(
    `UPDATE broadcast SET push_jobs_total = ?, status = 'queued' WHERE id = ? AND status = 'preparing'`,
    [totalJobs, broadcastId],
  );
}

/**
 * Comptes du lot ayant coupé les annonces. Une seule requête : l'absence de
 * ligne vaut « activé » (DEFAULT_PREFS.broadcastsEnabled = 1), on ne remonte
 * donc que les refus explicites.
 *
 * @param {number[]} ids
 * @returns {Promise<Set<number>>}
 */
async function loadBroadcastOptOut(ids) {
  const optedOut = new Set();
  if (!ids.length) return optedOut;
  const placeholders = ids.map(() => '?').join(',');
  try {
    const [rows] = await pool.execute(
      `SELECT alanyaID FROM user_notification_prefs
       WHERE alanyaID IN (${placeholders}) AND broadcastsEnabled = 0`,
      ids,
    );
    for (const r of rows) optedOut.add(Number(r.alanyaID));
  } catch (e) {
    // Table ou colonne absente avant migration : personne n'a coupé.
    if (e.code !== 'ER_NO_SUCH_TABLE' && e.code !== 'ER_BAD_FIELD_ERROR') throw e;
  }
  return optedOut;
}

/**
 * Jetons FCM du lot depuis le registre multi-appareils, en une requête.
 * Les comptes sans appareil enregistré sont absents de la Map : l'appelant
 * bascule alors sur `users.fcm_token`.
 *
 * @param {number[]} ids
 * @returns {Promise<Map<number, string[]>>}
 */
async function loadPushTokensForBatch(ids) {
  const byUser = new Map();
  if (!ids.length) return byUser;
  const placeholders = ids.map(() => '?').join(',');
  try {
    const [devices] = await pool.execute(
      `SELECT alanyaID, fcmToken, locale FROM user_push_devices
       WHERE alanyaID IN (${placeholders})
         AND notificationsEnabled = 1
         AND fcmToken IS NOT NULL AND fcmToken <> 'INDEFINI'`,
      ids,
    );
    for (const d of devices) {
      const id = Number(d.alanyaID);
      if (!byUser.has(id)) byUser.set(id, []);
      byUser.get(id).push({ token: d.fcmToken, locale: d.locale });
    }
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  }
  return byUser;
}

/**
 * Jetons à notifier pour un lot. Fonction pure : aucun accès base, donc
 * testable sans MySQL.
 *
 * Le registre multi-appareils prime — `users.fcm_token` ne porte qu'un seul
 * terminal et vaut souvent INDEFINI. Repli historique quand le compte n'a
 * aucun appareil enregistré, comme pushDeviceRegistry.loadLegacyToken.
 *
 * @param {Array<{alanyaID:number, fcm_token:string|null}>} users
 * @param {Set<number>} optedOut
 * @param {Map<number, string[]>} devicesByUser
 * @returns {string[]} jetons dédoublonnés
 */
/**
 * Jetons à notifier pour un lot, groupés par locale normalisée.
 *
 * @param {Array<{alanyaID:number, fcm_token:string|null}>} users
 * @param {Set<number>} optedOut
 * @param {Map<number, Array<{token:string, locale:string|null}>>} devicesByUser
 * @returns {Map<string, string[]>}
 */
function selectPushTokensByLocale(users, optedOut, devicesByUser) {
  const byLocale = new Map();
  const seen = new Set();

  function addToken(locale, tok) {
    if (!tok || seen.has(tok)) return;
    seen.add(tok);
    const loc = normalizeLocale(locale);
    if (!byLocale.has(loc)) byLocale.set(loc, []);
    byLocale.get(loc).push(tok);
  }

  for (const u of users) {
    const id = Number(u.alanyaID);
    if (optedOut.has(id)) continue;

    const registered = devicesByUser.get(id);
    if (registered && registered.length) {
      for (const d of registered) {
        addToken(d.locale, d.token);
      }
    } else if (u.fcm_token && u.fcm_token !== 'INDEFINI') {
      addToken('fr', u.fcm_token);
    }
  }
  return byLocale;
}

/** @deprecated Tests / compat — liste plate sans locale. */
function selectPushTokens(users, optedOut, devicesByUser) {
  const tokens = [];
  for (const list of selectPushTokensByLocale(users, optedOut, devicesByUser).values()) {
    tokens.push(...list);
  }
  return tokens;
}

async function sendBroadcastPushBatch({ broadcastId, idFrom, idTo }) {
  const [bRows] = await pool.execute('SELECT * FROM broadcast WHERE id = ?', [broadcastId]);
  if (!bRows.length) return;
  const b = bRows[0];
  if (!['queued', 'running', 'partial_failed'].includes(b.status) && b.status !== 'completed') return;

  const criteria = typeof b.criteria === 'string' ? JSON.parse(b.criteria) : b.criteria;
  const { whereFragment, params } = compileToSql(criteria, { sentAt: b.sent_at });

  const [users] = await pool.execute(
    `SELECT u.alanyaID, u.fcm_token FROM users u
     LEFT JOIN user_presence up ON up.alanyaID = u.alanyaID
     WHERE ${whereFragment}
       AND u.alanyaID >= ? AND u.alanyaID <= ?
       AND u.exclus = 0`,
    [...params, idFrom, idTo],
  );

  if (!users.length) {
    await markPushJobDone(broadcastId);
    return;
  }

  // Deux requêtes pour tout le lot, et non deux par destinataire : c'est
  // exactement le motif séquentiel qu'on a écarté de notifyNewMessage.
  const ids = users.map((u) => Number(u.alanyaID));
  const [optedOut, devicesByUser] = await Promise.all([
    loadBroadcastOptOut(ids),
    loadPushTokensForBatch(ids),
  ]);

  const tokensByLocale = selectPushTokensByLocale(users, optedOut, devicesByUser);

  if (tokensByLocale.size && admin.apps.length) {
    for (const [locale, tokens] of tokensByLocale) {
      const localizedBody = pickLocalized(b, locale, 'content');
      const body = localizedBody
        ? String(localizedBody).slice(0, 120)
        : defaultBroadcastPushBody(b.kind, locale);
      const data = stringifyData({
        schemaVersion: '2',
        eventId: generateEventId(),
        type: 'broadcast',
        broadcastId: String(broadcastId),
        senderId: String(b.sender_id),
        kind: String(Number(b.kind) || 0),
        title: 'AlanyaBox',
        body,
      });
      for (let i = 0; i < tokens.length; i += PUSH_BATCH) {
        const slice = tokens.slice(i, i + PUSH_BATCH);
        try {
          await admin.messaging().sendEachForMulticast({
            tokens: slice,
            data,
            android: { priority: 'high' },
            apns: { payload: { aps: { 'content-available': 1 } } },
          });
        } catch (e) {
          console.warn('[Broadcast] push batch:', e.message);
        }
      }
    }
  }

  await markPushJobDone(broadcastId);
}

async function markPushJobDone(broadcastId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(
      `UPDATE broadcast SET push_jobs_done = push_jobs_done + 1,
        status = CASE WHEN status = 'queued' THEN 'running' ELSE status END
       WHERE id = ?`,
      [broadcastId],
    );
    const [[row]] = await conn.execute(
      'SELECT push_jobs_total, push_jobs_done, push_failed_jobs, status FROM broadcast WHERE id = ? FOR UPDATE',
      [broadcastId],
    );
    const terminal = row.push_jobs_done + row.push_failed_jobs >= row.push_jobs_total && row.push_jobs_total > 0;
    if (terminal) {
      const newStatus = row.push_failed_jobs > 0 ? 'partial_failed' : 'completed';
      await conn.execute(
        `UPDATE broadcast SET status = ?, push_completed_at = NOW() WHERE id = ?`,
        [newStatus, broadcastId],
      );
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

async function markPushJobFailed(broadcastId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute(
      `UPDATE broadcast SET push_failed_jobs = push_failed_jobs + 1,
        status = CASE WHEN status = 'queued' THEN 'running' ELSE status END
       WHERE id = ?`,
      [broadcastId],
    );
    const [[row]] = await conn.execute(
      'SELECT push_jobs_total, push_jobs_done, push_failed_jobs FROM broadcast WHERE id = ? FOR UPDATE',
      [broadcastId],
    );
    if (row.push_jobs_done + row.push_failed_jobs >= row.push_jobs_total && row.push_jobs_total > 0) {
      const newStatus = row.push_failed_jobs > 0 ? 'partial_failed' : 'completed';
      await conn.execute(
        `UPDATE broadcast SET status = ?, push_completed_at = NOW() WHERE id = ?`,
        [newStatus, broadcastId],
      );
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

/**
 * Écrit les traductions d'un contenu officiel dans sa table `*_i18n`.
 *
 * Sans effet si aucune traduction n'est fournie, ou si la table n'existe pas
 * encore (migration 053 non appliquée) : le contenu reste alors lisible via
 * les colonnes héritées, toujours écrites en parallèle. C'est ce qui permet de
 * déployer le code avant la migration, et de revenir en arrière après.
 */
async function writeContentI18n(conn, entity, entityId, translations) {
  if (!translations || !entityId) return;

  const spec = {
    broadcast: { table: 'broadcast_i18n', key: 'broadcast_id', col: 'content' },
    statut: { table: 'statut_i18n', key: 'statut_id', col: 'text' },
  }[entity];
  if (!spec) return;

  const rows = SUPPORTED_CONTENT_LOCALES
    .map((loc) => [loc, translations[loc]])
    .filter(([, v]) => v != null && String(v).trim() !== '');
  if (rows.length === 0) return;

  try {
    for (const [loc, value] of rows) {
      await conn.execute(
        `INSERT INTO ${spec.table} (${spec.key}, locale, ${spec.col})
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE ${spec.col} = VALUES(${spec.col})`,
        [entityId, loc, String(value)],
      );
    }
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  }
}

async function resolveMaterializeLocale(alanyaID, hint) {
  if (hint) return normalizeLocale(hint);
  try {
    const [rows] = await pool.execute(
      `SELECT locale FROM user_push_devices
       WHERE alanyaID = ? AND locale IS NOT NULL AND locale <> ''
       ORDER BY lastHeartbeatAt DESC LIMIT 1`,
      [alanyaID],
    );
    if (rows.length) return normalizeLocale(rows[0].locale);
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  }

  // Repli sur la préférence applicative : un utilisateur qui a coupé les
  // notifications n'a aucune ligne dans `user_push_devices`, et recevait donc
  // ses annonces en français quelle que soit la langue choisie dans l'app.
  try {
    const [rows] = await pool.execute(
      'SELECT locale FROM user_settings WHERE alanyaID = ? LIMIT 1',
      [alanyaID],
    );
    if (rows.length && rows[0].locale) return normalizeLocale(rows[0].locale);
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  }

  return 'fr';
}

async function materializeForUser(alanyaID, { locale: localeHint } = {}) {
  // Chemin chaud : `GET /api/conversations` est appelé à chaque ouverture de
  // l'application. Tant que le filigrane a rattrapé la dernière diffusion
  // connue — la quasi-totalité des appels — on sort sans transaction et sans
  // verrou. Le `FOR UPDATE OF u` plus bas pose un verrou exclusif sur la
  // ligne `users` (et seulement elle : `is_online`/`last_seen` vivent
  // désormais dans `user_presence`, hors de portée de ce verrou — audit
  // scalabilité, fractionnement par colonnes).
  if (!maxBroadcastId) return;

  let watermark;
  try {
    const [[head]] = await pool.execute(
      'SELECT last_broadcast_id FROM users WHERE alanyaID = ?',
      [alanyaID],
    );
    if (!head) return;
    watermark = Number(head.last_broadcast_id) || 0;
  } catch (e) {
    if (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR') return;
    throw e;
  }
  if (watermark >= maxBroadcastId) return;

  const locale = await resolveMaterializeLocale(alanyaID, localeHint);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // is_online/last_seen vivent dans user_presence (audit scalabilité,
    // fractionnement par colonnes). `FOR UPDATE OF u` restreint le verrou
    // exclusif à la ligne `users` — sans lui, le LEFT JOIN verrouillerait
    // aussi `user_presence` et recréerait la contention avec `syncPresence`
    // que cette extraction visait justement à éliminer.
    const [[userRow]] = await conn.execute(
      `SELECT u.alanyaID, u.idPays, u.idVille, u.genre, u.age, u.account_type, u.verification_status,
              u.created_at, up.last_seen AS last_seen, u.verified_until, u.last_broadcast_id, u.app_store
       FROM users u
       LEFT JOIN user_presence up ON up.alanyaID = u.alanyaID
       WHERE u.alanyaID = ? FOR UPDATE OF u`,
      [alanyaID],
    );
    if (!userRow) {
      await conn.commit();
      return;
    }

    // Relu sous verrou : une requête concurrente a pu matérialiser entre-temps.
    let lastId = Number(userRow.last_broadcast_id) || 0;
    const maxId = maxBroadcastId ?? lastId;

    const [pending] = await conn.execute(
      `SELECT * FROM broadcast
       WHERE id > ? AND id <= ? AND status IN ('queued','running','completed','partial_failed')
       ORDER BY id ASC
       LIMIT 50`,
      [lastId, maxId],
    );

    // Traductions des diffusions à matérialiser, en une seule requête pour le
    // lot : `materializeForUser` est sur le chemin chaud de
    // `GET /api/conversations`, une requête par diffusion n'y aurait pas sa
    // place. Vide tant que la migration 053 n'est pas passée — le repli sur
    // `broadcast.content` / `content_en` prend alors le relais.
    const i18nByBroadcast = new Map();
    if (pending.length) {
      try {
        const ids = pending.map((b) => b.id);
        const [i18nRows] = await conn.query(
          'SELECT broadcast_id, locale, content FROM broadcast_i18n WHERE broadcast_id IN (?)',
          [ids],
        );
        for (const r of i18nRows) {
          const list = i18nByBroadcast.get(r.broadcast_id) || [];
          list.push(r);
          i18nByBroadcast.set(r.broadcast_id, list);
        }
      } catch (e) {
        if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
      }
    }

    for (const b of pending) {
      const criteria = typeof b.criteria === 'string' ? JSON.parse(b.criteria) : b.criteria;
      const match = evaluateInMemory(userRow, criteria, { sentAt: b.sent_at });
      if (match) {
        // kind=1 : statut déjà inséré à la publication (broadcast.statut_id).
        // Ne pas créer de message privé — il apparaît dans la bande Statuts.
        if (Number(b.kind) !== 1) {
          const [del] = await conn.execute(
            `INSERT IGNORE INTO broadcast_delivery (broadcast_id, alanyaID)
             VALUES (?, ?)`,
            [b.id, alanyaID],
          );
          if (del.affectedRows === 1) {
            const conversID = await ensureDirectConversation(conn, b.sender_id, alanyaID);
            const clientMsgId = `broadcast:${b.id}:${alanyaID}`;
            // Table normalisée d'abord, colonnes héritées ensuite : c'est ce
            // qui rend le déploiement réversible tant que la double écriture
            // dure.
            const msgContent =
              resolveI18n(i18nByBroadcast.get(b.id), locale) ??
              pickLocalized(b, locale, 'content');
            const [msgIns] = await conn.execute(
              `INSERT INTO message
                (senderID, conversationID, content, type, status, sendAt, clientID, mediaUrl)
               VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
              [
                b.sender_id,
                conversID,
                msgContent,
                b.type,
                b.sent_at,
                clientMsgId,
                b.media_url,
              ],
            );
            const msgID = msgIns.insertId;
            await conn.execute(
              `UPDATE conversation
               SET lastMessage = ?, lastMessageAt = ?, lastMessageSenderID = ?,
                   lastMessageType = ?, lastMessageStatus = 1, message_count = message_count + 1
               WHERE conversID = ?`,
              [
                resolveLastMessagePreview({ content: msgContent, type: b.type }),
                b.sent_at,
                b.sender_id,
                b.type,
                conversID,
              ],
            );
            await conn.execute(
              'UPDATE conv_participants SET unreadCount = unreadCount + 1 WHERE conversID = ? AND alanyaID = ?',
              [conversID, alanyaID],
            );
            await conn.execute(
              `UPDATE broadcast_delivery SET conversID = ?, msgID = ?, delivered_at = NOW()
               WHERE broadcast_id = ? AND alanyaID = ?`,
              [conversID, msgID, b.id, alanyaID],
            );
          }
        }
      }
      lastId = b.id;
    }

    if (lastId > Number(userRow.last_broadcast_id)) {
      await conn.execute('UPDATE users SET last_broadcast_id = ? WHERE alanyaID = ?', [lastId, alanyaID]);
    }
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
  } finally {
    conn.release();
  }
}

async function ensureDirectConversation(conn, senderId, recipientId) {
  const lookup = buildDirectConversationLookup({ meId: recipientId, peerId: senderId });
  const [existing] = await conn.execute(lookup.sql, lookup.params);
  if (existing.length) return existing[0].conversID;

  const [result] = await conn.execute(
    'INSERT INTO conversation (isGroup, lastMessageAt) VALUES (0, NOW())',
  );
  const conversID = result.insertId;
  await conn.execute(
    'INSERT INTO conv_participants (conversID, alanyaID) VALUES (?, ?), (?, ?)',
    [conversID, recipientId, conversID, senderId],
  );
  return conversID;
}

async function runNightlyDeliveryMaintenance() {
  const [rows] = await pool.execute(
    `SELECT b.id, b.estimate,
            (SELECT COUNT(*) FROM broadcast_delivery d WHERE d.broadcast_id = b.id AND d.delivered_at IS NOT NULL) AS delivered
     FROM broadcast b
     WHERE b.status IN ('completed','partial_failed')`,
  );
  for (const r of rows) {
    await pool.execute(
      `UPDATE broadcast SET delivered_count = ?, delivered_count_refreshed_at = NOW() WHERE id = ?`,
      [Number(r.delivered), r.id],
    );
  }
  const [res] = await pool.execute(
    `DELETE FROM broadcast_delivery
     WHERE delivered_at IS NOT NULL
       AND delivered_at < DATE_SUB(NOW(), INTERVAL 90 DAY)`,
  );
  // Renvoyé au registre des purges, qui le journalise : sans retour, chaque
  // passage apparaissait réussi sans dire ce qu'il avait supprimé.
  return { compteurs: rows.length, accuses: res.affectedRows || 0 };
}

function mapBroadcastRow(row) {
  const criteria = typeof row.criteria === 'string' ? JSON.parse(row.criteria) : row.criteria;
  const total = Number(row.push_jobs_total) || 0;
  const done = Number(row.push_jobs_done) + Number(row.push_failed_jobs);
  const pushProgress = total > 0 ? Math.round((done / total) * 100) : 0;
  return {
    id: row.id,
    senderId: row.sender_id,
    createdBy: row.created_by,
    kind: row.kind,
    content: row.content,
    contentEn: row.content_en ?? null,
    type: row.type,
    mediaUrl: row.media_url,
    backgroundColor: row.background_color,
    criteria,
    estimate: row.estimate,
    clientId: row.client_id,
    status: row.status,
    pushJobsTotal: total,
    pushJobsDone: Number(row.push_jobs_done),
    pushFailedJobs: Number(row.push_failed_jobs),
    pushProgress,
    pushStatus: row.status,
    pushCompletedAt: row.push_completed_at,
    deliveredCount: Number(row.delivered_count),
    deliveredCountRefreshedAt: row.delivered_count_refreshed_at,
    statutId: row.statut_id,
    sentAt: row.sent_at,
    senderName: row.sender_nom || null,
    openRate: row.estimate > 0 ? Number(row.delivered_count) / row.estimate : 0,
  };
}

module.exports = {
  initBroadcastCache,
  writeContentI18n,
  findBroadcastByClientId,
  estimateAudience,
  publishBroadcast,
  prepareBroadcast,
  sendBroadcastPushBatch,
  materializeForUser,
  markPushJobDone,
  markPushJobFailed,
  runNightlyDeliveryMaintenance,
  mapBroadcastRow,
  loadBroadcastOptOut,
  loadPushTokensForBatch,
  selectPushTokens,
  selectPushTokensByLocale,
  resolveMaterializeLocale,
  ensureDirectConversation,
};
