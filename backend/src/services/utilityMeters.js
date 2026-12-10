'use strict';

/**
 * Charges locatives, étape 1/5 : compteurs et décompteurs (spécification utilisateur du 2026-12-07).
 *
 * Le compteur appartient à l'unité, ou au bien s'il est partagé (parties communes) — jamais au
 * locataire : quand un locataire part, le compteur et son historique restent. Les charges se lisent
 * donc toujours bien par bien, jamais par propriétaire.
 *
 * Ce service ne fait que tenir le parc de compteurs. Les factures, relevés, écarts et paiements
 * viennent aux étapes suivantes et s'appuieront dessus ; le socle de facturation existant
 * (`utility_charges` / `utility_payments`) reste inchangé et garde la main sur la comptabilité.
 */

const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { loadProperty } = require('./properties');
const { unitOf } = require('../constants/utilityMeters');

const METER_SELECT = `
  m.id, m.property_id, m.unit_id, m.utility_type, m.kind, m.payment_mode, m.billing_owner,
  m.parent_meter_id, m.unit_price, m.meter_number, m.decompte_label, m.start_index, m.start_index_date,
  m.default_variance_bearer, m.default_variance_split, m.status, m.replaced_by_meter_id, m.replaced_at,
  m.notes, m.created_at,
  u.code AS unit_code, u.designation AS unit_designation,
  parent.meter_number AS parent_meter_number, parent.billing_owner AS parent_billing_owner
`;
const METER_JOINS = `
  LEFT JOIN property_units u ON u.id = m.unit_id
  LEFT JOIN utility_meters parent ON parent.id = m.parent_meter_id
`;

