'use strict';

const { Router } = require('express');
const healthRoutes = require('./health');
const authRoutes = require('./auth');
const contactRoutes = require('./contact');
const employeeRoutes = require('./employees');
const renterRoutes = require('./renters');
const leaseRoutes = require('./leases');
const inspectionCatalogRoutes = require('./inspectionCatalog');
const inspectionToolsRoutes = require('./inspectionTools');
const settingsRoutes = require('./settings');
const propertyRoutes = require('./properties');
const ownerRoutes = require('./owners');
const noteRoutes = require('./notes');
const complaintRoutes = require('./complaints');
const relanceRoutes = require('./relances');
const accountingRoutes = require('./accounting');
const accountingIncomesRoutes = require('./accountingIncomes');
const chargeRoutes = require('./charges');
const assistantRoutes = require('./assistant');
const utilityReadingRoutes = require('./utilityReadings');
const paymentOrderRoutes = require('./payments');
const dashboardRoutes = require('./dashboard');
const portalRoutes = require('./portal');
const ownerPortalRoutes = require('./ownerPortal');
const taskRoutes = require('./tasks');
const chatRoutes = require('./chat');
const planningRoutes = require('./planning');
const historyRoutes = require('./history');
const marketplaceRoutes = require('./marketplace');
const salePropertyRoutes = require('./saleProperties');
const payslipRoutes = require('./payslips');
const marketplaceAccountRoutes = require('./marketplaceAccounts');
const documentRoutes = require('./documents');
const documentVerificationRoutes = require('./documentVerification');
const paymentLinkRoutes = require('./paymentLinks');
const fedapayCollectRoutes = require('./fedapayCollect');
const receiptShareRoutes = require('./receiptShare');
const complaintTrackingRoutes = require('./complaintTracking');
const glAccountsRoutes = require('./gl/glAccounts');
const glJournalsRoutes = require('./gl/glJournals');
const glFiscalYearsRoutes = require('./gl/glFiscalYears');
const glPostingRulesRoutes = require('./gl/glPostingRules');
const glEntriesRoutes = require('./gl/glEntries');
const glReportsRoutes = require('./gl/glReports');
const glNotificationsRoutes = require('./gl/glNotifications');
const glActivationRoutes = require('./gl/glActivation');
const glBankReconciliationRoutes = require('./gl/glBankReconciliation');
const glSettingsRoutes = require('./gl/glSettings');
const glIrfRoutes = require('./gl/glIrf');
const glVatRoutes = require('./gl/glVat');
const glPayrollLiabilitiesRoutes = require('./gl/glPayrollLiabilities');
const fileRoutes = require('./files');
const billingRoutes = require('./billing');
const adminRoutes = require('./admin');
const pushRoutes = require('./push');
const config = require('../config/env');
const { requireAuth } = require('../middleware/auth');
const { requireFeature, enforceActiveSubscription } = require('../services/entitlements');

const router = Router();

// Coupure d'abonnement appliquée côté serveur à toutes les routes d'entreprise (voir OPEN_PREFIXES).
router.use(enforceActiveSubscription);

