'use strict';

/**
 * Charges locatives, étape 1/5 : le parc de compteurs (spécification du 2026-12-07).
 *
 *   GET    /api/properties/:propertyId/meters            → les compteurs du bien, puis ceux de chaque unité
 *   GET    /api/properties/:propertyId/meters/parents    → compteurs auxquels rattacher un décompteur
 *   POST   /api/properties/:propertyId/meters            → créer un compteur ou un décompteur
 *   PATCH  /api/meters/:meterId                          → modifier
 *   POST   /api/meters/:meterId/replace                  → changement de compteur (garde l'historique)
 *   DELETE /api/meters/:meterId                          → erreur de saisie seulement
 *
 * Configuration des charges du bien (refonte du 2026-12-08), qui part du compteur et désigne les
 * unités qu'il alimente, au lieu de rattacher chaque décompteur à un parent :
 *
 *   GET    /api/properties/:propertyId/charge-setup      → unités, compteurs partagés et personnels
 *   POST   /api/properties/:propertyId/charge-setup/shared → un compteur partagé et ses décomptes
 *   POST   /api/meters/:meterId/units                    → relier une unité de plus au partagé
 *
 * La tournée du mois, bien par bien :
 *
 *   GET    /api/properties/:propertyId/readings/:month   → ce qu'il y a à relever, et ce qui l'est
 *   POST   /api/properties/:propertyId/readings/:month   → enregistre la tournée, crée les charges
 *
 *   GET    /api/charges-board/:month                     → tous les biens, configuration + résultats
 *
 * Mêmes garde-fous que le reste du module Charges : module activé, permission `charges` en lecture,
 * `charges_enregistrer` pour tout ce qui écrit, et portefeuille de l'agent respecté.
 */

const { Router } = require('express');
const { ApiError } = require('../middleware/error');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { requireChargesEnabled } = require('../middleware/chargesModule');
const { resolvePropertyScope } = require('../services/scope');
const { UTILITY_TYPE_KEYS } = require('../constants/utilityMeters');
const {
  createMeterSchema, updateMeterSchema, replaceMeterSchema, createSharedSchema, attachUnitSchema,
  saveReadingsSchema,
} = require('../validators/utilityMeters');
const meters = require('../services/utilityMeters');
const setup = require('../services/utilityChargeSetup');
const monthly = require('../services/utilityMonthlyReadings');
const board = require('../services/utilityChargeBoard');
const logger = require('../utils/logger');

const router = Router();
router.use(requireAuth, requireChargesEnabled, requirePermission('charges'));
router.use((req, res, next) => (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? next() : requirePermission('charges_enregistrer')(req, res, next)));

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

router.get('/properties/:propertyId/meters', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await meters.listPropertyMeters(req.user.tenantId, propertyId, scopeAgentId));
  } catch (err) { next(err); }
});

router.get('/properties/:propertyId/meters/parents', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const utilityType = String(req.query.utilityType || '');
    if (!UTILITY_TYPE_KEYS.includes(utilityType)) throw new ApiError(400, 'Énergie invalide');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json({ meters: await meters.listParentCandidates(req.user.tenantId, propertyId, utilityType, scopeAgentId) });
  } catch (err) { next(err); }
});

router.post('/properties/:propertyId/meters', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const data = parse(createMeterSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const meter = await meters.createMeter(req.user.tenantId, req.user.id, propertyId, scopeAgentId, data);
    logger.info('Compteur créé', { tenantId: req.user.tenantId, propertyId, meterId: meter.id, kind: meter.kind, by: req.user.id });
    res.status(201).json({ meter });
  } catch (err) { next(err); }
});

router.patch('/meters/:meterId', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const data = parse(updateMeterSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const meter = await meters.updateMeter(req.user.tenantId, req.user.id, meterId, scopeAgentId, data);
    logger.info('Compteur modifié', { tenantId: req.user.tenantId, meterId, by: req.user.id });
    res.json({ meter });
  } catch (err) { next(err); }
});

router.post('/meters/:meterId/replace', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const data = parse(replaceMeterSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const meter = await meters.replaceMeter(req.user.tenantId, req.user.id, meterId, scopeAgentId, data);
    logger.info('Compteur remplacé', { tenantId: req.user.tenantId, oldMeterId: meterId, newMeterId: meter.id, by: req.user.id });
    res.status(201).json({ meter });
  } catch (err) { next(err); }
});

router.delete('/meters/:meterId', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const scopeAgentId = await resolvePropertyScope(req.user);
    await meters.deleteMeter(req.user.tenantId, meterId, scopeAgentId);
    logger.info('Compteur supprimé', { tenantId: req.user.tenantId, meterId, by: req.user.id });
    res.status(204).end();
  } catch (err) { next(err); }
});

router.get('/properties/:propertyId/charge-setup', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await setup.getSetup(req.user.tenantId, propertyId, scopeAgentId));
  } catch (err) { next(err); }
});

router.post('/properties/:propertyId/charge-setup/shared', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const data = parse(createSharedSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const result = await setup.createShared(req.user.tenantId, req.user.id, propertyId, scopeAgentId, data);
    logger.info('Compteur partagé configuré', {
      tenantId: req.user.tenantId, propertyId, units: data.lines.length, by: req.user.id,
    });
    res.status(201).json(result);
  } catch (err) { next(err); }
});

router.post('/meters/:meterId/units', async (req, res, next) => {
  try {
    const meterId = intParam(req.params.meterId, 'Identifiant du compteur');
    const data = parse(attachUnitSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const meter = await setup.attachUnit(req.user.tenantId, req.user.id, meterId, scopeAgentId, data);
    logger.info('Unité reliée à un compteur partagé', {
      tenantId: req.user.tenantId, parentMeterId: meterId, unitId: data.unitId, by: req.user.id,
    });
    res.status(201).json({ meter });
  } catch (err) { next(err); }
});

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const monthParam = (value) => {
  if (!MONTH_RE.test(String(value))) throw new ApiError(400, 'Mois invalide (AAAA-MM)');
  return String(value);
};

router.get('/properties/:propertyId/readings/:month', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const month = monthParam(req.params.month);
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await monthly.getMonth(req.user.tenantId, scopeAgentId, propertyId, month));
  } catch (err) { next(err); }
});

router.post('/properties/:propertyId/readings/:month', async (req, res, next) => {
  try {
    const propertyId = intParam(req.params.propertyId, 'Identifiant du bien');
    const month = monthParam(req.params.month);
    const data = parse(saveReadingsSchema, req.body);
    const scopeAgentId = await resolvePropertyScope(req.user);
    const result = await monthly.saveMonth(
      req.user.tenantId, req.user.id, scopeAgentId, propertyId, month, data.entries,
    );
    res.status(201).json(result);
  } catch (err) { next(err); }
});

router.get('/charges-board/:month', async (req, res, next) => {
  try {
    const month = monthParam(req.params.month);
    const propertyId = req.query.propertyId ? intParam(req.query.propertyId, 'Identifiant du bien') : null;
    const scopeAgentId = await resolvePropertyScope(req.user);
    res.json(await board.getBoard(req.user.tenantId, scopeAgentId, month, { propertyId }));
  } catch (err) { next(err); }
});

module.exports = router;