function toPublic(row) {
  return {
    id: row.id,
    propertyId: row.property_id,
    unitId: row.unit_id,
    unitCode: row.unit_code ?? null,
    unitDesignation: row.unit_designation ?? null,
    utilityType: row.utility_type,
    unitOfMeasure: unitOf(row.utility_type),
    kind: row.kind,
    paymentMode: row.payment_mode,
    billingOwner: row.billing_owner,
    // « Géré » et « enregistré » sont les mots de la spécification : on les expose tels quels pour que
    // les écrans n'aient jamais à redériver cette notion centrale.
    managed: row.kind === 'decompteur' ? true : row.billing_owner === 'entreprise',
    parentMeterId: row.parent_meter_id,
    parentMeterNumber: row.parent_meter_number ?? null,
    parentIsManaged: row.parent_billing_owner ? row.parent_billing_owner === 'entreprise' : null,
    unitPrice: row.unit_price == null ? null : Number(row.unit_price),
    meterNumber: row.meter_number,
    // Le repère collé sur le compteur (« A », « B »…) : c'est par lui que l'agent le reconnaît
    // pendant sa tournée, pas par son numéro de série.
    decompteLabel: row.decompte_label ?? null,
    startIndex: Number(row.start_index),
    startIndexDate: row.start_index_date,
    defaultVarianceBearer: row.default_variance_bearer,
    defaultVarianceSplit: row.default_variance_split,
    status: row.status,
    replacedByMeterId: row.replaced_by_meter_id,
    replacedAt: row.replaced_at,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

async function loadMeter(conn, tenantId, meterId, scopeAgentId) {
  const [rows] = await conn.query(
    `SELECT ${METER_SELECT} FROM utility_meters m ${METER_JOINS} WHERE m.id = :id AND m.tenant_id = :tenantId LIMIT 1`,
    { id: meterId, tenantId },
  );
  if (!rows[0]) throw new ApiError(404, 'Compteur introuvable');
  // Passe par `loadProperty` : un agent restreint ne doit pas même apprendre qu'un compteur existe
  // sur un bien qu'il ne gère pas (404, jamais 403 — voir services/properties.js).
  await loadProperty(conn, tenantId, rows[0].property_id, scopeAgentId);
  return rows[0];
}

/**
 * Applique les règles de la spécification. Volontairement toutes au même endroit : création,
 * modification et remplacement doivent répondre exactement pareil.
 *
 * Renvoie les champs normalisés à écrire — un compteur ne garde jamais de prix unitaire, un
 * décompteur jamais de mode de paiement : laisser traîner ces valeurs rendrait l'affichage et les
 * calculs des étapes suivantes ambigus.
 */
/**
 * Le repère collé sur un décompteur : « A », « B », « C ». Mis en majuscules et débarrassé de ses
 * espaces pour que « a » et « A » ne cohabitent pas sous le même compteur partagé — l'unicité est
 * tenue par la base, qui compare des chaînes.
 */
function normalizeDecompteLabel(value) {
  if (value == null) return null;
  const label = String(value).trim().toUpperCase();
  if (label === '') return null;
  if (label.length > 8) throw new ApiError(400, 'Le repère de décompte fait au plus 8 caractères (ex. « A », « B1 »).');
  return label;
}

async function assertRulesAndNormalize(conn, tenantId, propertyId, data, { excludeMeterId = null } = {}) {
  if (data.unitId != null) {
    const [[unit]] = await conn.query(
      'SELECT id FROM property_units WHERE id = :id AND property_id = :propertyId AND tenant_id = :tenantId LIMIT 1',
      { id: data.unitId, propertyId, tenantId },
    );
    if (!unit) throw new ApiError(400, "Cette unité n'appartient pas à ce bien.");

    // Une unité ne porte qu'UN SEUL compteur actif par énergie — compteur ou décompteur, jamais les
    // deux (règle de l'utilisateur, 2026-12-08). Sans elle, le cycle mensuel calculerait deux
    // relevés et deux charges pour la même unité et la même énergie : le locataire serait facturé
    // deux fois. Le contrôle d'unicité du numéro ne suffit pas à l'empêcher, puisqu'un compteur peut
    // être enregistré sans numéro.
    //
    // Seules les unités sont concernées : un bien peut légitimement avoir plusieurs compteurs de
    // parties communes pour la même énergie (deux cages d'escalier, une pompe à part).
    const [[occupant]] = await conn.query(
      `SELECT m.id, m.kind, m.meter_number FROM utility_meters m
       WHERE m.tenant_id = :tenantId AND m.unit_id = :unitId AND m.utility_type = :utilityType
         AND m.status = 'actif' AND (:excludeId IS NULL OR m.id <> :excludeId) LIMIT 1`,
      { tenantId, unitId: data.unitId, utilityType: data.utilityType, excludeId: excludeMeterId },
    );
    if (occupant) {
      const quoi = occupant.kind === 'decompteur' ? 'un décompteur' : 'un compteur';
      const numero = occupant.meter_number ? ` (n° ${occupant.meter_number})` : ' (sans numéro)';
      throw new ApiError(
        409,
        `Cette unité a déjà ${quoi}${numero} pour cette énergie. Une unité n'en porte qu'un seul : `
          + "remplacez-le s'il a changé, ou modifiez-le.",
      );
    }
  }

  // Un même numéro ne peut pas désigner deux compteurs PHYSIQUES en service pour la même énergie :
  // les relevés et les factures deviendraient impossibles à rattacher avec certitude. Un compteur
  // remplacé garde le sien (historique), il ne bloque donc pas.
  //
  // Un compteur partagé et ses décomptes, eux, SONT le même appareil : ils portent tous son numéro
  // (règle de l'utilisateur, 2026-12-10). La famille est donc exclue du contrôle — sans quoi la
  // configuration normale d'un immeuble à compteur unique serait refusée au premier décompte.
  if (data.meterNumber) {
    const family = data.kind === 'decompteur' ? data.parentMeterId : (excludeMeterId ?? null);
    const [[clash]] = await conn.query(
      `SELECT m.id, p.code AS property_code FROM utility_meters m
       JOIN properties p ON p.id = m.property_id
       WHERE m.tenant_id = :tenantId AND m.utility_type = :utilityType AND m.meter_number = :meterNumber
         AND m.status = 'actif' AND (:excludeId IS NULL OR m.id <> :excludeId)
         AND (:family IS NULL OR (m.id <> :family AND (m.parent_meter_id IS NULL OR m.parent_meter_id <> :family)))
       LIMIT 1`,
      {
        tenantId, utilityType: data.utilityType, meterNumber: data.meterNumber,
        excludeId: excludeMeterId, family,
      },
    );
    if (clash) {
      throw new ApiError(409, `Ce numéro de compteur est déjà utilisé sur le bien ${clash.property_code}.`);
    }
  }

  if (data.kind === 'decompteur') {
    // « Un décompteur ne peut pas exister sans compteur parent » (spécification).
    if (data.parentMeterId == null) throw new ApiError(400, 'Un décompteur doit être rattaché à un compteur.');
    const [[parent]] = await conn.query(
      `SELECT id, kind, utility_type, property_id, status, billing_owner FROM utility_meters
       WHERE id = :id AND tenant_id = :tenantId LIMIT 1`,
      { id: data.parentMeterId, tenantId },
    );
    if (!parent || parent.property_id !== propertyId) {
      throw new ApiError(400, 'Le compteur parent doit être un compteur du même bien.');
    }
    if (parent.utility_type !== data.utilityType) {
      throw new ApiError(400, 'Le compteur parent doit porter sur la même énergie que le décompteur.');
    }
    if (parent.kind !== 'compteur') throw new ApiError(400, 'Un décompteur ne peut pas être rattaché à un autre décompteur.');
    if (parent.status !== 'actif') throw new ApiError(400, "Ce compteur parent n'est plus en service.");
    if (!(data.unitPrice > 0)) {
      throw new ApiError(400, 'Le prix unitaire est obligatoire pour un décompteur (il sert à calculer ce que doit le locataire).');
    }
    // Un décompteur est toujours suivi par l'entreprise : la spécification dit explicitement de ne
    // pas poser la question.
    return {
      ...data,
      decompteLabel: normalizeDecompteLabel(data.decompteLabel),
      paymentMode: null,
      billingOwner: null,
      defaultVarianceBearer: null,
      defaultVarianceSplit: null,
    };
  }

  if (!data.paymentMode) throw new ApiError(400, 'Précisez si le compteur est à carte ou postpayé.');
  if (!data.billingOwner) throw new ApiError(400, 'Précisez qui paie la facture de ce compteur.');
  const managed = data.billingOwner === 'entreprise';
  if (managed && (!data.defaultVarianceBearer || !data.defaultVarianceSplit)) {
    throw new ApiError(400, "Pour un compteur géré, précisez qui supporte l'écart par défaut et comment il se répartit.");
  }
  return {
    ...data,
    parentMeterId: null,
    unitPrice: null,
    // Un repère n'a de sens que sous un compteur partagé : un compteur qui n'est rattaché à rien
    // EST le compteur de son unité, il n'y a pas d'étiquette à lire pour le distinguer.
    decompteLabel: null,
    // Sans objet pour un compteur payé par le locataire : il n'y a ni facture d'entreprise ni écart.
    defaultVarianceBearer: managed ? data.defaultVarianceBearer : null,
    defaultVarianceSplit: managed ? data.defaultVarianceSplit : null,
  };
}

/**
 * Tout le parc d'un bien, rangé comme la fiche du bien l'affiche : d'abord les compteurs du bien
 * (partagés, parties communes), puis chaque unité avec ses compteurs et décompteurs. Les compteurs
 * gérés sortent en premier dans chaque groupe — ce sont eux qui coûtent de l'argent à l'entreprise
 * tant qu'elle n'a pas récupéré sa facture.
 */
async function listPropertyMeters(tenantId, propertyId, scopeAgentId) {
  await loadProperty(pool, tenantId, propertyId, scopeAgentId);
  const [rows] = await pool.query(
    `SELECT ${METER_SELECT} FROM utility_meters m ${METER_JOINS}
     WHERE m.tenant_id = :tenantId AND m.property_id = :propertyId
     ORDER BY (m.billing_owner = 'entreprise' OR m.kind = 'decompteur') DESC, m.utility_type, m.kind, m.id`,
    { tenantId, propertyId },
  );
  const meters = rows.map(toPublic);

  const [units] = await pool.query(
    `SELECT id, code, designation, designation_custom FROM property_units
     WHERE tenant_id = :tenantId AND property_id = :propertyId ORDER BY code`,
    { tenantId, propertyId },
  );

  return {
    propertyMeters: meters.filter((m) => m.unitId == null),
    units: units.map((u) => ({
      id: u.id,
      code: u.code,
      designation: u.designation_custom || u.designation,
      meters: meters.filter((m) => m.unitId === u.id),
    })),
  };
}

/**
 * Compteurs auxquels un décompteur peut se rattacher : même bien, même énergie, en service. La
 * spécification précise qu'un décompteur se rattache normalement à un compteur GÉRÉ — l'écran le
 * signale, mais rien n'est bloqué : un bien peut légitimement sortir de ce cas.
 */
async function listParentCandidates(tenantId, propertyId, utilityType, scopeAgentId) {
  await loadProperty(pool, tenantId, propertyId, scopeAgentId);
  const [rows] = await pool.query(
    `SELECT ${METER_SELECT} FROM utility_meters m ${METER_JOINS}
     WHERE m.tenant_id = :tenantId AND m.property_id = :propertyId AND m.utility_type = :utilityType
       AND m.kind = 'compteur' AND m.status = 'actif'
     ORDER BY (m.billing_owner = 'entreprise') DESC, m.id`,
    { tenantId, propertyId, utilityType },
  );
  return rows.map(toPublic);
}

/**
 * Valide puis insère un compteur, DANS la transaction qu'on lui passe. Extrait de `createMeter`
 * pour que la configuration des charges d'un bien — un compteur partagé et ses décomptes — puisse
 * enregistrer plusieurs compteurs d'un coup, sans qu'un parent créé puisse survivre à l'échec de
 * l'un de ses décomptes.
 */
async function insertMeter(conn, tenantId, userId, propertyId, data) {
  const values = await assertRulesAndNormalize(conn, tenantId, propertyId, data);
  const [result] = await conn.query(
    `INSERT INTO utility_meters
       (tenant_id, property_id, unit_id, utility_type, kind, payment_mode, billing_owner,
        parent_meter_id, unit_price, meter_number, decompte_label, start_index, start_index_date,
        default_variance_bearer, default_variance_split, notes, created_by)
     VALUES (:tenantId, :propertyId, :unitId, :utilityType, :kind, :paymentMode, :billingOwner,
             :parentMeterId, :unitPrice, :meterNumber, :decompteLabel, :startIndex, :startIndexDate,
             :defaultVarianceBearer, :defaultVarianceSplit, :notes, :createdBy)`,
    {
      tenantId, propertyId,
      unitId: values.unitId ?? null,
      utilityType: values.utilityType,
      kind: values.kind,
      paymentMode: values.paymentMode ?? null,
      billingOwner: values.billingOwner ?? null,
      parentMeterId: values.parentMeterId ?? null,
      unitPrice: values.unitPrice ?? null,
      meterNumber: values.meterNumber ?? null,
      decompteLabel: values.decompteLabel ?? null,
      startIndex: values.startIndex ?? 0,
      startIndexDate: values.startIndexDate,
      defaultVarianceBearer: values.defaultVarianceBearer ?? null,
      defaultVarianceSplit: values.defaultVarianceSplit ?? null,
      notes: values.notes ?? null,
      createdBy: userId,
    },
  );
  return result.insertId;
}

async function getMeterById(id, db = pool) {
  const [rows] = await db.query(
    `SELECT ${METER_SELECT} FROM utility_meters m ${METER_JOINS} WHERE m.id = :id`, { id },
  );
  return rows[0] ? toPublic(rows[0]) : null;
}

async function createMeter(tenantId, userId, propertyId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    await loadProperty(conn, tenantId, propertyId, scopeAgentId);
    await conn.beginTransaction();
    const id = await insertMeter(conn, tenantId, userId, propertyId, data);
    await conn.commit();
    return getMeterById(id);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Modifie un compteur. L'énergie et le type ne changent jamais après coup : tout ce qui est
 * rattaché (décompteurs, relevés à venir) en dépend — pour changer cela, on crée un autre compteur.
 */
async function updateMeter(tenantId, userId, meterId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    const current = await loadMeter(conn, tenantId, meterId, scopeAgentId);
    await conn.beginTransaction();
    const merged = {
      ...data,
      utilityType: current.utility_type,
      kind: current.kind,
      unitId: data.unitId === undefined ? current.unit_id : data.unitId,
    };
    const values = await assertRulesAndNormalize(conn, tenantId, current.property_id, merged, { excludeMeterId: meterId });
    await conn.query(
      `UPDATE utility_meters SET
         unit_id = :unitId, payment_mode = :paymentMode, billing_owner = :billingOwner,
         parent_meter_id = :parentMeterId, unit_price = :unitPrice, meter_number = :meterNumber,
         decompte_label = :decompteLabel, start_index = :startIndex, start_index_date = :startIndexDate,
         default_variance_bearer = :defaultVarianceBearer, default_variance_split = :defaultVarianceSplit,
         notes = :notes
       WHERE id = :id AND tenant_id = :tenantId`,
      {
        id: meterId, tenantId,
        unitId: values.unitId ?? null,
        paymentMode: values.paymentMode ?? null,
        billingOwner: values.billingOwner ?? null,
        parentMeterId: values.parentMeterId ?? null,
        unitPrice: values.unitPrice ?? null,
        meterNumber: values.meterNumber ?? null,
        decompteLabel: values.decompteLabel ?? null,
        startIndex: values.startIndex ?? 0,
        startIndexDate: values.startIndexDate,
        defaultVarianceBearer: values.defaultVarianceBearer ?? null,
        defaultVarianceSplit: values.defaultVarianceSplit ?? null,
        notes: values.notes ?? null,
      },
    );

    // Un compteur partagé qui change de numéro emmène ses décomptes avec lui : c'est le même
    // appareil, il ne peut pas en porter deux. Sans cela, corriger une faute de frappe sur le
    // compteur laisserait les unités reliées sous l'ancien numéro.
    if (current.kind === 'compteur') {
      await conn.query(
        `UPDATE utility_meters SET meter_number = :meterNumber
          WHERE tenant_id = :tenantId AND parent_meter_id = :id AND status = 'actif'`,
        { tenantId, id: meterId, meterNumber: values.meterNumber ?? null },
      );
    }

    await conn.commit();
    const [rows] = await pool.query(
      `SELECT ${METER_SELECT} FROM utility_meters m ${METER_JOINS} WHERE m.id = :id`, { id: meterId },
    );
    return toPublic(rows[0]);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Changement de compteur (spécification : « garde l'historique de l'ancien et repart d'un nouvel
 * index »). L'ancien n'est jamais supprimé : il passe en « remplacé », garde tous ses relevés et
 * factures passés, et pointe vers son remplaçant. Les décompteurs qui lui étaient rattachés suivent
 * automatiquement le nouveau, sinon ils se retrouveraient orphelins le mois suivant.
 */
async function replaceMeter(tenantId, userId, meterId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    const current = await loadMeter(conn, tenantId, meterId, scopeAgentId);
    if (current.status !== 'actif') throw new ApiError(409, 'Ce compteur a déjà été remplacé.');
    await conn.beginTransaction();

    // `excludeMeterId` : le compteur remplacé occupe encore la place de son unité au moment où l'on
    // valide son remplaçant. Sans cette exclusion, la règle « un seul compteur actif par unité et
    // par énergie » rendrait tout remplacement impossible.
    const values = await assertRulesAndNormalize(conn, tenantId, current.property_id, {
      utilityType: current.utility_type,
      kind: current.kind,
      unitId: current.unit_id,
      paymentMode: data.paymentMode ?? current.payment_mode,
      billingOwner: data.billingOwner ?? current.billing_owner,
      parentMeterId: data.parentMeterId ?? current.parent_meter_id,
      unitPrice: data.unitPrice ?? (current.unit_price == null ? null : Number(current.unit_price)),
      meterNumber: data.meterNumber,
      // Le repère suit le compteur remplacé : c'est l'emplacement qu'il désigne, pas l'appareil.
      // Le décompte « A » reste « A » quand on change le boîtier.
      decompteLabel: data.decompteLabel ?? current.decompte_label,
      startIndex: data.startIndex ?? 0,
      startIndexDate: data.replacedAt,
      defaultVarianceBearer: data.defaultVarianceBearer ?? current.default_variance_bearer,
      defaultVarianceSplit: data.defaultVarianceSplit ?? current.default_variance_split,
      notes: data.notes ?? null,
    }, { excludeMeterId: meterId });

    // L'ancien compteur quitte le service AVANT que le nouveau n'arrive : la contrainte de base
    // « un seul compteur actif par unité et par énergie » refuserait les deux en même temps.
    // `replaced_by_meter_id` est posé juste après, une fois l'identifiant du remplaçant connu.
    await conn.query(
      "UPDATE utility_meters SET status = 'remplace', replaced_at = :at WHERE id = :id AND tenant_id = :tenantId",
      { at: data.replacedAt, id: meterId, tenantId },
    );

    const [result] = await conn.query(
      `INSERT INTO utility_meters
         (tenant_id, property_id, unit_id, utility_type, kind, payment_mode, billing_owner,
          parent_meter_id, unit_price, meter_number, decompte_label, start_index, start_index_date,
          default_variance_bearer, default_variance_split, notes, created_by)
       VALUES (:tenantId, :propertyId, :unitId, :utilityType, :kind, :paymentMode, :billingOwner,
               :parentMeterId, :unitPrice, :meterNumber, :decompteLabel, :startIndex, :startIndexDate,
               :defaultVarianceBearer, :defaultVarianceSplit, :notes, :createdBy)`,
      {
        tenantId, propertyId: current.property_id,
        unitId: values.unitId ?? null,
        utilityType: current.utility_type,
        kind: current.kind,
        paymentMode: values.paymentMode ?? null,
        billingOwner: values.billingOwner ?? null,
        parentMeterId: values.parentMeterId ?? null,
        unitPrice: values.unitPrice ?? null,
        meterNumber: values.meterNumber ?? null,
        decompteLabel: values.decompteLabel ?? null,
        startIndex: values.startIndex ?? 0,
        startIndexDate: data.replacedAt,
        defaultVarianceBearer: values.defaultVarianceBearer ?? null,
        defaultVarianceSplit: values.defaultVarianceSplit ?? null,
        notes: values.notes ?? null,
        createdBy: userId,
      },
    );
    const newMeterId = result.insertId;

    await conn.query(
      'UPDATE utility_meters SET replaced_by_meter_id = :newId WHERE id = :id AND tenant_id = :tenantId',
      { newId: newMeterId, id: meterId, tenantId },
    );
    await conn.query(
      'UPDATE utility_meters SET parent_meter_id = :newId WHERE parent_meter_id = :oldId AND tenant_id = :tenantId',
      { newId: newMeterId, oldId: meterId, tenantId },
    );

    await conn.commit();
    const [rows] = await pool.query(
      `SELECT ${METER_SELECT} FROM utility_meters m ${METER_JOINS} WHERE m.id = :id`, { id: newMeterId },
    );
    return toPublic(rows[0]);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Suppression réservée à une erreur de saisie : dès qu'un compteur a servi (un décompteur rattaché,
 * et plus tard des relevés ou des factures), il se remplace, il ne s'efface pas.
 */
async function deleteMeter(tenantId, meterId, scopeAgentId) {
  const conn = await pool.getConnection();
  try {
    const current = await loadMeter(conn, tenantId, meterId, scopeAgentId);
    const [[child]] = await conn.query(
      'SELECT id FROM utility_meters WHERE parent_meter_id = :id AND tenant_id = :tenantId LIMIT 1',
      { id: meterId, tenantId },
    );
    if (child) throw new ApiError(409, 'Des décompteurs sont rattachés à ce compteur : détachez-les d’abord, ou remplacez le compteur.');
    if (current.status !== 'actif') throw new ApiError(409, 'Un compteur remplacé est conservé pour son historique.');
    await conn.query('DELETE FROM utility_meters WHERE id = :id AND tenant_id = :tenantId', { id: meterId, tenantId });
  } finally {
    conn.release();
  }
}

module.exports = {
  listPropertyMeters,
  listParentCandidates,
  createMeter,
  updateMeter,
  replaceMeter,
  deleteMeter,
  // Pour la configuration des charges d'un bien, qui enregistre un compteur partagé et ses
  // décomptes dans une seule transaction.
  insertMeter,
  getMeterById,
};
