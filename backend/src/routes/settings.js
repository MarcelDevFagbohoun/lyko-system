'use strict';

const { Router } = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs/promises');
const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { requireAuth, requireRole } = require('../middleware/auth');
const { updateSettingsSchema } = require('../validators/settings');
const { assertUploadType, randomFileName, toProtectedFileUrl } = require('../utils/uploads');
const { ROLE_TITLE_PRESETS, resolveRoleLabels } = require('../constants/roles');
const { encryptSecret } = require('../utils/encryption');
const { assertCanActivate } = require('../services/platformFeatureGates');
const logger = require('../utils/logger');
const { parseActivities } = require('../utils/activities');
const { DEFAULT_CONTRACT_TEMPLATE, CONTRACT_TEMPLATE_PLACEHOLDERS } = require('../services/leaseContractTemplate');

const router = Router();
// Réglages de l'entreprise : réservés au DG (au même titre que la gestion des employés).
router.use(requireAuth, requireRole('dg'));

const UPLOADS_ROOT = path.join(__dirname, '../../uploads');
const EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!EXT_BY_MIME[file.mimetype]) {
      return cb(new ApiError(400, 'Formats acceptés : PNG, JPEG, WEBP (2 Mo max)'));
    }
    cb(null, true);
  },
});

function toPublicSettings(tenant) {
  return {
    // Activités affichées dans l'en-tête des documents (contrats, états des lieux, quittances...).
    activities: parseActivities(tenant.activities),
    stampUrl: tenant.stamp_path ? toProtectedFileUrl(tenant.stamp_path) : null,
    // Nom des 3 postes chez cette entreprise (Réglages) — menu déroulant
    // fermé, voir constants/roles.js. Affiché partout, y compris à la
    // connexion employé (voir GET /api/auth/role-titles, public).
    roleTitles: resolveRoleLabels(tenant),
    roleTitlePresets: ROLE_TITLE_PRESETS,
    // Envoi d'argent (FedaPay) : la clé secrète n'est JAMAIS renvoyée, seulement son existence.
    fedapayEnabled: !!tenant.fedapay_enabled,
    fedapaySandbox: !!tenant.fedapay_sandbox,
    fedapayCollectEnabled: !!tenant.fedapay_collect_enabled,
    fedapayWebhookConfigured: !!tenant.fedapay_webhook_secret_enc,
    fedapayConfigured: !!tenant.fedapay_secret_key_enc,
    paymentsPerOrderLimit: Number(tenant.payments_per_order_limit ?? 0),
    paymentsDailyLimit: Number(tenant.payments_daily_limit ?? 0),
    // Convention de paiement du loyer par défaut (avance/terme échu) —
    // pré-remplit chaque nouveau bail, voir constants/rentTiming.js.
    defaultRentTiming: tenant.default_rent_timing,
    // Prorata d'entrée par défaut (étape 42) — pré-remplit chaque nouveau bail,
    // voir services/rentTracking.js `computeEntryProrata`.
    defaultEntryProration: tenant.default_entry_proration,
    // Cautions supplémentaires (étape 43) — désactivées par défaut, chaque entreprise choisit
    // indépendamment SBEE/SONEB/peinture (voir constants/leaseDeposits.js).
    depositSbeeEnabled: !!tenant.deposit_sbee_enabled,
    depositSonebEnabled: !!tenant.deposit_soneb_enabled,
    depositPeintureEnabled: !!tenant.deposit_peinture_enabled,
    // Module Charges (SONEB/SBEE) : activable selon le besoin de l'entreprise.
    chargesEnabled: tenant.charges_enabled === undefined ? true : !!tenant.charges_enabled,
    // Tampon « PAYÉ » sur le reçu de charges (demande utilisateur, 2026-11-11) : ce reçu n'est rattaché
    // à aucun employé précis (toujours le cachet de l'entreprise), donc un seul réglage pour tout le
    // cabinet — contrairement à la quittance/au reçu d'entrée, réglables employé par employé (voir
    // `showPaidStamp` sur /api/auth/me). Par défaut activé.
    showPaidStampCharges: tenant.show_paid_stamp_charges === undefined ? true : !!tenant.show_paid_stamp_charges,
    // Charges locatives, étape 2 : le jour où l'on saisit les factures de la régie et le jour de
    // relevé des décompteurs (`0` = le dernier jour du mois). Les deux pilotent les rappels
    // quotidiens (`jobs/utilityMeterCycleJob.js`).
    utilityInvoiceDay: Number(tenant.utility_invoice_day ?? 25),
    utilityReadingDay: Number(tenant.utility_reading_day ?? 0),
    // Réglages comptables à effet sur les soldes, valables avec ou sans comptabilité avancée.
    utilityPassThroughPercent: Number(tenant.gl_utility_passthrough_percent ?? 100),
    commissionTiming: tenant.gl_commission_timing ?? 'encaissement',
    expenseAlertThreshold: tenant.gl_expense_alert_threshold != null ? Number(tenant.gl_expense_alert_threshold) : null,
    // Texte des articles du contrat de bail (demande utilisateur, 2026-11-05) — `null` = pas encore
    // personnalisé, le modèle par défaut (`defaultLeaseContractTemplate`) est alors utilisé pour le
    // rendu réel ET comme point de départ si l'entreprise veut l'adapter plutôt que repartir de zéro.
    leaseContractTemplate: tenant.lease_contract_template,
    defaultLeaseContractTemplate: DEFAULT_CONTRACT_TEMPLATE,
    leaseContractTemplatePlaceholders: CONTRACT_TEMPLATE_PLACEHOLDERS,
    // En-tête vierge du PDF du contrat de bail (demande utilisateur, 2026-11-06) — impression sur
    // papier à en-tête déjà pré-imprimé par l'entreprise (potentiellement plusieurs logos).
    contractBlankLetterhead: Boolean(tenant.contract_blank_letterhead),
  };
}

