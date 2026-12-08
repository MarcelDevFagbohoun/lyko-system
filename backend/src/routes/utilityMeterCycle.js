'use strict';

/**
 * Charges locatives, étape 2/5 : le cycle mensuel des compteurs gérés (spécification du 2026-12-07).
 *
 *   GET    /api/charges-cycle/:month                         → l'onglet « À faire » du mois, tous biens
 *   GET    /api/charges-cycle/:month/properties/:propertyId   → le mois d'un bien, compteur par compteur
 *   GET    /api/meters/:meterId/history                       → factures et relevés passés d'un compteur
 *   GET    /api/meters/:meterId/next-reading?month=AAAA-MM     → préremplissage du prochain relevé
 *   POST   /api/meters/:meterId/invoices                      → facture de la régie ou recharge
 *   PATCH  /api/meter-invoices/:invoiceId                     → corriger avant règlement
 *   POST   /api/meter-invoices/:invoiceId/pay                 → régler (crée la dépense du bien)
 *   DELETE /api/meter-invoices/:invoiceId                     → erreur de saisie seulement
 *   POST   /api/meters/:meterId/readings                      → relevé d'un décompteur (crée la facture locataire)
 *   DELETE /api/meter-readings/:readingId                     → erreur de saisie seulement
 *
 * Et la clôture du mois (étape 3), qui tranche l'écart entre avancé et récupéré :
 *   GET    /api/meters/:meterId/settlement/:month/preview     → ce que donnerait la clôture, sans rien écrire
 *   GET    /api/meters/:meterId/settlement/:month             → la clôture faite, avec le détail des parts
 *   POST   /api/meters/:meterId/settlement/:month             → clôturer
 *   DELETE /api/meters/:meterId/settlement/:month             → rouvrir
 *
 * Et le suivi des compteurs ENREGISTRÉS (étape 4), que le locataire paie lui-même à la régie :
 *   GET    /api/charges-checks/:month/properties/:propertyId  → les compteurs enregistrés d'un bien
 *   GET    /api/charges-checks/troubled                       → ceux en souffrance, tous biens
 *   GET    /api/meters/:meterId/checks                        → l'historique d'un compteur
 *   GET    /api/leases/:leaseId/meter-checks                  → l'historique d'un bail (sortie du locataire)
 *   POST   /api/meters/:meterId/checks                        → vérifier le mois (ou corriger)
 *   DELETE /api/meter-checks/:checkId                         → erreur de saisie seulement
 *
 * Et les écrans de suivi (étape 5) :
 *   GET    /api/charges-recap/:month                          → récapitulatif du mois, bien par bien
 *   GET    /api/charges-recap/:month/properties/:propertyId   → détail bien > unité > compteur + solde
 *   GET    /api/charges-recap/:month/export.pdf               → le récapitulatif en PDF
 *   GET    /api/charges-meters/:month/managed                 → tous les compteurs gérés du parc
 *   GET    /api/charges-meters/:month/registered              → tous les compteurs enregistrés
 *
 * Mêmes garde-fous que l'étape 1 : module activé, permission `charges` en lecture,
 * `charges_enregistrer` pour tout ce qui écrit, portefeuille de l'agent respecté.
 */

const { Router } = require('express');
const multer = require('multer');
const { ApiError } = require('../middleware/error');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { requireChargesEnabled } = require('../middleware/chargesModule');
const { resolvePropertyScope } = require('../services/scope');
const cycle = require('../services/utilityMeterCycle');
const settlement = require('../services/utilityMeterSettlement');
const checks = require('../services/utilityMeterChecks');
const recap = require('../services/utilityMeterRecap');
const { streamUtilityRecapPdf } = require('../services/pdf');
const { pool } = require('../config/db');
const {
  recordInvoiceSchema,
  updateInvoiceSchema,
  payInvoiceSchema,
  recordReadingSchema,
  deleteReadingSchema,
} = require('../validators/utilityMeterCycle');
const {
  previewSettlementSchema,
  validateSettlementSchema,
  reopenSettlementSchema,
} = require('../validators/utilityMeterSettlement');
const { recordCheckSchema } = require('../validators/utilityMeterChecks');
const logger = require('../utils/logger');

