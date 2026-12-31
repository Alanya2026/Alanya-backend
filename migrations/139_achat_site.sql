-- Achat sur alanyabox.com, lié au compte par l'ID AlanyaBox (31/12/2026, lot 3).
--
-- Un achat du site est un paiement comme les autres (`payment`, purpose 4) :
-- il se règle par settlePayment, et la période d'abonnement va au compte dont
-- l'ID a été saisi — celui de l'acheteur ou celui d'un proche. Aucun code
-- n'est émis ni saisi.
--
-- `payment.provider_token` : le jeton que le fournisseur remet à la création
-- du paiement et qu'il renvoie dans sa notification (CinetPay : notify_token).
-- Une notification dont le jeton diffère est refusée.
--
-- `site_purchase` : ce qui est propre au site.
--  - public_ref : la référence montrée à l'acheteur, dans l'adresse de la page
--    de retour ; 90 bits tirés au hasard, elle ne se devine pas. C'est aussi
--    l'identifiant de la transaction chez le fournisseur.
--  - receipt_email : l'adresse du reçu, facultative.
--  - provider_txn, checkout_url : l'identifiant et la page de paiement du
--    fournisseur, pour le support et pour reprendre un paiement interrompu.
--  - last_check_at : dernière demande de statut au fournisseur faite depuis la
--    page de retour (une toutes les 15 secondes au plus).
--
-- Après la 138. Réexécutable. Le code fonctionne sans elle tant que l'achat
-- reste fermé : seules les nouvelles routes du site lisent ces colonnes.
-- Retour arrière :
--   DROP TABLE site_purchase;
--   ALTER TABLE payment DROP COLUMN provider_token;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment' AND COLUMN_NAME = 'provider_token');
SET @sql := IF(@col = 0,
  'ALTER TABLE payment
     ADD COLUMN provider_token VARCHAR(255) NULL
       COMMENT ''Jeton remis par le fournisseur, renvoyé dans sa notification''
       AFTER provider_ref',
  'SELECT 1');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

ALTER TABLE payment
  MODIFY purpose TINYINT NOT NULL DEFAULT 0
    COMMENT '0=souscription 1=renouvellement 2=renouvellement auto 3=numero Alanya 4=achat sur le site';

CREATE TABLE IF NOT EXISTS site_purchase (
  payment_id      BIGINT       NOT NULL,
  public_ref      CHAR(20)     NOT NULL COMMENT 'Référence montrée à l''acheteur et transmise au fournisseur',
  receipt_email   VARCHAR(254) NULL     COMMENT 'Adresse du reçu, facultative',
  provider_txn    VARCHAR(120) NULL     COMMENT 'Identifiant de la transaction chez le fournisseur',
  checkout_url    VARCHAR(500) NULL     COMMENT 'Page de paiement du fournisseur',
  last_check_at   DATETIME     NULL     COMMENT 'Dernière demande de statut depuis la page de retour',
  receipt_sent_at DATETIME     NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (payment_id),
  UNIQUE KEY uq_site_purchase_ref (public_ref),
  CONSTRAINT fk_site_purchase_payment FOREIGN KEY (payment_id)
    REFERENCES payment(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
