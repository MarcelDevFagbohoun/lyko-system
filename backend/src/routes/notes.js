'use strict';

// Carnet de notes d'un locataire, d'un propriétaire ou d'un bien : des notes datées, signées et
// classées par nature.
//
// Le carnet suit la permission de la fiche qu'il accompagne (demande utilisateur, 2026-12-10). Il
// était jusqu'ici ouvert à tout employé authentifié, par héritage de l'ancienne note libre — alors
// qu'il porte désormais les incidents, les relances et les rapports de visite d'un locataire. La
// fiche exigeait `locataires`, son carnet rien : l'écart n'avait pas lieu d'être.
//
// La portée agent reste vérifiée en plus, à la lecture comme à l'écriture : avoir le droit sur le
// module ne donne pas accès aux biens d'un collègue.
//
// Une note se corrige et se retire, mais garde sa trace (`updated_by`, `deleted_at`) : dans un
// litige, ce qui a été écrit sur un locataire doit pouvoir être retrouvé.
const { Router } = require('express');
const { z } = require('zod');
const { pool } = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { ApiError } = require('../middleware/error');
const { resolvePropertyScope, assertRenterInScope } = require('../services/scope');
const { hasAnyPermission } = require('../services/permissions');
const noteSheets = require('../services/noteSheets');
const notes = require('../services/entityNotes');

const router = Router();
router.use(requireAuth);

const TABLES = { renter: 'renters', owner: 'owners', property: 'properties' };
const noteFields = {
  title: z.string().trim().max(notes.MAX_TITLE).optional().nullable(),
  category: z.enum(notes.CATEGORIES).optional(),
  body: z.string().trim().min(1, 'Écrivez votre note.').max(notes.MAX_BODY),
};
const createSchema = z.object({
  entityType: z.enum(['renter', 'owner', 'property']),
  entityId: z.number().int().positive(),
  ...noteFields,
});
const updateSchema = z.object({
  title: noteFields.title,
  category: noteFields.category,
  body: noteFields.body.optional(),
});

/**
 * La permission exigée par le carnet de chaque nature de fiche — la même que la fiche elle-même.
 * Un bien se gère avec l'un ou l'autre des deux droits, comme son propre routeur l'exige.
 */
const ENTITY_PERMISSIONS = {
  renter: ['locataires'],
  owner: ['proprietaires'],
  property: ['locataires', 'proprietaires'],
};

async function assertEntity(user, type, id) {
  if (!await hasAnyPermission(user, ...ENTITY_PERMISSIONS[type])) {
    // 404 et non 403 : répondre « interdit » révélerait que la fiche existe.
    throw new ApiError(404, 'Élément introuvable');
  }
  const [rows] = await pool.query(`SELECT * FROM ${TABLES[type]} WHERE id = :id AND tenant_id = :t LIMIT 1`, { id, t: user.tenantId });
  if (!rows[0]) throw new ApiError(404, 'Élément introuvable');
  const scopeAgentId = await resolvePropertyScope(user);
  if (type === 'renter') await assertRenterInScope(user.tenantId, id, scopeAgentId);
  if (type === 'property' && scopeAgentId != null && rows[0].agent_id !== scopeAgentId) throw new ApiError(404, 'Élément introuvable');
  if (type === 'owner' && scopeAgentId != null) {
    const [r] = await pool.query('SELECT 1 FROM properties WHERE owner_id = :id AND agent_id = :a LIMIT 1', { id, a: scopeAgentId });
    if (!r[0]) throw new ApiError(404, 'Élément introuvable');
  }
}

router.get('/', async (req, res, next) => {
  try {
    const type = String(req.query.entityType);
    const id = Number(req.query.entityId);
    if (!TABLES[type] || !Number.isInteger(id)) throw new ApiError(400, 'Paramètres invalides');
    await assertEntity(req.user, type, id);
    res.json({ notes: await notes.list(req.user.tenantId, type, id, req.user.id) });
  } catch (err) { next(err); }
});

// ── Fiche de notes (texte riche) d'un locataire ou d'un propriétaire ──────────────────────────────────────────────
// Les anciennes notes en messages restent lisibles (`legacyNotes`) mais on n'en ajoute plus : on écrit dans la fiche.
const SHEET_TYPES = ['renter', 'owner'];
const sheetQuerySchema = z.object({ entityType: z.enum(SHEET_TYPES), entityId: z.coerce.number().int().positive() });
const sheetSaveSchema = z.object({
  entityType: z.enum(SHEET_TYPES),
  entityId: z.number().int().positive(),
  content: z.string().max(noteSheets.MAX_LENGTH, 'La fiche est trop longue.'),
  version: z.number().int().min(0),
});

router.get('/sheet', async (req, res, next) => {
  try {
    const q = sheetQuerySchema.safeParse(req.query);
    if (!q.success) throw new ApiError(400, 'Paramètres invalides');
    const { entityType, entityId } = q.data;
    await assertEntity(req.user, entityType, entityId);
    const [sheet, legacyNotes] = await Promise.all([
      noteSheets.getSheet(req.user.tenantId, entityType, entityId),
      notes.list(req.user.tenantId, entityType, entityId, req.user.id),
    ]);
    res.json({ sheet, legacyNotes });
  } catch (err) { next(err); }
});

router.put('/sheet', async (req, res, next) => {
  try {
    const parsed = sheetSaveSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Formulaire invalide', parsed.error.flatten().fieldErrors);
    const { entityType, entityId, content, version } = parsed.data;
    await assertEntity(req.user, entityType, entityId);
    const sheet = await noteSheets.saveSheet({ tenantId: req.user.tenantId, userId: req.user.id, entityType, entityId, content, version });
    res.json({ sheet });
  } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Formulaire invalide', parsed.error.flatten().fieldErrors);
    const { entityType, entityId, ...note } = parsed.data;
    // Le propriétaire garde sa fiche unique : l'utilisateur a demandé de ne pas toucher à sa page
    // pour l'instant (2026-12-09). Le locataire, lui, écrit désormais dans son carnet.
    if (entityType === 'owner') throw new ApiError(400, 'Pour un propriétaire, écrivez dans la fiche de notes.');
    await assertEntity(req.user, entityType, entityId);
    res.status(201).json({ notes: await notes.create(req.user.tenantId, req.user.id, entityType, entityId, note) });
  } catch (err) { next(err); }
});

// PATCH /api/notes/:id — corriger une note. Le périmètre est revérifié sur la fiche à laquelle elle
// appartient : sans cela, un agent pourrait corriger la note d'un locataire hors de son portefeuille
// en devinant un identifiant.
router.patch('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Identifiant invalide');
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Formulaire invalide', parsed.error.flatten().fieldErrors);
    const current = await notes.getOne(req.user.tenantId, id);
    await assertEntity(req.user, current.entityType, current.entityId);
    res.json({ notes: await notes.update(req.user.tenantId, req.user.id, id, parsed.data) });
  } catch (err) { next(err); }
});

// DELETE /api/notes/:id — retirer une note du carnet. Retrait logique : elle quitte l'écran, pas la
// base.
router.delete('/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, 'Identifiant invalide');
    const current = await notes.getOne(req.user.tenantId, id);
    await assertEntity(req.user, current.entityType, current.entityId);
    res.json({ notes: await notes.remove(req.user.tenantId, req.user.id, id) });
  } catch (err) { next(err); }
});

module.exports = router;
