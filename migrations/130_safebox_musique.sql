-- Coffre-fort : un 7e dossier « Musique » (lot 4, décisions du 22/12/2026).
--
--   - un dossier par défaut comme les autres, distinct d'Audios (Audios
--     garde les vocaux et les enregistrements des discussions) ;
--   - il n'accepte que des fichiers audio, mis à la main (pas de tri
--     automatique) ;
--   - il se joue comme une liste de lecture ; ses sous-dossiers sont des
--     listes de lecture.
-- Les fichiers gardent leur type « audios » : seule la racine est nouvelle.
-- Le dossier se crée à la première ouverture du coffre, comme les autres.
--
-- Après la 129. Réexécutable. Le code fonctionne avec ou sans elle : sans
-- elle, il n'y a simplement pas de dossier Musique. Retour arrière : vider
-- puis supprimer les dossiers « musique », puis remettre les deux ENUM.

ALTER TABLE safebox_folder
  MODIFY root ENUM('albums','videos','audios','documents','photos','partager','musique') NOT NULL,
  MODIFY root_slot ENUM('albums','videos','audios','documents','photos','partager','musique') NULL
    COMMENT 'Égal à root pour un dossier racine, NULL sinon : un seul par racine';