const router = Router();
router.use(requireAuth, requireChargesEnabled, requirePermission('charges'));
router.use((req, res, next) => (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? next() : requirePermission('charges_enregistrer')(req, res, next)));

// Une facture de régie est le plus souvent un PDF ; la photo d'un relevé, toujours une image.
const EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const makeUpload = (allowPdf, label) =>
  multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
      const ext = EXT_BY_MIME[file.mimetype];
      if (!ext || (!allowPdf && ext === 'pdf')) {
        return cb(new ApiError(400, `${label} : formats acceptés ${allowPdf ? 'PNG, JPEG, WEBP, PDF' : 'PNG, JPEG, WEBP'} (5 Mo max)`));
      }
      cb(null, true);
    },
  });
const uploadInvoice = makeUpload(true, 'Facture');
const uploadPhoto = makeUpload(false, 'Photo du compteur');

const intParam = (value, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ApiError(400, `${label} invalide`);
  return n;
};
const parse = (schema, body) => {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'Formulaire invalide', parsed.error.flatten().fieldErrors);
  return parsed.data;
};

// ── Lecture ──────────────────────────────────────────────────────────────

router.get('/charges-cycle/:month', async (req, res, next) => {
  try {
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await cycle.getMonthTodo(req.user.tenantId, scopeAgentId, req.params.month));
  } catch (err) { next(err); }
});

router.get('/charges-cycle/:month/properties/:propertyId', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await cycle.getPropertyMonth(req.user.tenantId, scopeAgentId, propertyId, req.params.month));
  } catch (err) { next(err); }
});

router.get('/meters/:meterId/history', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const scopeAgentId = await resolvePropertyScope(req.user);
    const limit = req.query.limit ? intParam(req.query.limit, 'Limite') : undefined;
    res.json(await cycle.getMeterHistory(req.user.tenantId, scopeAgentId, meterId, { limit }));
  } catch (err) { next(err); }
});

router.get('/meters/:meterId/next-reading', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await cycle.getReadingContext(req.user.tenantId, scopeAgentId, meterId, String(req.query.month || '')));
  } catch (err) { next(err); }
});

// ── Factures de la régie et recharges ────────────────────────────────────

router.post('/meters/:meterId/invoices', uploadInvoice.single('document'), async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const data = parse(recordInvoiceSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const invoice = await cycle.recordInvoice(req.user.tenantId, req.user.id, scopeAgentId, meterId, data, req.file);
    logger.info('Facture de régie enregistrée', {
      tenantId: req.user.tenantId, meterId, invoiceId: invoice.id, docType: invoice.docType, amount: invoice.amount, by: req.user.id,
    });
    res.status(201).json({ invoice });
  } catch (err) { next(err); }
});

