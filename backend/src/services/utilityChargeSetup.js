'use strict';

/**
 * Configuration des charges d'un bien (refonte demandée le 2026-12-08).
 *
 * Le parcours part du compteur de la régie, pas du décompteur :
 *
 *   « On choisit si le compteur est partagé, c'est-à-dire s'il est branché à plusieurs autres
 *     décompteurs. On insère le numéro (optionnel), puis on choisit les unités liées à ce
 *     compteur. Il peut y avoir dans un même bien des unités ayant des compteurs personnels. »
 *
 * La donnée stockée ne change pas : un compteur partagé reste un `compteur` sans unité, et chaque
 * unité reliée reste un `decompteur` qui le prend pour parent, avec son propre tarif. Seul le sens
 * de la saisie change — on désigne les unités depuis le compteur, au lieu de rattacher chaque
 * décompteur à un parent un par un. Tout s'enregistre en une transaction : un compteur partagé
 * sans ses décomptes ne doit jamais rester en base.
 *
 * Ce que ce service NE fait pas : les écarts. Le montant dû par un locataire vaut
 * (index final − index initial) × tarif de son unité, et la différence entre le compteur partagé
 * et la somme de ses décomptes n'est ni répartie ni facturée (décision du 2026-12-08).
 */

const { pool } = require('../config/db');
const { ApiError } = require('../middleware/error');
const { loadProperty } = require('./properties');
const meters = require('./utilityMeters');

/**
 * Un compteur partagé est avancé par l'entreprise : c'est elle qui reçoit la facture de la régie
 * et la récupère ensuite auprès des unités reliées. La question ne se pose donc pas à la saisie.
 *
 * Les deux réglages d'écart gardent une valeur parce que la colonne l'exige pour un compteur géré,
 * mais plus rien ne les lit : le nouveau calcul ignore l'écart. « propriétaire » est le choix qui
 * décrit la réalité — ce que l'entreprise ne récupère pas reste au compte du propriétaire du bien,
 * et n'est jamais réparti sur les locataires.
 */
const SHARED_DEFAULTS = {
  billingOwner: 'entreprise',
  defaultVarianceBearer: 'proprietaire',
  defaultVarianceSplit: 'prorata',
};

/** A, B, C… puis AA au-delà de 26 décomptes, ce qu'aucun immeuble n'atteindra. */
function labelForIndex(index) {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/**
 * Le prochain repère libre sous un compteur partagé. On ne reprend pas un repère laissé vacant par
 * un décompte retiré : l'étiquette est restée collée sur le mur, la rendre à une autre unité
 * ferait relever le mauvais compteur.
 */
function nextLabel(taken) {
  for (let i = 0; ; i += 1) {
    const label = labelForIndex(i);
    if (!taken.has(label)) return label;
  }
}

/**
 * Ce qu'il faut pour afficher et modifier la configuration d'un bien : ses unités, ses compteurs
 * partagés avec les décomptes rattachés, et les compteurs personnels.
 */
async function getSetup(tenantId, propertyId, scopeAgentId) {
  const conn = await pool.getConnection();
  try {
    const property = await loadProperty(conn, tenantId, propertyId, scopeAgentId);
    const [units] = await conn.query(
      `SELECT id, code, designation, status FROM property_units
       WHERE tenant_id = :tenantId AND property_id = :propertyId ORDER BY code`,
      { tenantId, propertyId },
    );
    const all = await meters.listPropertyMeters(tenantId, propertyId, scopeAgentId);
    const flat = [...all.propertyMeters, ...all.units.flatMap((u) => u.meters)];
    const active = flat.filter((m) => m.status === 'actif');

    const decomptesByParent = new Map();
    for (const m of active) {
      if (m.parentMeterId == null) continue;
      if (!decomptesByParent.has(m.parentMeterId)) decomptesByParent.set(m.parentMeterId, []);
      decomptesByParent.get(m.parentMeterId).push(m);
    }
    // Les décomptes se lisent dans l'ordre des repères : c'est l'ordre de la tournée.
    for (const list of decomptesByParent.values()) {
      list.sort((a, b) => String(a.decompteLabel ?? '').localeCompare(String(b.decompteLabel ?? '')));
    }

    const shared = active
      .filter((m) => m.kind === 'compteur' && m.unitId == null)
      .map((m) => ({ ...m, decomptes: decomptesByParent.get(m.id) ?? [] }));
    const personal = active.filter((m) => m.kind === 'compteur' && m.unitId != null);

    return {
      property: { id: property.id, code: property.code, address: property.address },
      units: units.map((u) => ({ id: u.id, code: u.code, designation: u.designation, status: u.status })),
      shared,
      personal,
    };
  } finally {
    conn.release();
  }
}

function assertLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new ApiError(400, 'Choisissez au moins une unité reliée à ce compteur partagé.');
  }
  const seen = new Set();
  for (const line of lines) {
    if (line.unitId == null) throw new ApiError(400, 'Chaque décompte doit désigner une unité.');
    if (seen.has(line.unitId)) {
      throw new ApiError(400, 'La même unité est reliée deux fois à ce compteur partagé.');
    }
    seen.add(line.unitId);
    if (!(Number(line.unitPrice) > 0)) {
      throw new ApiError(400, "Chaque unité reliée doit avoir un tarif : c'est lui qui calcule ce que doit le locataire.");
    }
  }
}

