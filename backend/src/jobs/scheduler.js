'use strict';

/**
 * Tâches planifiées (node-cron) — section 6 du cahier des charges. Démarré
 * UNE FOIS au lancement du serveur (voir server.js). Sûr en mono-instance
 * uniquement (confirmé : `compose.prod.yml` n'a pas de `replicas`, comme les
 * migrations au démarrage du conteneur, étape 12b) — sur plusieurs instances,
 * chaque processus déclencherait son propre cron, dupliquant notifications et
 * écritures. Si le déploiement passe un jour à plusieurs instances, ce
 * scheduler devra être déplacé vers un processus dédié unique.
 *
 * Heures choisies en Afrique/Porto-Novo = UTC toute l'année (pas de
 * changement d'heure au Bénin) — le serveur tourne en UTC (voir mémoire
 * projet : "DB is WAT but mislabeled UTC"), donc une heure UTC ici correspond
 * directement à l'heure locale réelle.
 */

const cron = require('node-cron');
const logger = require('../utils/logger');
const { recordError } = require('../services/errorTracker');
const { runMonthlyRentDigest } = require('./monthlyRentDigest');
const { runPaymentStatusJob } = require('./paymentStatusJob');
const { runDailyArrearsDigest } = require('./dailyArrearsDigest');
const { runBalanceAlertJob } = require('./balanceAlertJob');
const { runClosingReminderJob } = require('./closingReminderJob');
const { runUtilityAlertsJob } = require('./utilityAlertsJob');
const { runUtilityMeterCycleJob } = require('./utilityMeterCycleJob');
const { runAssistantPurgeJob } = require('./assistantPurgeJob');
const { runFiscalYearExpiryJob } = require('./fiscalYearExpiryJob');
const { runSubscriptionJob, runSubscriptionReconciliation } = require('./subscriptionJob');
const { runWelcomeEmailJob } = require('./welcomeEmailJob');
const { runRegistrationCleanupJob } = require('./registrationCleanupJob');

function runSafely(label, fn) {
  return async () => {
    const startedAt = Date.now();
    try {
      await fn();
      logger.info(`Tâche planifiée terminée : ${label}`, { durationMs: Date.now() - startedAt });
    } catch (err) {
      logger.error(`Tâche planifiée en échec : ${label}`, { error: err.message, stack: err.stack });
      // Une relance ou une échéance d'abonnement qui ne part pas est invisible pour l'utilisateur :
      // remontée dans le back-office (onglet « Erreurs ») + alerte e-mail.
      await recordError({ kind: 'job', error: err, location: label });
    }
  };
}

let started = false;

function startScheduler() {
  if (started) return; // idempotent : un seul appel doit réellement programmer les tâches.
  started = true;

  // 07h05, le 1er de chaque mois — loyers attendus.
  cron.schedule('5 7 1 * *', runSafely('résumé mensuel des loyers attendus', runMonthlyRentDigest));
  // 07h00 chaque jour — relances impayés.
  cron.schedule('0 7 * * *', runSafely('liste quotidienne des relances', runDailyArrearsDigest));
  // 06h00 chaque jour — filet de sécurité balance.
  cron.schedule('0 6 * * *', runSafely('alerte de balance déséquilibrée', runBalanceAlertJob));
  // 07h10 chaque jour — rappel de clôture mensuelle.
  cron.schedule('10 7 * * *', runSafely('rappel de clôture mensuelle', runClosingReminderJob));
  // 07h20 chaque jour — alertes du suivi des charges SONEB/SBEE.
  cron.schedule('20 7 * * *', runSafely('alertes du suivi des charges SONEB/SBEE', runUtilityAlertsJob));
  // 07h25 chaque jour — rappels du cycle des compteurs gérés (charges locatives, étape 2) : le job
  // ne notifie QUE les entreprises dont c'est le jour de facture ou le jour de relevé, chacun
  // réglable (`tenants.utility_invoice_day` / `utility_reading_day`).
  cron.schedule('25 7 * * *', runSafely('rappels du cycle des charges locatives', runUtilityMeterCycleJob));
  // 03h00 chaque jour, heure creuse — purge des conversations de l'assistant IA (complète la purge opportuniste).
  cron.schedule('0 3 * * *', runSafely("purge des conversations de l'assistant IA", runAssistantPurgeJob));
  // 07h15 chaque jour — rappel de fin d'exercice comptable (module SYSCOHADA).
  cron.schedule('15 7 * * *', runSafely("rappel de fin d'exercice comptable", runFiscalYearExpiryJob));
  cron.schedule('30 6 * * *', runSafely('expiration et rappels des abonnements', runSubscriptionJob));
  cron.schedule('*/10 * * * *', runSafely('réconciliation des paiements d’abonnement', runSubscriptionReconciliation));
  // Chaque minute — email de bienvenue, ~2 minutes après la vérification d'email (demande
  // utilisateur, 2026-10-18). Fréquence fine : le délai annoncé (« dans 2 minutes ») doit rester
  // précis, pas une fenêtre d'une heure.
  cron.schedule('* * * * *', runSafely("email de bienvenue (inscription)", runWelcomeEmailJob));
  // Chaque minute — relecture du statut des paiements sortants FedaPay en cours (le serveur ne croit jamais un statut externe).
  cron.schedule('* * * * *', runSafely('suivi des paiements sortants', runPaymentStatusJob));
  // Toutes les heures — inscriptions jamais vérifiées après 24h : nettoyage.
  cron.schedule('0 * * * *', runSafely('nettoyage des inscriptions abandonnées', runRegistrationCleanupJob));

  logger.info('Tâches planifiées (node-cron) démarrées : 13 tâches actives');
}

module.exports = { startScheduler };