router.patch('/meter-invoices/:invoiceId', async (req, res, next) => {
  try {
    const invoiceId = intParam(req.params.invoiceId, 'Identifiant de la facture');
    const data = parse(updateInvoiceSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const invoice = await cycle.updateInvoice(req.user.tenantId, scopeAgentId, invoiceId, data);
    logger.info('Facture de régie corrigée', { tenantId: req.user.tenantId, invoiceId, by: req.user.id });
    res.json({ invoice });
  } catch (err) { next(err); }
});

router.post('/meter-invoices/:invoiceId/pay', async (req, res, next) => {
  try {
    const invoiceId = intParam(req.params.invoiceId, 'Identifiant de la facture');
    const data = parse(payInvoiceSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const invoice = await cycle.payInvoice(req.user.tenantId, req.user.id, scopeAgentId, invoiceId, data);
    logger.info('Facture de régie réglée', {
      tenantId: req.user.tenantId, invoiceId, expenseId: invoice.expenseId, amount: invoice.amount, by: req.user.id,
    });
    res.json({ invoice });
  } catch (err) { next(err); }
});

router.delete('/meter-invoices/:invoiceId', async (req, res, next) => {
  try {
    const invoiceId = intParam(req.params.invoiceId, 'Identifiant de la facture');
    const scopeAgentId = await resolvePropertyScope(req.user);
    await cycle.deleteInvoice(req.user.tenantId, scopeAgentId, invoiceId);
    logger.info('Facture de régie supprimée', { tenantId: req.user.tenantId, invoiceId, by: req.user.id });
    res.status(204).end();
  } catch (err) { next(err); }
});

// ── Relevés des décompteurs ──────────────────────────────────────────────

router.post('/meters/:meterId/readings', uploadPhoto.single('photo'), async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const data = parse(recordReadingSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const reading = await cycle.recordReading(req.user.tenantId, req.user.id, scopeAgentId, meterId, data, req.file);
    logger.info('Relevé de décompteur enregistré', {
      tenantId: req.user.tenantId, meterId, readingId: reading.id, chargeId: reading.chargeId, amount: reading.amount, by: req.user.id,
    });
    res.status(201).json({ reading });
  } catch (err) { next(err); }
});

router.delete('/meter-readings/:readingId', async (req, res, next) => {
  try {
    const readingId = intParam(req.params.readingId, 'Identifiant du relevé');
    const { reason } = parse(deleteReadingSchema, req.body ?? {});
    const scopeAgentId = await resolvePropertyScope(req.user);
    const result = await cycle.deleteReading(req.user.tenantId, req.user.id, scopeAgentId, readingId, reason);
    logger.info('Relevé de décompteur supprimé', { tenantId: req.user.tenantId, readingId, ...result, by: req.user.id });
    res.status(204).end();
  } catch (err) { next(err); }
});

// ── Clôture du mois (étape 3) ────────────────────────────────────────────

router.get('/meters/:meterId/settlement/:month/preview', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const options = parse(previewSettlementSchema, req.query);
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await settlement.previewSettlement(req.user.tenantId, scopeAgentId, meterId, req.params.month, options));
  } catch (err) { next(err); }
});

router.get('/meters/:meterId/settlement/:month', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const scopeAgentId = await resolvePropertyScope(req.user);
    const found = await settlement.getSettlement(req.user.tenantId, scopeAgentId, meterId, req.params.month);
    if (!found) throw new ApiError(404, 'Ce mois n’est pas clôturé sur ce compteur.');
    res.json({ settlement: found });
  } catch (err) { next(err); }
});

router.post('/meters/:meterId/settlement/:month', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const data = parse(validateSettlementSchema, req.body ?? {});
    const scopeAgentId = await resolvePropertyScope(req.user);
    const result = await settlement.validateSettlement(req.user.tenantId, req.user.id, scopeAgentId, meterId, req.params.month, data);
    logger.info('Clôture de charges validée', {
      tenantId: req.user.tenantId, meterId, month: req.params.month,
      variance: result.variance, treatment: result.treatment, bearer: result.bearer,
      allocated: result.allocated, ownerAmount: result.ownerAmount, carriedOut: result.carriedOut, by: req.user.id,
    });
    res.status(201).json({ settlement: result });
  } catch (err) { next(err); }
});

router.delete('/meters/:meterId/settlement/:month', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const { reason } = parse(reopenSettlementSchema, req.body ?? {});
    const scopeAgentId = await resolvePropertyScope(req.user);
    const result = await settlement.reopenSettlement(req.user.tenantId, req.user.id, scopeAgentId, meterId, req.params.month, reason);
    logger.info('Clôture de charges rouverte', { tenantId: req.user.tenantId, meterId, month: req.params.month, ...result, by: req.user.id });
    res.json(result);
  } catch (err) { next(err); }
});

// ── Compteurs enregistrés (étape 4) ──────────────────────────────────────
// Déclaré AVANT `/charges-checks/:month/...` : sinon « troubled » serait lu comme un mois.

