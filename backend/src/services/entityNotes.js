'use strict';

/**
 * Le carnet d'un locataire (demande utilisateur du 2026-12-09) : des notes distinctes, datées,
 * signées et classées par nature — visites, incidents, relances, rappels.
 *
 * Remplace, pour les locataires, la fiche unique en texte riche (`noteSheets`). Les propriétaires
 * gardent la leur pour l'instant : l'utilisateur a demandé de ne pas toucher à leur page.
 *
 * Une note se corrige et se retire, mais ne disparaît jamais vraiment : `updated_at` et
 * `updated_by` disent qu'une correction a eu lieu et par qui, et le retrait est logique
 * (`deleted_at`). Dans un litige, ce qui a été écrit sur un locataire doit pouvoir être retrouvé.
 */

const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { toActor } = require('../utils/actor');

/** La nature de la note porte sa couleur à l'écran. L'ordre est celui du sélecteur. */
const CATEGORIES = ['incident', 'paiement', 'visite', 'rappel', 'autre'];
const MAX_BODY = 20000;
const MAX_TITLE = 120;

const SELECT = `
  n.id, n.title, n.category, n.body, n.created_at, n.updated_at, n.author_id,
  a.first_name AS a_first, a.last_name AS a_last, a.role AS a_role,
  e.first_name AS e_first, e.last_name AS e_last, e.role AS e_role
`;

function toPublic(r, userId = null) {
  return {
    id: r.id,
    title: r.title,
    category: r.category,
    body: r.body,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    author: r.a_first ? toActor(r.a_first, r.a_last, r.a_role) : null,
    // Qui a corrigé, et non seulement qu'une correction a eu lieu : une note modifiée par un autre
    // que son auteur ne se lit pas de la même façon.
    updatedBy: r.e_first ? toActor(r.e_first, r.e_last, r.e_role) : null,
    // L'écran n'a pas besoin de savoir QUI a écrit pour décider d'afficher les boutons, seulement
    // si c'est le lecteur. Renvoyer l'identifiant de l'auteur à la place exposerait inutilement
    // les numéros de comptes des employés.
    isMine: userId != null && r.author_id === userId,
  };
}

function normalize({ title, category, body }) {
  const text = String(body ?? '').replace(/\r\n/g, '\n').trim();
  if (text === '') throw new ApiError(400, 'Écrivez votre note.');
  if (text.length > MAX_BODY) throw new ApiError(400, `La note est trop longue (${MAX_BODY} caractères au maximum).`);
  const heading = String(title ?? '').trim();
  if (heading.length > MAX_TITLE) throw new ApiError(400, `Le titre fait au plus ${MAX_TITLE} caractères.`);
  const kind = category == null || category === '' ? 'autre' : String(category);
  if (!CATEGORIES.includes(kind)) throw new ApiError(400, 'Nature de note inconnue.');
  return { title: heading === '' ? null : heading, category: kind, body: text };
}

/** Les notes d'une fiche, la plus récente d'abord. Les notes retirées n'y figurent plus. */
async function list(tenantId, entityType, entityId, userId = null, db = pool) {
  const [rows] = await db.query(
    `SELECT ${SELECT} FROM entity_notes n
       LEFT JOIN users a ON a.id = n.author_id
       LEFT JOIN users e ON e.id = n.updated_by
      WHERE n.tenant_id = :tenantId AND n.entity_type = :entityType AND n.entity_id = :entityId
        AND n.deleted_at IS NULL
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT 500`,
    { tenantId, entityType, entityId },
  );
  return rows.map((r) => toPublic(r, userId));
}

async function getOne(tenantId, id, db = pool) {
  const [rows] = await db.query(
    `SELECT ${SELECT}, n.entity_type, n.entity_id FROM entity_notes n
       LEFT JOIN users a ON a.id = n.author_id
       LEFT JOIN users e ON e.id = n.updated_by
      WHERE n.tenant_id = :tenantId AND n.id = :id AND n.deleted_at IS NULL LIMIT 1`,
    { tenantId, id },
  );
  if (!rows[0]) throw new ApiError(404, 'Note introuvable');
  // `authorId` n'est pas exposé par `toPublic` (l'écran affiche un nom, pas un identifiant) : il
  // sert ici à savoir qui peut corriger ou retirer la note.
  return {
    ...toPublic(rows[0]),
    authorId: rows[0].author_id,
    entityType: rows[0].entity_type,
    entityId: rows[0].entity_id,
  };
}

async function create(tenantId, userId, entityType, entityId, data) {
  const values = normalize(data);
  await pool.query(
    `INSERT INTO entity_notes (tenant_id, entity_type, entity_id, title, category, body, author_id)
     VALUES (:tenantId, :entityType, :entityId, :title, :category, :body, :by)`,
    { tenantId, entityType, entityId, ...values, by: userId },
  );
  return list(tenantId, entityType, entityId, userId);
}

/**
 * Une note appartient à qui l'a écrite (règle de l'utilisateur, 2026-12-10 : « personne ne doit
 * avoir le droit de supprimer quelque chose de l'autre »).
 *
 * Le carnet est un registre daté et signé : en cas de litige, ce qu'un collègue a constaté doit
 * rester tel qu'il l'a écrit. Un autre employé qui le corrigerait ou le retirerait effacerait le
 * témoignage de quelqu'un d'autre — même le DG n'y touche pas, comme sur le planning, où la même
 * règle s'applique déjà aux tâches et aux objectifs.
 */
function assertAuthor(note, userId) {
  if (note.authorId !== userId) {
    throw new ApiError(403, "Cette note est d'un collègue : seul son auteur peut la corriger ou la retirer.");
  }
}

async function update(tenantId, userId, id, data) {
  const current = await getOne(tenantId, id);
  assertAuthor(current, userId);
  const values = normalize({ ...current, ...data });
  await pool.query(
    `UPDATE entity_notes SET title = :title, category = :category, body = :body,
            updated_at = NOW(), updated_by = :by
      WHERE tenant_id = :tenantId AND id = :id AND deleted_at IS NULL`,
    { tenantId, id, ...values, by: userId },
  );
  return list(tenantId, current.entityType, current.entityId, userId);
}

/** Retrait logique : la note sort du carnet, pas de la base. */
async function remove(tenantId, userId, id) {
  const current = await getOne(tenantId, id);
  assertAuthor(current, userId);
  await pool.query(
    'UPDATE entity_notes SET deleted_at = NOW(), deleted_by = :by WHERE tenant_id = :tenantId AND id = :id',
    { tenantId, id, by: userId },
  );
  return list(tenantId, current.entityType, current.entityId, userId);
}

module.exports = { list, getOne, create, update, remove, CATEGORIES, MAX_BODY, MAX_TITLE };