router.get('/', async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM tenants WHERE id = :id LIMIT 1', {
      id: req.user.tenantId,
    });
    if (!rows[0]) throw new ApiError(404, 'Entreprise introuvable');
    res.json({ settings: toPublicSettings(rows[0]) });
  } catch (err) {
    next(err);
  }
});

router.patch(
  '/',
  upload.fields([
    { name: 'stamp', maxCount: 1 },
  ]),
  async (req, res, next) => {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return next(new ApiError(400, 'Formulaire invalide', parsed.error.flatten().fieldErrors));
    }
    const data = parsed.data;

    // Corrigé (revue indépendante du 2026-11-04) : l'activation de FedaPay (envoi/encaissement)
    // lisait l'état courant du tenant sans verrou avant de vérifier le gate plateforme
    // (`assertCanActivate`) — deux requêtes d'activation concurrentes pouvaient chacune lire
    // `alreadyOn = false` et passer le contrôle ensemble. On verrouille la ligne `tenants` pour toute
    // la durée de cette mise à jour (lecture ET écriture), même si l'essentiel des champs ici n'ont
    // rien à voir avec FedaPay — c'est la seule ligne concernée, donc aucun coût de contention réel.
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [[lockedTenant]] = await conn.query('SELECT * FROM tenants WHERE id = :id FOR UPDATE', { id: req.user.tenantId });
      if (!lockedTenant) throw new ApiError(404, 'Entreprise introuvable');

      const fields = [];
      const params = { id: req.user.tenantId };

      if (data.activities !== undefined) {
        fields.push('activities = :activities');
        params.activities = data.activities.length > 0 ? JSON.stringify(data.activities) : null;
      }
      if (data.dgTitle !== undefined) {
        fields.push('dg_title = :dgTitle');
        params.dgTitle = data.dgTitle;
      }
      if (data.comptableTitle !== undefined) {
        fields.push('comptable_title = :comptableTitle');
        params.comptableTitle = data.comptableTitle;
      }
      if (data.agentTitle !== undefined) {
        fields.push('agent_title = :agentTitle');
        params.agentTitle = data.agentTitle;
      }
      if (data.fedapaySandbox !== undefined) {
        fields.push('fedapay_sandbox = :fedapaySandbox');
        params.fedapaySandbox = data.fedapaySandbox;
      }
      if (data.fedapaySecretKey) {
        fields.push('fedapay_secret_key_enc = :fedapaySecretKeyEnc');
        params.fedapaySecretKeyEnc = encryptSecret(data.fedapaySecretKey);
      }
      if (data.paymentsPerOrderLimit !== undefined) {
        fields.push('payments_per_order_limit = :paymentsPerOrderLimit');
        params.paymentsPerOrderLimit = data.paymentsPerOrderLimit;
      }
      if (data.paymentsDailyLimit !== undefined) {
        fields.push('payments_daily_limit = :paymentsDailyLimit');
        params.paymentsDailyLimit = data.paymentsDailyLimit;
      }
      if (data.fedapayWebhookSecret) {
        fields.push('fedapay_webhook_secret_enc = :fedapayWebhookSecretEnc');
        params.fedapayWebhookSecretEnc = encryptSecret(data.fedapayWebhookSecret);
      }
      if (data.fedapayCollectEnabled !== undefined) {
        if (data.fedapayCollectEnabled) {
          if (!(data.fedapaySecretKey || lockedTenant.fedapay_secret_key_enc)) {
            throw new ApiError(400, "Renseignez la clé secrète FedaPay avant d'activer le paiement en ligne.");
          }
          await assertCanActivate('fedapay', !!lockedTenant.fedapay_collect_enabled, conn);
        }
        fields.push('fedapay_collect_enabled = :fedapayCollectEnabled');
        params.fedapayCollectEnabled = data.fedapayCollectEnabled;
      }
      if (data.fedapayEnabled !== undefined) {
        if (data.fedapayEnabled) {
          if (!(data.fedapaySecretKey || lockedTenant.fedapay_secret_key_enc)) {
            throw new ApiError(400, "Renseignez la clé secrète FedaPay avant d'activer les paiements sortants.");
          }
          await assertCanActivate('fedapay', !!lockedTenant.fedapay_enabled, conn);
        }
        fields.push('fedapay_enabled = :fedapayEnabled');
        params.fedapayEnabled = data.fedapayEnabled;
      }

      if (data.defaultRentTiming !== undefined) {
        fields.push('default_rent_timing = :defaultRentTiming');
        params.defaultRentTiming = data.defaultRentTiming;
      }

      if (data.chargesEnabled !== undefined) {
        fields.push('charges_enabled = :chargesEnabled');
        params.chargesEnabled = data.chargesEnabled ? 1 : 0;
      }

      if (data.showPaidStampCharges !== undefined) {
        fields.push('show_paid_stamp_charges = :showPaidStampCharges');
        params.showPaidStampCharges = data.showPaidStampCharges ? 1 : 0;
      }

      if (data.defaultEntryProration !== undefined) {
        fields.push('default_entry_proration = :defaultEntryProration');
        params.defaultEntryProration = data.defaultEntryProration;
      }

      if (data.depositSbeeEnabled !== undefined) {
        fields.push('deposit_sbee_enabled = :depositSbeeEnabled');
        params.depositSbeeEnabled = data.depositSbeeEnabled;
      }
      if (data.depositSonebEnabled !== undefined) {
        fields.push('deposit_soneb_enabled = :depositSonebEnabled');
        params.depositSonebEnabled = data.depositSonebEnabled;
      }
      if (data.depositPeintureEnabled !== undefined) {
        fields.push('deposit_peinture_enabled = :depositPeintureEnabled');
        params.depositPeintureEnabled = data.depositPeintureEnabled;
      }

      if (data.utilityInvoiceDay !== undefined) {
        fields.push('utility_invoice_day = :utilityInvoiceDay');
        params.utilityInvoiceDay = data.utilityInvoiceDay;
      }
      if (data.utilityReadingDay !== undefined) {
        fields.push('utility_reading_day = :utilityReadingDay');
        params.utilityReadingDay = data.utilityReadingDay;
      }

      if (data.utilityPassThroughPercent !== undefined) {
        fields.push('gl_utility_passthrough_percent = :utilityPassThroughPercent');
        params.utilityPassThroughPercent = data.utilityPassThroughPercent;
      }
      if (data.commissionTiming !== undefined) {
        fields.push('gl_commission_timing = :commissionTiming');
        params.commissionTiming = data.commissionTiming;
      }
      if (data.expenseAlertThreshold !== undefined) {
        fields.push('gl_expense_alert_threshold = :expenseAlertThreshold');
        params.expenseAlertThreshold = data.expenseAlertThreshold;
      }

      if (data.leaseContractTemplate !== undefined) {
        fields.push('lease_contract_template = :leaseContractTemplate');
        params.leaseContractTemplate = data.leaseContractTemplate;
      }

      if (data.contractBlankLetterhead !== undefined) {
        fields.push('contract_blank_letterhead = :contractBlankLetterhead');
        params.contractBlankLetterhead = data.contractBlankLetterhead ? 1 : 0;
      }

      const stampFile = req.files?.stamp?.[0];
      // Un nouveau fichier téléversé prévaut toujours sur une demande de suppression du même champ
      // dans la même requête.
      const removeStamp = data.removeStamp && !stampFile;

      // Chemin actuel : pour supprimer l'ancien fichier après remplacement
      // (les noms sont désormais aléatoires — étape 12 — donc non réutilisés).
      const oldPaths = [];
      if (stampFile || removeStamp) {
        const dir = path.join(UPLOADS_ROOT, `tenants/${req.user.tenantId}`);
        await fs.mkdir(dir, { recursive: true });
        if (lockedTenant.stamp_path) oldPaths.push(lockedTenant.stamp_path);
      }
      if (stampFile) {
        const ext = assertUploadType(stampFile, { label: 'Cachet' });
        const rel = `tenants/${req.user.tenantId}/${randomFileName('stamp', ext)}`;
        await fs.writeFile(path.join(UPLOADS_ROOT, rel), stampFile.buffer);
        fields.push('stamp_path = :stampPath');
        params.stampPath = rel;
      } else if (removeStamp) {
        fields.push('stamp_path = NULL');
      }

      if (fields.length > 0) {
        await conn.query(`UPDATE tenants SET ${fields.join(', ')} WHERE id = :id`, params);
      }
      await conn.commit();

      // Nettoyage des anciens fichiers remplacés (best-effort, hors chemin critique).
      await Promise.all(
        oldPaths.map((rel) => fs.unlink(path.join(UPLOADS_ROOT, rel)).catch(() => {})),
      );

      const [rows] = await pool.query('SELECT * FROM tenants WHERE id = :id LIMIT 1', {
        id: req.user.tenantId,
      });
      logger.info('Paramètres entreprise mis à jour', { tenantId: req.user.tenantId, by: req.user.id });
      res.json({ settings: toPublicSettings(rows[0]) });
    } catch (err) {
      await conn.rollback().catch(() => {});
      next(err);
    } finally {
      conn.release();
    }
  },
);

module.exports = router;
