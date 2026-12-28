-- Coffre-fort : un 8e dossier « Reçus », et les sous-dossiers conservés à
-- l'envoi (décisions du 28/12/2026).
--
--   - ce que l'on garde d'un envoi arrive dans « Reçus », et se range ensuite
--     où l'on veut ;
--   - un dossier envoyé avec ses sous-dossiers (des listes de lecture) arrive
--     tel quel : mêmes sous-dossiers, même ordre.
--
--   safebox_share.folder_count      sous-dossiers de l'envoi (0 : aucun)
--   safebox_share_item.folder_path  sous-dossier de l'élément : ["Gospel"] ;
--                                   NULL : directement dans le dossier envoyé
--   safebox_folder.share_id         l'envoi dont vient ce dossier gardé
--   safebox_file.share_id           pareil pour un fichier gardé seul
--
-- Après la 130. Réexécutable. Le code tourne sans elle : garder range alors
-- dans Albums ou selon le type, comme avant. Le type de `root` change EN
-- DERNIER : c'est lui que le code regarde pour savoir que tout est prêt.
-- Retour arrière : déplacer puis supprimer les dossiers « recus », remettre
-- les deux ENUM, retirer les quatre colonnes.

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_share' AND COLUMN_NAME = 'folder_count');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_share
    ADD COLUMN folder_count INT NOT NULL DEFAULT 0 COMMENT ''Lot : sous-dossiers conservés''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_share_item' AND COLUMN_NAME = 'folder_path');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_share_item
    ADD COLUMN folder_path JSON NULL COMMENT ''Noms des sous-dossiers, du plus haut au plus bas''',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_folder' AND COLUMN_NAME = 'share_id');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_folder
    ADD COLUMN share_id BIGINT NULL COMMENT ''Gardé depuis cet envoi'',
    ADD CONSTRAINT fk_safebox_folder_share FOREIGN KEY (share_id) REFERENCES safebox_share(id) ON DELETE SET NULL',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @a := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'safebox_file' AND COLUMN_NAME = 'share_id');
SET @sql := IF(@a = 0, 'ALTER TABLE safebox_file
    ADD COLUMN share_id BIGINT NULL COMMENT ''Gardé depuis cet envoi'',
    ADD CONSTRAINT fk_safebox_file_share FOREIGN KEY (share_id) REFERENCES safebox_share(id) ON DELETE SET NULL',
  'DO 0');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

ALTER TABLE safebox_folder
  MODIFY root ENUM('albums','videos','audios','documents','photos','partager','musique','recus') NOT NULL,
  MODIFY root_slot ENUM('albums','videos','audios','documents','photos','partager','musique','recus') NULL
    COMMENT 'Égal à root pour un dossier racine, NULL sinon : un seul par racine';
