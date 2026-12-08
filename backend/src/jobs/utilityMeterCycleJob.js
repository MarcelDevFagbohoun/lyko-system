'use strict';

/**
 * Charges locatives, étape 2/5 : les deux rappels du mois (spécification du 2026-12-07).
 *
 *   « Le 25 : saisir les factures de la régie »  → `tenants.utility_invoice_day` (défaut 25)
 *   « Le jour de relevé : relever les décompteurs » → `tenants.utility_reading_day`
 *                                                     (défaut 0 = le dernier jour du mois)
 *   « … et vérifier les compteurs ENREGISTRÉS »     → même jour : l'agent passe une seule fois
 *                                                     devant le bien (étape 4)
 *
 * Les deux jours sont RÉGLABLES par entreprise, comme le demande la spécification : ce job tourne
 * chaque matin et ne notifie que les entreprises dont c'est le jour, et seulement s'il reste
 * vraiment quelque chose à faire. Dédoublonné sur (entreprise, type, jour), comme les autres
 * digests : un redémarrage du serveur ne renvoie pas la notification.
 */

const { pool } = require('../config/db');
const { listActiveTenantIds } = require('../services/entitlements');
const { notifyDg } = require('../services/gl/glNotificationService');
const { countPendingChecks } = require('../services/utilityMeterChecks');
const logger = require('../utils/logger');

const INVOICE_TYPE = 'utility_invoice_day';
const READING_TYPE = 'utility_reading_day';
const CHECK_TYPE = 'utility_check_day';

/** Le dernier jour du mois d'une date AAAA-MM-JJ. */
function lastDayOfMonth(isoDay) {
  const [y, m] = isoDay.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Est-ce aujourd'hui le jour configuré ? `0` signifie « le dernier jour du mois ». Un jour réglé au
 * 31 dans un mois de 30 jours tombe le dernier jour : sinon le rappel sauterait quatre mois par an.
 */
function isConfiguredDay(configured, isoDay) {
  const day = Number(isoDay.slice(8, 10));
  const last = lastDayOfMonth(isoDay);
  const target = !configured || Number(configured) > last ? last : Number(configured);
  return day === target;
}

/** Ce qui reste à faire ce mois-là sur les compteurs gérés d'une entreprise. */
async function countPending(tenantId, month) {
  const [[row]] = await pool.query(
    `SELECT
       SUM(m.kind = 'compteur' AND m.payment_mode = 'postpaye'
           AND NOT EXISTS (SELECT 1 FROM utility_meter_invoices i
                           WHERE i.meter_id = m.id AND i.period_month = :month AND i.doc_type = 'facture')) AS invoices_missing,
       SUM(m.kind = 'decompteur'
           AND NOT EXISTS (SELECT 1 FROM utility_meter_readings r
                           WHERE r.meter_id = m.id AND r.period_month = :month)) AS readings_missing,
       COUNT(DISTINCT m.property_id) AS properties
     FROM utility_meters m
     WHERE m.tenant_id = :tenantId AND m.status = 'actif'
       AND (m.kind = 'decompteur' OR m.billing_owner = 'entreprise')`,
    { tenantId, month },
  );
  return {
    invoicesMissing: Number(row?.invoices_missing ?? 0),
    readingsMissing: Number(row?.readings_missing ?? 0),
    properties: Number(row?.properties ?? 0),
  };
}

/** `true` si ce rappel est déjà parti aujourd'hui (dédoublonnage explicite, comme les autres digests). */
async function alreadySentToday(tenantId, type, today) {
  const [rows] = await pool.query(
    'SELECT id FROM gl_notifications WHERE tenant_id = :tenantId AND type = :type AND DATE(created_at) = :today LIMIT 1',
    { tenantId, type, today },
  );
  return !!rows[0];
}

// `tenantIds` / `today` : uniquement pour les tests (cibler un cabinet jetable et fixer la date) —
// le planificateur appelle sans argument : toutes les entreprises, aujourd'hui.
async function runUtilityMeterCycleJob({ tenantIds = null, today = new Date().toISOString().slice(0, 10) } = {}) {
  const tenants = tenantIds ?? (await listActiveTenantIds());
  const month = today.slice(0, 7);
  let notified = 0;

  for (const tenantId of tenants) {
    try {
      const [[settings]] = await pool.query(
        'SELECT utility_invoice_day, utility_reading_day FROM tenants WHERE id = :id LIMIT 1',
        { id: tenantId },
      );
      if (!settings) continue;

      const isInvoiceDay = isConfiguredDay(settings.utility_invoice_day, today);
      const isReadingDay = isConfiguredDay(settings.utility_reading_day, today);
      if (!isInvoiceDay && !isReadingDay) continue;

      const pending = await countPending(tenantId, month);

      if (isInvoiceDay && pending.invoicesMissing > 0 && !(await alreadySentToday(tenantId, INVOICE_TYPE, today))) {
        const n = pending.invoicesMissing;
        await notifyDg(pool, {
          tenantId,
          type: INVOICE_TYPE,
          message: `Factures SBEE/SONEB à saisir : ${n} compteur${n > 1 ? 's' : ''} géré${n > 1 ? 's' : ''} sans facture ce mois-ci — voir Charges → À faire`,
          entityTable: 'tenants',
          entityId: tenantId,
        });
        notified += 1;
      }

      // Compteurs enregistrés (étape 4) : la vérification se fait le même jour que les relevés,
      // puisque c'est la même tournée — mais elle a son propre rappel, pour que le message dise
      // précisément ce qui reste.
      if (isReadingDay) {
        const checksMissing = await countPendingChecks(tenantId, month);
        if (checksMissing > 0 && !(await alreadySentToday(tenantId, CHECK_TYPE, today))) {
          await notifyDg(pool, {
            tenantId,
            type: CHECK_TYPE,
            message: `Compteurs enregistrés à vérifier : ${checksMissing} pas encore contrôlé${checksMissing > 1 ? 's' : ''} ce mois-ci (à jour, impayé ou coupé) — voir Charges → À faire`,
            entityTable: 'tenants',
            entityId: tenantId,
          });
          notified += 1;
        }
      }

      if (isReadingDay && pending.readingsMissing > 0 && !(await alreadySentToday(tenantId, READING_TYPE, today))) {
        const n = pending.readingsMissing;
        await notifyDg(pool, {
          tenantId,
          type: READING_TYPE,
          message: `Relevés à faire : ${n} décompteur${n > 1 ? 's' : ''} pas encore relevé${n > 1 ? 's' : ''} ce mois-ci — voir Charges → À faire`,
          entityTable: 'tenants',
          entityId: tenantId,
        });
        notified += 1;
      }
    } catch (err) {
      logger.error('Échec des rappels du cycle des charges', { tenantId, error: err.message });
    }
  }
  return { notified };
}

module.exports = { runUtilityMeterCycleJob, isConfiguredDay, countPending };
