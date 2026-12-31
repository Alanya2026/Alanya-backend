-- AlanyaBox : le compte officiel et les bios par défaut prennent le nouveau nom (31/12/2026).
--
-- L'application s'appelle désormais AlanyaBox. Deux textes enregistrés en base
-- portent encore l'ancien nom :
--  - le nom du compte officiel, créé « Alanya » par createOfficialAccount et
--    que le back-office ne permet pas de modifier (identité imposée) ;
--  - la bio que l'application enregistre d'office à l'inscription
--    (profileBioDefault, en français, anglais ou chinois). Seules les bios
--    restées identiques au texte par défaut changent, jamais un texte écrit
--    par quelqu'un.
-- Le pseudo du compte officiel (`alanya`) est un identifiant : il ne change pas.
--
-- Après la 134. Réexécutable : au second passage, les WHERE ne trouvent plus rien.
-- Le code tourne sans elle ; le compte officiel s'affiche alors « Alanya ».
-- Retour arrière : les mêmes UPDATE en sens inverse.

UPDATE users SET nom = 'AlanyaBox' WHERE account_type = 2 AND nom = 'Alanya';

UPDATE users SET bio = 'Salut, je suis sur AlanyaBox' WHERE bio = 'Salut, je suis sur Alanya';
UPDATE users SET bio = 'Hi, I''m on AlanyaBox' WHERE bio = 'Hi, I''m on Alanya';
UPDATE users SET bio = '你好，我在用 AlanyaBox' WHERE bio = '你好，我在用 Alanya';