/**
 * Crée un compteur partagé et ses décomptes en une fois. Les repères absents sont attribués dans
 * l'ordre (A, B, C…) ; ceux que l'utilisateur a saisis sont conservés tels quels, parce que
 * l'étiquette réellement collée sur le compteur prime sur celle que le logiciel aurait choisie.
 */
async function createShared(tenantId, userId, propertyId, scopeAgentId, data) {
  assertLines(data.lines);
  const conn = await pool.getConnection();
  try {
    await loadProperty(conn, tenantId, propertyId, scopeAgentId);
    await conn.beginTransaction();

    const parentId = await meters.insertMeter(conn, tenantId, userId, propertyId, {
      utilityType: data.utilityType,
      kind: 'compteur',
      unitId: null,
      paymentMode: data.paymentMode,
      meterNumber: data.meterNumber ?? null,
      startIndex: data.startIndex ?? 0,
      startIndexDate: data.startIndexDate,
      notes: data.notes ?? null,
      ...SHARED_DEFAULTS,
    });

    const taken = new Set();
    for (const line of data.lines) {
      const label = line.decompteLabel ? String(line.decompteLabel).trim().toUpperCase() : nextLabel(taken);
      taken.add(label);
      await meters.insertMeter(conn, tenantId, userId, propertyId, {
        utilityType: data.utilityType,
        kind: 'decompteur',
        unitId: line.unitId,
        parentMeterId: parentId,
        unitPrice: Number(line.unitPrice),
        decompteLabel: label,
        // Le numéro est celui du compteur partagé, jamais un numéro propre : l'appareil posé par
        // la SONEB ou la SBEE est unique, toutes les unités qu'il alimente portent le sien.
        meterNumber: data.meterNumber ?? null,
        startIndex: line.startIndex ?? 0,
        startIndexDate: line.startIndexDate ?? data.startIndexDate,
        notes: line.notes ?? null,
      });
    }

    await conn.commit();
    return getSetup(tenantId, propertyId, scopeAgentId);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Ajoute une unité à un compteur partagé déjà configuré, ou met à jour le tarif et le repère d'une
 * unité déjà reliée. Le compteur partagé lui-même se modifie par la route des compteurs.
 */
async function attachUnit(tenantId, userId, parentMeterId, scopeAgentId, data) {
  const conn = await pool.getConnection();
  try {
    const parent = await conn.query(
      `SELECT id, property_id, utility_type, kind, unit_id, status, meter_number FROM utility_meters
       WHERE id = :id AND tenant_id = :tenantId LIMIT 1`,
      { id: parentMeterId, tenantId },
    ).then(([rows]) => rows[0]);
    if (!parent) throw new ApiError(404, 'Compteur introuvable');
    await loadProperty(conn, tenantId, parent.property_id, scopeAgentId);
    if (parent.kind !== 'compteur' || parent.unit_id != null) {
      throw new ApiError(400, "Ce compteur n'est pas un compteur partagé : on ne peut pas y relier d'unité.");
    }
    if (parent.status !== 'actif') throw new ApiError(400, "Ce compteur n'est plus en service.");
    assertLines([data]);

    const taken = await conn.query(
      `SELECT decompte_label FROM utility_meters
       WHERE parent_meter_id = :id AND tenant_id = :tenantId AND status = 'actif' AND decompte_label IS NOT NULL`,
      { id: parentMeterId, tenantId },
    ).then(([rows]) => new Set(rows.map((r) => r.decompte_label)));

    await conn.beginTransaction();
    const id = await meters.insertMeter(conn, tenantId, userId, parent.property_id, {
      utilityType: parent.utility_type,
      kind: 'decompteur',
      unitId: data.unitId,
      parentMeterId: parentMeterId,
      unitPrice: Number(data.unitPrice),
      decompteLabel: data.decompteLabel ? String(data.decompteLabel).trim().toUpperCase() : nextLabel(taken),
      // Comme à la création : l'unité reprend le numéro du compteur qui l'alimente.
      meterNumber: parent.meter_number ?? null,
      startIndex: data.startIndex ?? 0,
      startIndexDate: data.startIndexDate,
      notes: data.notes ?? null,
    });
    await conn.commit();
    return meters.getMeterById(id);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  getSetup,
  createShared,
  attachUnit,
  // Exportés pour les tests : l'attribution des repères est la seule logique non triviale ici.
  labelForIndex,
  nextLabel,
};
