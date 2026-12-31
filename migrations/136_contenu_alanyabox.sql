-- AlanyaBox : le contenu saisi depuis le back-office prend le nouveau nom (31/12/2026).
--
-- Après la 135 (compte officiel, bios). Restaient en base : le pack de stickers
-- maison et son sticker « Bienvenue sur Alanya », les blocs du message
-- d'accueil (texte et bouton « Visitez Alanya »), le statut d'accueil et le
-- libellé du numéro réservé du compte officiel.
--
-- Le motif ne remplace que le mot « Alanya » isolé, à la casse près :
-- « AlanyaBox » déjà écrit, le code `alanya` du pack, les chemins de stockage
-- et les liens (« …/wiki/Alanya ») ne bougent pas. Il est écrit en toutes
-- lettres dans chaque appel : une variable @ aurait la collation de la
-- connexion, qui peut différer de celle des colonnes.
-- Le bouton « Visitez Alanya » ouvrait la page Wikipédia de la ville turque :
-- il mène désormais au site, https://alanyabox.com/.
--
-- Laissés tels quels, parce que c'est de l'histoire : les messages déjà remis
-- (accueil, diffusions), la diffusion n° 10 (envoyée le 09/10/2026) et les
-- statuts expirés.
--
-- Réexécutable : au second passage, les WHERE ne trouvent plus rien.
-- Retour arrière : les mêmes REGEXP_REPLACE en sens inverse (AlanyaBox → Alanya)
-- et l'ancien lien du bouton (https://fr.wikipedia.org/wiki/Alanya).

-- ── Stickers ────────────────────────────────────────────────────────────
UPDATE sticker_pack
   SET name_i18n = CAST(REGEXP_REPLACE(CAST(name_i18n AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c') AS JSON),
       description_i18n = CAST(REGEXP_REPLACE(CAST(description_i18n AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c') AS JSON)
 WHERE REGEXP_LIKE(CAST(name_i18n AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c')
    OR REGEXP_LIKE(CAST(description_i18n AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');

UPDATE sticker
   SET name_i18n = CAST(REGEXP_REPLACE(CAST(name_i18n AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c') AS JSON)
 WHERE REGEXP_LIKE(CAST(name_i18n AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');

-- ── Message d'accueil ───────────────────────────────────────────────────
UPDATE welcome_block
   SET content_fr = REGEXP_REPLACE(content_fr, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c'),
       content_en = REGEXP_REPLACE(content_en, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c'),
       cta_json = CAST(REGEXP_REPLACE(CAST(cta_json AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c') AS JSON)
 WHERE REGEXP_LIKE(content_fr, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c')
    OR REGEXP_LIKE(content_en, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c')
    OR REGEXP_LIKE(CAST(cta_json AS CHAR), '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');

UPDATE welcome_block
   SET cta_json = JSON_REPLACE(cta_json, '$.buttons[0].target', 'https://alanyabox.com/')
 WHERE JSON_UNQUOTE(JSON_EXTRACT(cta_json, '$.buttons[0].target')) = 'https://fr.wikipedia.org/wiki/Alanya';

UPDATE welcome_block_i18n
   SET value = REGEXP_REPLACE(value, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c')
 WHERE REGEXP_LIKE(value, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');

-- ── Statut d'accueil (modèle des prochains statuts) ─────────────────────
UPDATE welcome_status_config
   SET text_fr = REGEXP_REPLACE(text_fr, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c'),
       text_en = REGEXP_REPLACE(text_en, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c')
 WHERE REGEXP_LIKE(text_fr, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c')
    OR REGEXP_LIKE(text_en, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');

UPDATE welcome_status_config_i18n
   SET text = REGEXP_REPLACE(text, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c')
 WHERE REGEXP_LIKE(text, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');

UPDATE welcome_status_block_i18n
   SET text = REGEXP_REPLACE(text, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c')
 WHERE REGEXP_LIKE(text, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');

-- ── Libellé admin du numéro réservé du compte officiel ──────────────────
UPDATE reserved_alanya_phone
   SET label = REGEXP_REPLACE(label, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'AlanyaBox', 1, 0, 'c')
 WHERE REGEXP_LIKE(label, '(?<![A-Za-z0-9_/-])Alanya(?![A-Za-z0-9_-])', 'c');