router.get('/charges-checks/troubled', async (req, res, next) => {
  try {
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json({ meters: await checks.getTroubledMeters(req.user.tenantId, scopeAgentId) });
  } catch (err) { next(err); }
});

router.get('/charges-checks/:month/properties/:propertyId', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await checks.getPropertyChecks(req.user.tenantId, scopeAgentId, propertyId, req.params.month));
  } catch (err) { next(err); }
});

router.get('/meters/:meterId/checks', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const scopeAgentId = await resolvePropertyScope(req.user);
    const limit = req.query.limit ? intParam(req.query.limit, 'Limite') : undefined;
    res.json({ checks: await checks.getMeterChecks(req.user.tenantId, scopeAgentId, meterId, { limit }) });
  } catch (err) { next(err); }
});

router.get('/leases/:leaseId/meter-checks', async (req, res, next) => {
  try {
    const leaseId = intParam(req.params.leaseId, 'Identifiant du bail');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await checks.getLeaseChecks(req.user.tenantId, scopeAgentId, leaseId));
  } catch (err) { next(err); }
});

router.post('/meters/:meterId/checks', uploadInvoice.single('photo'), async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const data = parse(recordCheckSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const check = await checks.recordCheck(req.user.tenantId, req.user.id, scopeAgentId, meterId, data, req.file);
    logger.info('Compteur enregistré vérifié', {
      tenantId: req.user.tenantId, meterId, month: check.periodMonth,
      status: check.status, amountDue: check.amountDue, by: req.user.id,
    });
    res.status(201).json({ check });
  } catch (err) { next(err); }
});

router.delete('/meter-checks/:checkId', async (req, res, next) => {
  try {
    const checkId = intParam(req.params.checkId, 'Identifiant de la vérification');
    const scopeAgentId = await resolvePropertyScope(req.user);
    await checks.deleteCheck(req.user.tenantId, scopeAgentId, checkId);
    logger.info('Vérification de compteur supprimée', { tenantId: req.user.tenantId, checkId, by: req.user.id });
    res.status(204).end();
  } catch (err) { next(err); }
});

// ── Écrans de suivi (étape 5) ────────────────────────────────────────────

/** Les filtres sont les mêmes partout : énergie, bien, et l'état propre à chaque liste. */
const readFilters = (query) => ({
  utilityType: query.utilityType,
  propertyId: query.propertyId,
  state: query.state,
});

router.get('/charges-recap/:month', async (req, res, next) => {
  try {
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await recap.getMonthlyRecap(req.user.tenantId, scopeAgentId, req.params.month, readFilters(req.query)));
  } catch (err) { next(err); }
});

router.get('/charges-recap/:month/export.pdf', async (req, res, next) => {
  try {
    const scopeAgentId = await resolvePropertyScope(req.user);
    const data = await recap.getMonthlyRecap(req.user.tenantId, scopeAgentId, req.params.month, readFilters(req.query));
    const [[tenant]] = await pool.query('SELECT * FROM tenants WHERE id = :id', { id: req.user.tenantId });
    if (!tenant) throw new ApiError(404, 'Entreprise introuvable');
    logger.info('Récapitulatif des charges exporté', {
      tenantId: req.user.tenantId, month: data.month, properties: data.properties.length, by: req.user.id,
    });
    streamUtilityRecapPdf(res, { tenant, recap: data });
  } catch (err) { next(err); }
});

router.get('/charges-recap/:month/properties/:propertyId', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await recap.getPropertyRecap(req.user.tenantId, scopeAgentId, propertyId, req.params.month, readFilters(req.query)));
  } catch (err) { next(err); }
});

router.get('/charges-meters/:month/managed', async (req, res, next) => {
  try {
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await recap.listManagedMeters(req.user.tenantId, scopeAgentId, req.params.month, readFilters(req.query)));
  } catch (err) { next(err); }
});

router.get('/charges-meters/:month/registered', async (req, res, next) => {
  try {
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await recap.listRegisteredMeters(req.user.tenantId, scopeAgentId, req.params.month, readFilters(req.query)));
  } catch (err) { next(err); }
});

module.exports = router;