router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
// Formulaire de contact public (page d'accueil) : aucune authentification, aucun tenant.
router.use('/contact', contactRoutes);
// Signalement d'un écran en erreur par le navigateur (suivi des erreurs du back-office).
router.use('/client-errors', require('./clientErrors'));
// Fichiers téléversés authentifiés (photos, justificatifs, cachets/
// signatures, avatars — étape 49, audit sécurité) : `requireAuth` posé DANS
// `files.js` lui-même, pas de piège d'ordre de montage particulier ici.
router.use('/files', fileRoutes);
router.use('/employees', employeeRoutes);
router.use('/properties', propertyRoutes);
router.use('/owners', ownerRoutes);
router.use('/notes', noteRoutes);
router.use('/renters', renterRoutes);
// Import en masse depuis Excel (propriétaires, logements, locataires) — DG uniquement.
router.use('/import', require('./bulkImport'));
router.use('/leases', leaseRoutes);
router.use('/inspection-catalog', inspectionCatalogRoutes);
router.use('/inspections', inspectionToolsRoutes);
router.use('/complaints', complaintRoutes);
router.use('/relances', relanceRoutes);
// Abonnement : jamais derrière requireFeature (une entreprise expirée doit pouvoir renouveler).
router.use('/billing', billingRoutes);
router.use('/admin', adminRoutes);
router.use('/accounting/incomes', accountingIncomesRoutes);
router.use('/accounting', accountingRoutes);
router.use('/charges', chargeRoutes);
router.use('/sale-properties', salePropertyRoutes);
router.use('/payslips', payslipRoutes);
// Assistant IA reporté à une version ultérieure (ASSISTANT_FEATURE_ENABLED=true pour le réactiver).
if (config.features.assistant) router.use('/assistant', assistantRoutes);
// Portail locataire (lien secret, pas de compte employé) : `/portal/:token/*`.
// DOIT être monté avant `utilityReadingRoutes` ci-dessous : ce dernier n'a pas
// de préfixe (monté à la racine de /api) et exige `requireAuth` dès son entrée,
// sans condition de chemin — toute route montée après lui qui ne matche aucun
// préfixe déjà consommé plus haut se retrouverait forcée par l'auth employé
// avant même d'atteindre son propre routeur (bug constaté : 401 systématique).
router.use('/portal', portalRoutes);
// Portail propriétaire (étape 13, idée n°1) : même piège que ci-dessus, doit
// aussi être monté avant `utilityReadingRoutes`.
router.use('/owner-portal', ownerPortalRoutes);
// Tableau de bord « Mes tâches » (comptable/agent, étape 18) : même piège
// que ci-dessus, doit aussi être monté avant `utilityReadingRoutes`.
router.use('/tasks', taskRoutes);
// Discussion interne un-à-un : authentifiée, même piège de montage (avant `utilityReadingRoutes`).
router.use('/chat', chatRoutes);
// Planning (objectifs OKR, tâches Kanban/calendrier ; remplace les tâches assignées) : même piège, même raison.
router.use('/planning', planningRoutes);
// Historique personnel (comptable/agent, étape 18) : même piège, même raison.
router.use('/history', historyRoutes);
// Marketplace : sa route `/public/:tenantId` est PUBLIQUE (aucune auth) —
// même piège que ci-dessus, doit être montée avant `utilityReadingRoutes`.
router.use('/marketplace', marketplaceRoutes);
// Comptes Quick Immo (grand public, site externe séparé) : entièrement
// public/self-service, même piège, même raison.
router.use('/marketplace-accounts', marketplaceAccountRoutes);
// Compteurs de téléchargement / réinitialisation (espace employé, étape 29) :
// même piège que ci-dessus, doit être monté avant `utilityReadingRoutes`.
router.use('/documents', documentRoutes);
// Vérification publique d'authenticité par code (étape 29) : PUBLIQUE, aucune
// auth — même piège, doit être montée avant `utilityReadingRoutes`.
router.use('/verify', documentVerificationRoutes);
// Page publique de paiement (lien généré par le personnel) :
// PUBLIQUE, aucune auth — même piège, mêmes raisons.
router.use('/pay', paymentLinkRoutes);
// Encaissement FedaPay (retour client + webhook signé) : PUBLIQUES, même piège de montage que ci-dessus.
router.use(fedapayCollectRoutes);
// Lien de partage direct d'une quittance (WhatsApp) : PUBLIQUE, aucune auth —
// même piège que ci-dessus, doit être montée avant `utilityReadingRoutes`.
// Préfixe dédié `/recu` (pas `/documents/share`) pour ne jamais dépendre de
// l'ordre de montage par rapport à `documentRoutes` ci-dessus (authentifié).
router.use('/recu', receiptShareRoutes);
// Suivi d'une plainte par le locataire (jeton propre à la plainte) : PUBLIQUE, même piège de montage.
router.use('/complaint-tracking', complaintTrackingRoutes);
// Relevé de compteurs par immeuble (étape 9bis) : routes /properties/:id/utility-*
// et /utility-batches/* — montées à la racine de /api (permission `charges`).
// Paiements sortants FedaPay (authentifié) — monté avant `utilityReadingRoutes`, même piège que ci-dessus.
router.use('/payments', paymentOrderRoutes);
router.use(utilityReadingRoutes);
// Charges locatives, étape 1/5 : parc de compteurs et décompteurs — routes /properties/:id/meters
// et /meters/*, montées à la racine de /api comme ci-dessus (permission `charges`).
router.use(require('./utilityMeters'));
// Charges locatives, étape 2 : le cycle mensuel (factures de la régie, recharges, relevés).
router.use(require('./utilityMeterCycle'));
router.use('/settings', settingsRoutes);
router.use('/dashboard', dashboardRoutes);
// Notifications push navigateur : tous rôles connectés (chacun gère l'abonnement de son appareil).
router.use('/push', pushRoutes);
// Module comptabilité SYSCOHADA (espace Comptabilité avancée, livrable 6) —
// authentifié, aucun piège de montage (pas de préfixe public en dessous).
router.use('/gl', requireAuth, requireFeature('advanced_accounting'));
router.use('/gl/accounts', glAccountsRoutes);
router.use('/gl/journals', glJournalsRoutes);
router.use('/gl/fiscal-years', glFiscalYearsRoutes);
router.use('/gl/posting-rules', glPostingRulesRoutes);
router.use('/gl/entries', glEntriesRoutes);
router.use('/gl/reports', glReportsRoutes);
router.use('/gl/notifications', glNotificationsRoutes);
router.use('/gl/activation', glActivationRoutes);
router.use('/gl/bank-reconciliations', glBankReconciliationRoutes);
router.use('/gl/settings', glSettingsRoutes);
router.use('/gl/irf', glIrfRoutes);
router.use('/gl/vat', glVatRoutes);
router.use('/gl/payroll-liabilities', glPayrollLiabilitiesRoutes);

module.exports = router;
