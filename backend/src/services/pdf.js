'use strict';

const { parseActivities } = require('../utils/activities');

const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { EXPENSE_CATEGORIES } = require('../constants/expenses');
const { UTILITY_TYPES, chargeLabelOf } = require('../constants/charges');
const { resolveRoleLabels } = require('../constants/roles');
const { OPENING_DEBT_TYPE_LABELS } = require('../constants/openingDebt');
const { paymentPeriodKey, periodEndOf } = require('./rentTracking');
const config = require('../config/env');
const D = require('./pdfDesign');
const { parseContractBlocks } = require('./leaseContractTemplate');

const EXPENSE_CATEGORY_LABELS = Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c.key, c.label]));
const UTILITY_TYPE_LABELS = Object.fromEntries(UTILITY_TYPES.map((t) => [t.key, t.label]));

// Charte graphique alignée sur celle de l'application (frontend/tailwind.config.ts)
// — mêmes tokens sémantiques, pour qu'un PDF généré ressemble à un écran de
// Africa Immo Management plutôt qu'à un document généré à part avec ses propres couleurs.
const PRIMARY = '#0B2A5B';
const PRIMARY_BG = '#EAF0FB';
const PRIMARY_BORDER = '#C5D3EE';
const INK = '#0F172A';
const INK_SOFT = '#334155';
const MUTED = '#5B6B82';
const FAINT = '#94A3B8';
const BORDER = '#E2E8F0';
const BORDER_STRONG = '#CBD5E1';
const SURFACE_MUTED = '#F1F5F9';
const SUCCESS_FG = '#047857';
const DANGER_FG = '#B91C1C';
const WARNING_FG = '#B45309';

// Refonte demandée par l'utilisateur (« pas professionnel du tout ») : texte
// courant/titres en Helvetica (moderne, sobre), mais tout ce qui est un
// CHIFFRE — montants, dates, numéros de référence, RCCM/IFU, téléphones — en
// Courier (l'équivalent Courier New des 14 polices standard PDF, aucune
// police à embarquer) pour l'alignement tabulaire propre des factures/relevés,
// à la manière des factures Stripe/Apple plutôt qu'un simple document Word.
const FONT_SANS = 'Helvetica';
const FONT_SANS_BOLD = 'Helvetica-Bold';
const FONT_MONO = 'Helvetica';
const FONT_MONO_BOLD = 'Helvetica-Bold';

const UPLOADS_ROOT = path.join(__dirname, '../../uploads');

// Marge basse volontairement plus grande que les autres côtés : le pied de
// page (bande de séparation + texte, dessinée à des coordonnées absolues
// autour de y=772-790) doit toujours rester SOUS la zone où PDFKit
// enchaîne automatiquement les pages pour un texte trop long — sans cette
// marge, un texte libre long (ex. contrat personnalisé du DG) peut se
// terminer juste au-dessus du pied de page et le chevaucher visuellement
// avant que PDFKit ne bascule à la page suivante (bug constaté en testant
// sur le vrai contrat de KIko Store).
const PAGE_MARGINS = { top: 50, bottom: 75, left: 50, right: 50 };

const MONTHS_FR = [
  'janvier', 'février', 'mars', 'avril', 'mai', 'juin',
  'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre',
];

function formatMonthLabel(yearMonth) {
  const [y, m] = yearMonth.split('-').map(Number);
  return `${MONTHS_FR[m - 1]} ${y}`;
}

/**
 * Un texte collé depuis Word/Google Docs (ou saisi sur Windows) porte souvent
 * des fins de ligne "\r\n" ; PDFKit ne les traite pas comme un simple retour
 * à la ligne et dessine le "\r" comme un glyphe visible (rendu « Ð » avec les
 * polices standard) — un caractère parasite après chaque ligne. À appliquer à
 * tout texte libre saisi par l'utilisateur avant de le passer à `doc.text()`.
 */
function normalizeLineBreaks(text) {
  return typeof text === 'string' ? text.replace(/\r\n?/g, '\n') : text;
}

// Les requêtes appelantes aliasent parfois les colonnes du bien joint en
// `property_label`/`property_address`, parfois en `label`/`address` : on
// accepte les deux pour ne pas dépendre d'une convention SQL précise.
function propertyLabel(property) {
  return property.property_label ?? property.label ?? property.designation_custom ?? property.designation ?? 'Bien';
}
function propertyAddress(property) {
  return property.property_address ?? property.address;
}

function formatDateFr(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS_FR[m - 1]} ${y}`;
}

/** Bail non-calendaire : « le premier jour de » (0) ou « N jours après le début de ». */
function rentDueOffsetPhrase(offsetDays) {
  const n = Number(offsetDays) || 0;
  if (n === 0) return 'le premier jour de';
  return `${n} jour${n > 1 ? 's' : ''} après le début de`;
}

/**
 * Libellé d'une période de loyer (étape 2c) : « octobre 2026 » pour une clé calendaire 'AAAA-MM',
 * « du 05 octobre au 04 novembre 2026 » pour une clé non-calendaire 'AAAA-MM-JJ' (début de période,
 * voir `rentTracking.js`) — l'année n'est répétée que si la période chevauche deux années.
 */
function formatPeriodLabel(periodKey) {
  if (/^\d{4}-\d{2}$/.test(periodKey)) return formatMonthLabel(periodKey);
  const end = periodEndOf(periodKey);
  const start = formatDateFr(periodKey);
  return `du ${periodKey.slice(0, 4) === end.slice(0, 4) ? start.slice(0, -5) : start} au ${formatDateFr(end)}`;
}

// Format jour/mois/année (JJ/MM/AAAA) — spécifiquement pour la date de
// téléchargement dans le pied de page (demande directe de l'utilisateur :
// « il faut toujours mettre le jour/mois/année de téléchargement des
// documents »), à ne pas confondre avec `formatDateFr` (mois en lettres),
// utilisé partout ailleurs pour des dates métier (paiement, échéance...).
function formatDateSlash(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
}

/**
 * Heure d'un horodatage serveur (`DATETIME`, ex. `receipts.issued_at`) au
 * format « HH:MM » — MÊME piège que `frontend/lib/utils.ts` `formatTimeOfDay` :
 * le pool MySQL (`timezone: 'Z'`) étiquette ces horodatages en UTC alors
 * qu'ils sont déjà en heure locale (WAT) ; on relit donc les heures/minutes
 * en UTC (`getUTCHours`/`getUTCMinutes`) plutôt que la conversion locale du
 * process Node, sous peine d'un décalage à l'affichage.
 */
function formatTimeHm(date) {
  const h = String(date.getUTCHours()).padStart(2, '0');
  const m = String(date.getUTCMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

// `toLocaleString('fr-FR')` insère une espace fine insécable (U+202F) comme
// séparateur de milliers ; les polices standards PDF (Helvetica/WinAnsi) ne
// savent pas la représenter et affichent un artefact. On formate donc à la
// main avec une espace ASCII normale, sûre dans un PDF.
function formatFcfa(amount) {
  const n = Math.round(Number(amount));
  const grouped = Math.abs(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${n < 0 ? '-' : ''}${grouped} FCFA`;
}

/**
 * En-tête commun : fine barre d'accent en tête de page (touche « letterhead »
 * qui manquait totalement), logo (si présent), nom du cabinet, puis la ligne
 * d'identité légale (RCCM/IFU/téléphone) en Courier — ce sont des CODES, pas
 * du texte, ils bénéficient de l'alignement en chiffres fixes.
 */
function drawHeader(doc, tenant, opts = {}) {
  return D.drawBanner(doc, tenant, { title: opts.title ?? '', subtitle: opts.subtitle ?? null, meta: opts.meta ?? [], light: opts.light === true });
}

/**
 * Pied de page, sur TOUTES les pages (pas seulement la dernière comme avant
 * la refonte — un document de plusieurs pages n'avait aucun repère sur les
 * pages intermédiaires). Nécessite `bufferPages: true` à la création du
 * document ; à appeler une seule fois, juste avant `doc.end()`. Affiche
 * TOUJOURS la date de téléchargement (JJ/MM/AAAA, demande directe de
 * l'utilisateur) — les PDF de ce module n'étant jamais stockés mais générés
 * à la demande, cette date est simplement celle du jour, la même sur
 * chaque page d'un même document.
 */
/**
 * `verificationCode` (étape 29) : uniquement pour les documents remis à un
 * locataire/propriétaire via son portail (quittance, attestation, relevé
 * propriétaire) — jamais pour le PV de sortie ou le rapport comptable
 * (aucune remise à un tiers, aucune raison de vérification publique).
 * Ajoute une seconde ligne sous le pied de page existant plutôt que d'y
 * insérer le code : la marge basse (75pt) a été dimensionnée avec de la
 * marge, largement assez pour une ligne de plus sans chevaucher le contenu.
 */
function drawFooter(doc, { verificationCode } = {}) {
  D.finishDocument(doc, {
    verificationCode,
    frontendHost: config.frontendUrl.replace(/^https?:\/\//, ''),
    downloadDate: formatDateSlash(new Date().toISOString().slice(0, 10)),
  });
}

/** Carte à coins arrondis (fond doux, bordure fine) pour les blocs de
 * synthèse — remplace les anciens rectangles à angles vifs, plus « logiciel
 * pro » que « document Word ». */
function drawPanel(doc, x, y, width, height, { fill = SURFACE_MUTED, stroke = BORDER } = {}) {
  doc.roundedRect(x, y, width, height, 8).fillAndStroke(fill, stroke);
}

/** Une ligne libellé:valeur à l'intérieur d'un panneau de synthèse — libellé
 * discret à gauche, valeur en chiffres (Courier) à droite. */
function drawPanelRow(doc, label, value, x, y, { labelWidth = 280, valueWidth = 180, valueColor = INK, fontSize = 10 } = {}) {
  doc.font(FONT_SANS).fontSize(fontSize).fillColor(MUTED).text(label, x, y, { width: labelWidth });
  doc
    .font(FONT_MONO_BOLD)
    .fontSize(fontSize)
    .fillColor(valueColor)
    .text(value, x + labelWidth, y, { width: valueWidth, align: 'right' });
}

/** Carte de cachet de l'émetteur (employé qui a encaissé, sinon cachet de l'entreprise) — plus de
 * signature téléversée séparément (demande utilisateur, 2026-11-02) : seul le cachet subsiste. */
function issuerCard(tenant, issuer, title) {
  return {
    title,
    name: issuer ? `${issuer.first_name} ${issuer.last_name}` : tenant.company_name,
    role: issuer ? resolveRoleLabels(tenant)[issuer.role] ?? issuer.role : null,
    stampFile: D.imageIfExists(issuer?.stamp_path || tenant.stamp_path),
  };
}

/**
 * Gabarit commun des reçus (quittance, reçu d'entrée, fiche de paie, avis de paiement, reçu de charges) —
 * même mise en page partout : bandeau, mention, parties, détail en tableau, montant principal, montant en
 * lettres, note, signature. `lines` : { columns, rows } ; `total` : { label, amount } ; `wordsPrefix` : début de
 * la phrase « Arrêté … à la somme de ».
 */
function renderReceiptDocument(res, { tenant, filename, title, subtitle, meta, intro, partiesLabel = 'Parties', parties, detailLabel = 'Détail', lines, total, wordsPrefix, note, signatureTitle, issuer, verificationCode, extraRows = null, extraSectionLabel = null, showPaidBadge = false }) {
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  doc.pipe(res);

  let y = D.drawPlainHeader(doc, tenant, { title, subtitle, meta });
  if (intro) {
    doc.font(D.F.SANS).fontSize(9.5).fillColor(D.C.INK_SOFT).text(intro.prefix, D.LEFT, y, { continued: true });
    doc.font(D.F.BOLD).fillColor(D.C.INK).text(intro.bold);
    y = doc.y + 18;
  }
  y = D.drawPlainSection(doc, y, partiesLabel);
  y = D.drawInfoGrid(doc, y, parties, { light: true });
  y = D.drawPlainAmount(doc, y, total.label, total.amount);
  y = D.drawPlainSection(doc, y, detailLabel);
  y = D.drawPlainTable(doc, y, lines.columns, lines.rows);
  if (extraRows) {
    if (extraSectionLabel) y = D.drawPlainSection(doc, y + 6, extraSectionLabel);
    y = D.drawPlainTable(doc, y, extraRows.columns, extraRows.rows);
  }
  y = D.drawPlainTotal(doc, y, total.label, total.amount);
  y = D.drawWordsLine(doc, y, total.raw, wordsPrefix, { color: D.C.DANGER }); // phrase « Arrêtée la présente… » en rouge
  if (note) y = D.drawPlainNote(doc, y + 2, note);
  // Tampon « PAYÉ » (demande utilisateur, 2026-11-11) : dessiné par `drawSignatureCards` lui-même, EN
  // DESSOUS du vrai cachet/signature (`paidStamp` sur la carte), pour que ceux-ci restent bien visibles
  // par-dessus. Ne réserve aucun espace vertical en plus de la carte elle-même.
  y = D.drawSignatureCards(doc, y, [{ ...issuerCard(tenant, issuer, signatureTitle), paidStamp: showPaidBadge }], { section: false, plain: true });

  drawFooter(doc, { verificationCode });
  doc.end();
}

/**
 * Quittance de loyer (un paiement = une quittance). Deuxième refonte demandée
 * par l'utilisateur, référence cette fois un modèle de facture professionnel
 * (logo+société / gros titre+date sur la même ligne, bloc identité/bloc
 * destinataire, tableau à en-tête colorée, total mis en évidence dans une
 * barre pleine couleur, note, ligne de remerciement). Adapté au fait qu'une
 * quittance certifie un paiement DÉJÀ reçu (pas une facture à régler) :
 * aucun sous-total/TVA/remise (n'existe pas pour un loyer au Bénin), et
 * aucun bloc « comment payer » (sans objet ici) — remplacé par le
 * cachet déjà existant. Décisions explicites de l'utilisateur :
 * le bloc « adresse du cabinet » du modèle reste RCCM/IFU/téléphone (aucune
 * adresse en base), le bloc « informations de paiement » devient le
 * cachet (aucune coordonnée bancaire en base, et sans objet sur
 * une preuve de paiement déjà réglé).
 *
 * `issuer` : l'employé qui a réellement encaissé ce paiement précis
 * (`rent_payments.recorded_by`) — son cachet/son nom sont
 * apposés s'il les a téléversés (`/api/auth/my-profile`), sinon on retombe
 * sur ceux de l'entreprise (`tenant.stamp_path`), comme
 * avant cette fonctionnalité. Plus de « signature » séparée (demande
 * utilisateur, 2026-11-02).
 */
function streamReceiptPdf(res, { tenant, renter, property, lease, payment, receipt, issuer, verificationCode, openingDebt = null }) {
  // Bail calendaire : nom du mois ; bail non-calendaire : plage de dates réelle de la période
  // (étape 2c — `covers_month` y est NULL, voir migration 085).
  const periodKey = paymentPeriodKey(payment);
  const monthLabel = periodKey ? formatPeriodLabel(periodKey) : '—';
  // Date ET heure de DÉLIVRANCE de cette quittance (`receipts.issued_at`) — jamais la date du paiement.
  const issuedOn = formatDateFr(receipt.issued_at.toISOString().slice(0, 10));
  const issuedAt = `${issuedOn} à ${formatTimeHm(receipt.issued_at)}`;
  const method = PAYMENT_METHOD_LABELS[payment.payment_method] ?? payment.payment_method;
  // Impayés à l'entrée encore dus (demande utilisateur, 2026-11-12) : rappelés sur CETTE quittance
  // tant qu'il en reste, même si ce paiement précis n'y touche pas — jusqu'au règlement définitif.
  const openingDebtRows = openingDebtExtraRows(openingDebt);
  renderReceiptDocument(res, {
    tenant,
    filename: `${receipt.receipt_number}.pdf`,
    title: 'QUITTANCE DE LOYER',
    subtitle: `Période : ${monthLabel}`,
    // Heure incluse (pas seulement la date), comme dans la phrase d'intro juste en dessous — demande
    // utilisateur, 2026-11-11.
    meta: [['N° de reçu', receipt.receipt_number], verificationCode ? ['Code de vérification', verificationCode] : ['Délivrée le', issuedAt]],
    intro: { prefix: 'Quittance délivrée le ', bold: issuedAt },
    parties: [
      ['Locataire', `${renter.first_name} ${renter.last_name}`],
      ['Bien loué', `${propertyLabel(property)}${propertyAddress(property) ? ', ' + propertyAddress(property) : ''}`],
      ['Unité', property.unit_code ?? '—'],
      ['Bailleur / mandataire', tenant.company_name],
      ['Réglé par', method],
      ['Téléphone du locataire', renter.phone ?? '—'],
    ],
    detailLabel: 'Détail du règlement',
    lines: {
      columns: [
        { label: 'Désignation', width: 235 },
        { label: 'Période', width: 160 },
        { label: 'Montant', width: 100, align: 'right', bold: true },
      ],
      rows: [['Loyer', monthLabel, D.fcfa(payment.amount)]],
    },
    total: { label: 'Montant reçu', amount: D.fcfa(payment.amount), raw: payment.amount },
    wordsPrefix: 'Arrêtée la présente quittance à la somme de',
    note:
      `L'entreprise ${tenant.company_name} certifie avoir reçu de ${renter.first_name} ${renter.last_name} ` +
      `la somme ci-dessus au titre du loyer de ${propertyLabel(property)}, pour la période mentionnée. Merci pour votre confiance.`,
    signatureTitle: 'Le bailleur / mandataire',
    // Tampon « PAYÉ » activable par employé (demande utilisateur, 2026-11-11) : la quittance affiche
    // toujours le cachet de celui qui a réellement encaissé (`issuer`), donc c'est SON réglage
    // personnel qui décide — jamais celui de qui télécharge ensuite. `issuer` est toujours renseigné
    // ici (vient de `rent_payments.recorded_by`), mais on se protège d'un `null` par défaut.
    showPaidBadge: issuer ? issuer.show_paid_stamp !== 0 : true,
    issuer,
    verificationCode,
    extraRows: openingDebtRows,
    extraSectionLabel: openingDebtRows ? "Impayés à l'entrée encore dus" : null,
  });
}

/**
 * Tableau des impayés à l'entrée encore dus, pour `extraRows` de `streamReceiptPdf` — `null` si rien
 * n'est dû (n'apparaît alors pas du tout sur la quittance). Détail par poste (type + mois, en rouge)
 * si ce bail a ce niveau de détail, sinon une seule ligne globale.
 */
function openingDebtExtraRows(openingDebt) {
  if (!openingDebt || openingDebt.remaining <= 0) return null;
  const columns = [
    { label: 'Poste', width: 235 },
    { label: 'Mois concerné', width: 160 },
    { label: 'Reste dû', width: 100, align: 'right', bold: true, color: D.C.DANGER },
  ];
  if (!openingDebt.items.length) {
    return { columns, rows: [['Impayés déclarés à l\'entrée', '—', D.fcfa(openingDebt.remaining)]] };
  }
  return {
    columns,
    rows: openingDebt.items.map((item) => [
      `${OPENING_DEBT_TYPE_LABELS[item.debtType]}${item.label ? ` · ${item.label}` : ''}`,
      formatMonthLabel(item.periodMonth),
      D.fcfa(item.remaining),
    ]),
  };
}

/**
 * Reçu d'entrée (demande utilisateur, 2026-10-17) : à la signature d'un bail, caution, frais
 * d'agence, cautions supplémentaires (SBEE/SONEB/peinture) et prorata de loyer sont chacun de vrais
 * mouvements de trésorerie, mais aucun ne produisait de reçu jusqu'ici (seul un paiement de loyer
 * ultérieur, via `streamReceiptPdf`, en génère un). Un seul document regroupe désormais tout ce qui a
 * été réellement payé ce jour-là. Même gabarit visuel que `streamReceiptPdf` (bande couleur, logo/
 * société, cabinet/destinataire, tableau, total, signature, pied de page) — adapté à plusieurs lignes
 * au lieu d'une seule, et sans les colonnes P.U./Mois (sans objet hors loyer).
 *
 * `entryReceipt` : la ligne `lease_entry_receipts` (son `snapshot` fige `{lines, total}` au moment de
 * la création du bail — jamais recalculé, même principe que `lease_contracts.snapshot`).
 */
function streamEntryReceiptPdf(res, { tenant, renter, property, lease, entryReceipt, issuer, verificationCode }) {
  const snapshot = entryReceipt.snapshot;
  const issuedOn = formatDateFr(entryReceipt.issued_at.toISOString().slice(0, 10));
  // Heure incluse (pas seulement la date), comme dans la phrase d'intro juste en dessous — demande
  // utilisateur, 2026-11-11.
  const issuedAt = `${issuedOn} à ${formatTimeHm(entryReceipt.issued_at)}`;
  renderReceiptDocument(res, {
    tenant,
    filename: `${entryReceipt.receipt_number}.pdf`,
    title: "REÇU D'ENTRÉE",
    subtitle: 'Signature du bail — sommes réglées à l\'entrée',
    meta: [['N° de reçu', entryReceipt.receipt_number], verificationCode ? ['Code de vérification', verificationCode] : ['Délivré le', issuedAt]],
    intro: { prefix: 'Reçu délivré le ', bold: issuedAt },
    parties: [
      ['Locataire', `${renter.first_name} ${renter.last_name}`],
      ['Bien loué', `${propertyLabel(property)}${propertyAddress(property) ? ', ' + propertyAddress(property) : ''}`],
      ['Unité', property.unit_code ?? '—'],
      ['Bailleur / mandataire', tenant.company_name],
      ['Début du bail', lease?.start_date ? formatDateFr(isoDay(lease.start_date)) : '—'],
      ['Téléphone du locataire', renter.phone ?? '—'],
    ],
    detailLabel: 'Sommes réglées à l\'entrée',
    lines: {
      columns: [
        { label: 'Désignation', width: 395 },
        { label: 'Montant', width: 100, align: 'right', bold: true },
      ],
      rows: snapshot.lines.map((line) => [line.label, D.fcfa(line.amount)]),
    },
    total: { label: 'Total payé', amount: D.fcfa(snapshot.total), raw: snapshot.total },
    wordsPrefix: 'Arrêté le présent reçu à la somme de',
    note:
      `L'entreprise ${tenant.company_name} certifie avoir reçu de ${renter.first_name} ${renter.last_name} ` +
      `la somme ci-dessus à la signature du bail de ${propertyLabel(property)}. Les frais d'agence sont ` +
      `non remboursables ; les cautions sont restituables selon les conditions du bail.`,
    signatureTitle: 'Le bailleur / mandataire',
    // Même principe que la quittance de loyer : réglage personnel de l'employé qui a réellement
    // encaissé (`issuer`), pas de qui télécharge (demande utilisateur, 2026-11-11).
    showPaidBadge: issuer ? issuer.show_paid_stamp !== 0 : true,
    issuer,
    verificationCode,
  });
}

/**
 * Fiche de paie (demande utilisateur, 2026-10-18) : document interne remis à l'employé, jamais à un
 * tiers (propriétaire/locataire) — donc PAS de code de vérification publique (même principe que le
 * PV de sortie/le rapport comptable ci-dessus, voir le commentaire de `drawFooter`). Signée par le
 * DG (`issuer`, toujours le compte qui a enregistré le paiement, donc toujours le DG ici — voir
 * `requireRole('dg')` sur `routes/payslips.js`), avec repli sur la signature/cachet de l'entreprise
 * si le DG n'a pas encore téléversé la sienne (« Mon compte »), même logique que `streamEntryReceiptPdf`.
 */
function streamPayslipPdf(res, { tenant, employee, payslip, issuer }) {
  const roleLabels = resolveRoleLabels(tenant);
  const paidAtIso = payslip.paid_at instanceof Date ? payslip.paid_at.toISOString().slice(0, 10) : String(payslip.paid_at).slice(0, 10);
  const rows = [['Salaire de base', D.fcfa(payslip.base_amount)]];
  if (Number(payslip.bonus_amount) > 0) rows.push([payslip.bonus_label || 'Prime', D.fcfa(payslip.bonus_amount)]);
  rows.push(['Salaire brut', D.fcfa(payslip.gross_amount)]);
  if (Number(payslip.deduction_amount) > 0) rows.push([payslip.deduction_label || 'Retenue', `- ${D.fcfa(payslip.deduction_amount)}`]);
  if (Number(payslip.cnss_employee_amount) > 0) rows.push(['Cotisation CNSS (part salariale)', `- ${D.fcfa(payslip.cnss_employee_amount)}`]);
  if (Number(payslip.its_amount) > 0) rows.push(['ITS (impôt sur traitements et salaires)', `- ${D.fcfa(payslip.its_amount)}`]);
  renderReceiptDocument(res, {
    tenant,
    filename: `fiche-de-paie-${payslip.period}-${employee.id}.pdf`,
    title: 'FICHE DE PAIE',
    subtitle: formatMonthLabel(payslip.period),
    meta: [['Période', formatMonthLabel(payslip.period)], ['Date de règlement', formatDateFr(paidAtIso)]],
    intro: { prefix: 'Salaire de ', bold: formatMonthLabel(payslip.period) },
    partiesLabel: 'Employeur et employé',
    parties: [
      ['Employé', `${employee.first_name} ${employee.last_name}`],
      ['Fonction', roleLabels[employee.role] ?? employee.role],
      ['Identifiant', employee.identifier ?? '—'],
      ['Employeur', tenant.company_name],
      ['Mode de règlement', PAYMENT_METHOD_LABELS[payslip.payment_method] ?? payslip.payment_method],
      ['Date de règlement', formatDateFr(paidAtIso)],
    ],
    detailLabel: 'Détail de la rémunération',
    lines: {
      columns: [
        { label: 'Désignation', width: 395 },
        { label: 'Montant', width: 100, align: 'right', bold: true },
      ],
      rows,
    },
    total: { label: 'Net à payer', amount: D.fcfa(payslip.net_amount), raw: payslip.net_amount },
    wordsPrefix: 'Arrêtée la présente fiche à la somme de',
    note:
      `${tenant.company_name} certifie avoir versé à ${employee.first_name} ${employee.last_name} la somme ` +
      `ci-dessus au titre de son salaire de ${formatMonthLabel(payslip.period)}, réglée par ` +
      `${PAYMENT_METHOD_LABELS[payslip.payment_method] ?? payslip.payment_method}.`,
    signatureTitle: "L'employeur",
    issuer,
  });
}

function isoDay(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

/**
 * Avis de paiement (ordre sortant FedaPay confirmé `sent`). Le numéro Mobile Money est TOUJOURS masqué ;
 * aucune clé ni identifiant technique n'y figure.
 */
function streamPaymentAdvicePdf(res, { tenant, order }) {
  const purposeLabels = { salaire: 'Salaire', reversement_proprietaire: 'Reversement propriétaire', reversement_charges: 'Reversement de charges', autre: 'Paiement' };
  const sentOn = formatDateFr(isoDay(order.sent_at));
  renderReceiptDocument(res, {
    tenant,
    filename: `avis-paiement-${order.reference}.pdf`,
    title: 'AVIS DE PAIEMENT',
    subtitle: purposeLabels[order.purpose] ?? 'Paiement',
    meta: [['Référence', order.reference], ['Envoyé le', sentOn]],
    intro: { prefix: "Envoi confirmé par le prestataire de paiement le ", bold: sentOn },
    partiesLabel: 'Bénéficiaire',
    parties: [
      ['Bénéficiaire', order.beneficiary_name],
      ['Compte Mobile Money', `${String(order.operator).toUpperCase()} ${order.beneficiary_phone_masked}`],
      ['Émetteur', tenant.company_name],
    ],
    detailLabel: 'Détail du paiement',
    lines: {
      columns: [
        { label: 'Motif', width: 335 },
        { label: 'Montant', width: 160, align: 'right', bold: true },
      ],
      rows: [[order.label, D.fcfa(order.amount)]],
    },
    total: { label: 'Montant versé', amount: D.fcfa(order.amount), raw: order.amount },
    wordsPrefix: 'Arrêté le présent avis à la somme de',
    note: "Document généré automatiquement. Il atteste de l'envoi des fonds par le prestataire de paiement à la date indiquée.",
    signatureTitle: tenant.company_name,
    issuer: null,
  });
}

/**
 * Reçu de sortie d'argent saisie manuellement (reversement, dépense, restitution de caution) : atteste du montant,
 * du bénéficiaire, du mode de règlement et de la date. Pas de numéro de compte.
 */
function streamOperationReceiptPdf(res, { tenant, op, issuer = null }) {
  const methodLabels = { especes: 'Espèces', mobile_money: 'Mobile Money', virement: 'Virement', cheque: 'Chèque' };
  const dateFr = formatDateFr(op.date);
  renderReceiptDocument(res, {
    tenant,
    filename: `recu-${op.kind}-${op.id}.pdf`,
    title: 'REÇU DE PAIEMENT',
    subtitle: op.kindLabel,
    meta: [['N°', `${op.kind.toUpperCase().slice(0, 3)}-${String(op.id).padStart(6, '0')}`], ['Date', dateFr]],
    intro: { prefix: 'Règlement effectué le ', bold: dateFr },
    partiesLabel: 'Parties',
    parties: [
      ['Bénéficiaire', op.beneficiary || '—'],
      ['Mode de règlement', methodLabels[op.method] ?? op.method ?? '—'],
      ['Émetteur', tenant.company_name],
    ],
    detailLabel: 'Détail',
    lines: {
      columns: [{ label: 'Motif', width: 335 }, { label: 'Montant', width: 160, align: 'right', bold: true }],
      rows: [[op.label, D.fcfa(op.amount)]],
    },
    total: { label: 'Montant réglé', amount: D.fcfa(op.amount), raw: op.amount },
    wordsPrefix: 'Arrêté le présent reçu à la somme de',
    note: op.note ?? 'Document généré automatiquement.',
    signatureTitle: tenant.company_name,
    // Cachet de qui a RÉELLEMENT payé (DG ou comptable) — jamais fixé au DG, qui n'est obligatoire que
    // sur le contrat de bail (demande utilisateur, 2026-11-03) ; repli sur le cachet de l'entreprise si
    // l'opération n'a pas d'auteur identifié (`issuerCard` gère déjà ce repli).
    issuer,
  });
}

/**
 * Reçu d'abonnement Africa Immo Management, remis à l'entreprise cliente. Mise en page « facture » épurée : gros titre,
 * bloc clé/valeur, émetteur et client côte à côte, montant payé, tableau Description / Qté / Prix unitaire / Montant,
 * totaux, logo en haut à droite, code de vérification en pied de page.
 */
function streamSubscriptionInvoicePdf(res, { client, payment, planLabel, fromPlanLabel = null, verificationCode }) {
  const LEGAL = config.legal;
  const paidOn = formatDateFr(isoDay(payment.paid_at));
  const doc = new PDFDocument({ size: 'A4', margins: { top: 56, bottom: 56, left: 56, right: 56 }, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${payment.invoice_number}.pdf"`);
  res.setHeader('Cache-Control', 'private, no-store');
  doc.pipe(res);

  const L = 56; const R = doc.page.width - 56; const W = R - L;
  const money = (n) => D.fcfa(n);
  // Titre et logo
  doc.font('Helvetica-Bold').fontSize(26).fillColor(INK).text(Number(payment.credit_applied) > 0 ? 'Reçu de changement d\'offre' : 'Reçu de paiement', L, 56);
  const logo = path.join(__dirname, '..', '..', 'assets', 'logo-mark.png');
  if (fs.existsSync(logo)) doc.image(logo, R - 48, 52, { width: 48, height: 48 });
  // Bloc clé / valeur
  let y = 108;
  const kv = (k, v, mono) => {
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(k, L, y, { width: 130, lineBreak: false });
    doc.font(mono ? 'Courier' : 'Helvetica').fontSize(10).fillColor(INK).text(v, L + 135, y, { width: W - 135, lineBreak: false });
    y += 16;
  };
  kv('N° de reçu', payment.invoice_number, true);
  kv('Date de paiement', paidOn);
  kv('Référence', payment.reference, true);
  // Émetteur / client
  y += 18;
  const half = W / 2;
  const issuerLines = [LEGAL.name, LEGAL.address, LEGAL.rccm && `RCCM ${LEGAL.rccm}`, LEGAL.ifu && `IFU ${LEGAL.ifu}`].filter(Boolean);
  const clientLines = [client.company_name, client.rccm && `RCCM ${client.rccm}`, client.ifu && `IFU ${client.ifu}`].filter(Boolean);
  const blockTop = y;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(issuerLines[0], L, blockTop, { width: half - 12 });
  doc.font('Helvetica').fontSize(10).fillColor(INK_SOFT).text(issuerLines.slice(1).join('\n'), L, doc.y + 2, { width: half - 12 });
  const leftEnd = doc.y;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text('Facturé à', L + half, blockTop, { width: half });
  doc.font('Helvetica').fontSize(10).fillColor(INK_SOFT).text(clientLines.join('\n'), L + half, doc.y + 2, { width: half });
  y = Math.max(leftEnd, doc.y) + 28;
  // Montant payé
  doc.font('Helvetica-Bold').fontSize(16).fillColor(INK).text(`${money(payment.amount)} payés le ${paidOn}`, L, y, { width: W });
  y = doc.y + 26;
  // Tableau
  const cols = [{ x: L, w: W - 270, a: 'left', t: 'Description' }, { x: L + W - 270, w: 50, a: 'right', t: 'Qté' }, { x: L + W - 220, w: 110, a: 'right', t: 'Prix unitaire' }, { x: L + W - 110, w: 110, a: 'right', t: 'Montant' }];
  doc.font('Helvetica').fontSize(9).fillColor(MUTED);
  cols.forEach((c) => doc.text(c.t, c.x, y, { width: c.w, align: c.a, lineBreak: false }));
  y += 16;
  doc.moveTo(L, y).lineTo(R, y).lineWidth(0.7).strokeColor(BORDER_STRONG).stroke();
  y += 10;
  const label = `Abonnement ${planLabel}${payment.founder_price ? ' (tarif de lancement)' : ''}`;
  const credit = Number(payment.credit_applied) || 0;
  const fullPrice = Number(payment.amount) + credit;
  doc.font('Helvetica').fontSize(10).fillColor(INK).text(label, cols[0].x, y, { width: cols[0].w, lineBreak: false });
  doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(`${payment.months} mois`, cols[0].x, y + 14, { width: cols[0].w, lineBreak: false });
  doc.font('Helvetica').fontSize(10).fillColor(INK);
  doc.text('1', cols[1].x, y, { width: cols[1].w, align: 'right', lineBreak: false });
  doc.text(money(fullPrice), cols[2].x, y, { width: cols[2].w, align: 'right', lineBreak: false });
  doc.text(money(fullPrice), cols[3].x, y, { width: cols[3].w, align: 'right', lineBreak: false });
  y += 40;
  if (credit > 0) {
    doc.font('Helvetica').fontSize(10).fillColor(INK).text(`Crédit${fromPlanLabel ? ` offre ${fromPlanLabel}` : ''}`, cols[0].x, y, { width: cols[0].w, lineBreak: false });
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(payment.credit_days ? `${payment.credit_days} jours restants de l'abonnement précédent` : "Jours restants de l'abonnement précédent", cols[0].x, y + 14, { width: cols[0].w, lineBreak: false });
    doc.font('Helvetica').fontSize(10).fillColor(INK);
    doc.text('1', cols[1].x, y, { width: cols[1].w, align: 'right', lineBreak: false });
    doc.text(`-${money(credit)}`, cols[2].x, y, { width: cols[2].w, align: 'right', lineBreak: false });
    doc.text(`-${money(credit)}`, cols[3].x, y, { width: cols[3].w, align: 'right', lineBreak: false });
    y += 40;
  }
  const totalRow = (t, v, strong) => {
    doc.moveTo(L + W - 270, y - 6).lineTo(R, y - 6).lineWidth(0.5).strokeColor(BORDER).stroke();
    doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor(strong ? INK : MUTED).text(t, L + W - 270, y, { width: 150, lineBreak: false });
    doc.fillColor(INK).text(v, L + W - 120, y, { width: 120, align: 'right', lineBreak: false });
    y += 22;
  };
  totalRow('Sous-total', money(fullPrice));
  if (credit > 0) totalRow('Crédit déduit', `-${money(credit)}`);
  totalRow('Total', money(payment.amount));
  totalRow('Montant payé', money(payment.amount), true);
  y += 10;
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text('Paiement confirmé par le prestataire de paiement. Document généré automatiquement.', L, y, { width: W });

  drawFooter(doc, { verificationCode });
  doc.end();
}

/** Reçu d'abonnement en mémoire (pièce jointe d'e-mail) : même document que le téléchargement, sans réponse HTTP. */
function buildSubscriptionReceiptBuffer(args) {
  const { PassThrough } = require('stream');
  return new Promise((resolve, reject) => {
    const sink = new PassThrough();
    sink.setHeader = () => {};
    const chunks = [];
    sink.on('data', (c) => chunks.push(c));
    sink.on('end', () => resolve(Buffer.concat(chunks)));
    sink.on('error', reject);
    try { streamSubscriptionInvoicePdf(sink, args); } catch (e) { reject(e); }
  });
}

/** Reçu du règlement d'une facture SONEB/SBEE, remis au locataire (portail). */
function streamChargeReceiptPdf(res, { tenant, renter, charge, payment }) {
  const fluide = chargeLabelOf(charge.utility_type, charge.label);
  const paidOn = formatDateFr(isoDay(payment.paid_at));
  renderReceiptDocument(res, {
    tenant,
    filename: `recu-charges-${payment.id}.pdf`,
    title: 'REÇU DE CHARGES',
    subtitle: fluide,
    meta: [['N° de reçu', `CHG-${payment.id}`], ['Réglé le', paidOn]],
    intro: { prefix: 'Règlement reçu le ', bold: paidOn },
    parties: [
      ['Locataire', `${renter.first_name} ${renter.last_name}`],
      ['Facture', fluide],
      ['Bailleur / mandataire', tenant.company_name],
    ],
    detailLabel: 'Détail du règlement',
    lines: {
      columns: [
        { label: 'Désignation', width: 235 },
        { label: 'Période', width: 160 },
        { label: 'Montant', width: 100, align: 'right', bold: true },
      ],
      rows: [[`Facture ${fluide}`, `${formatDateFr(isoDay(charge.period_start))} au ${formatDateFr(isoDay(charge.period_end))}`, D.fcfa(payment.amount)]],
    },
    total: { label: 'Montant réglé', amount: D.fcfa(payment.amount), raw: payment.amount },
    wordsPrefix: 'Arrêté le présent reçu à la somme de',
    note: 'Reçu généré automatiquement pour le règlement de cette facture. Conservez-le comme preuve de paiement.',
    signatureTitle: 'Le bailleur / mandataire',
    // Aucun employé précis n'est rattaché à ce reçu (`issuer: null`, toujours le cachet de
    // l'entreprise) : un réglage personnel par employé n'a donc pas de sens ici. Un seul interrupteur
    // pour tout le cabinet, réglable par le DG dans Réglages (demande utilisateur, 2026-11-11).
    showPaidBadge: tenant.show_paid_stamp_charges !== 0,
    issuer: null,
  });
}

/**
 * Reçu de versement propriétaire (demande utilisateur, 2026-11-11 : « lorsqu'on fait un versement à un
 * propriétaire, cela ne génère pas la quittance ») : remis au propriétaire à chaque reversement de loyers
 * nets — même gabarit que les autres reçus (même tampon « PAYÉ »), mais dans l'autre sens : le cabinet
 * certifie avoir VERSÉ au propriétaire, pas reçu de lui. Pas de nouvelle séquence de numérotation : le
 * numéro de reçu dérive de l'identifiant du versement (`owner_payouts.id`), comme pour
 * `streamChargeReceiptPdf` — fonctionne donc aussi pour les versements déjà enregistrés avant cette
 * fonctionnalité (décision explicite de l'utilisateur).
 */
/**
 * FACTURE de charges locatives (refonte du 2026-12-08) : remise au locataire dès que sa charge du
 * mois est calculée, avant tout règlement. Elle dit ce qu'il doit et d'où ça vient — index de début
 * et de fin, consommation, tarif — pour qu'il puisse vérifier lui-même sur son compteur.
 *
 * À ne pas confondre avec `streamChargeReceiptPdf`, qui atteste d'un règlement DÉJÀ reçu. Ici rien
 * n'est encaissé : pas de tampon « payé », et le total est ce qui reste dû.
 */
/**
 * Reçu d'un ENCAISSEMENT GROUPÉ (2026-12-09) : le locataire a donné une somme en une fois, pour
 * plusieurs choses à la fois — loyer, charges, pénalité, frais divers. Un seul papier, qui détaille
 * chaque ligne et le total remis.
 *
 * C'est ce qu'il a réellement donné : seules les lignes effectivement enregistrées y figurent. Si
 * une ligne a échoué, elle n'est pas sur le reçu — un reçu qui mentionnerait de l'argent non
 * encaissé serait pire qu'un reçu incomplet.
 */
function streamCollectionReceiptPdf(res, { tenant, renter, lease, collection, issuer, verificationCode }) {
  const paidOn = formatDateFr(isoDay(collection.paidAt));
  const total = Number(collection.total) || 0;
  const KIND_LABELS = {
    loyer: 'Loyer',
    charge: 'Charge locative',
    penalite: 'Pénalité de retard',
    dette: 'Impayé à l\'entrée',
    libre: 'Frais divers',
  };

  // La désignation porte la période quand il y en a une : un reçu qui dit « SBEE » sans dire quel
  // mois ne permet pas au locataire de vérifier ce qu'il a réglé. On ne répète pas le détail quand
  // il redit déjà le libellé (pénalité dont le motif EST le libellé).
  // Un locataire peut régler son loyer par virement et ses charges en espèces le même jour. Quand
  // c'est le cas, le reçu doit le dire ligne par ligne — sinon il affirmerait un mode de paiement
  // faux pour une partie des sommes. Quand tout est réglé pareil, l'en-tête suffit et la colonne
  // n'encombre pas le document.
  const methodOf = (line) => line.paymentMethod || collection.paymentMethod;
  const methods = new Set(collection.recorded.map(methodOf));
  const mixedMethods = methods.size > 1;

  const rows = collection.recorded.map((line) => {
    const label = String(line.label ?? '').trim();
    const detail = String(line.detail ?? '').trim();
    const designation = detail && detail !== label
      ? `${label || KIND_LABELS[line.kind] || 'Autre'} — ${detail}`
      : (label || detail || '-');
    const method = methodOf(line);
    const cells = [KIND_LABELS[line.kind] ?? 'Autre', designation];
    if (mixedMethods) cells.push(PAYMENT_METHOD_LABELS[method] ?? method);
    cells.push(D.fcfa(line.amount));
    return cells;
  });

  renderReceiptDocument(res, {
    tenant,
    filename: `recu-encaissement-${isoDay(collection.paidAt)}-${lease.id}.pdf`,
    title: 'REÇU DE PAIEMENT',
    subtitle: 'Encaissement groupé',
    meta: [
      ['Date', paidOn],
      ['Mode de paiement', mixedMethods
        ? 'Plusieurs — voir le détail'
        : (PAYMENT_METHOD_LABELS[[...methods][0]] ?? [...methods][0] ?? '-')],
    ],
    intro: { prefix: 'Reçu de ', bold: `${renter.first_name} ${renter.last_name}` },
    parties: [
      ['Locataire', `${renter.first_name} ${renter.last_name}`],
      ['Logement', lease.unit_code ? `${lease.unit_code}${lease.property_code ? ` — ${lease.property_code}` : ''}` : '-'],
      ['Bailleur / mandataire', tenant.company_name],
    ],
    detailLabel: 'Détail de l\'encaissement',
    lines: {
      columns: mixedMethods
        ? [
          { label: 'Nature', width: 120 },
          { label: 'Désignation', width: 190 },
          { label: 'Moyen', width: 100 },
          { label: 'Montant', width: 115, align: 'right', bold: true },
        ]
        : [
          { label: 'Nature', width: 150 },
          { label: 'Désignation', width: 260 },
          { label: 'Montant', width: 115, align: 'right', bold: true },
        ],
      rows,
    },
    total: { label: 'Total reçu', amount: D.fcfa(total), raw: total },
    wordsPrefix: 'Arrêté le présent reçu à la somme de',
    note: collection.notes || null,
    signatureTitle: 'Le bailleur / mandataire',
    showPaidBadge: true,
    issuer: issuer ?? null,
    verificationCode: verificationCode ?? null,
  });
}

function streamChargeInvoicePdf(res, { tenant, renter, charge, paid = 0, meter = null }) {
  const fluide = chargeLabelOf(charge.utility_type, charge.label);
  const measure = charge.utility_type === 'soneb' ? 'm3' : 'kWh';
  const issuedOn = formatDateFr(isoDay(charge.billed_at));
  const amount = Number(charge.amount);
  const already = Number(paid) || 0;
  const remaining = Math.max(0, amount - already);
  const consumption = Number(charge.reading_end) - Number(charge.reading_start);
  const designation = meter?.decompte_label ? `Décompte ${meter.decompte_label}` : `Consommation ${fluide}`;

  const rows = [[
    designation,
    `${formatDateFr(isoDay(charge.period_start))} au ${formatDateFr(isoDay(charge.period_end))}`,
    `${Number(charge.reading_start)} -> ${Number(charge.reading_end)} ${measure}`,
    `${consumption} ${measure} x ${D.fcfa(charge.unit_price)}`,
    D.fcfa(amount),
  ]];

  renderReceiptDocument(res, {
    tenant,
    filename: `facture-charges-${charge.id}.pdf`,
    title: 'FACTURE DE CHARGES',
    subtitle: fluide,
    meta: [['N° de facture', `CHG-F-${charge.id}`], ['Émise le', issuedOn]],
    intro: { prefix: 'Montant dû au titre de la période, émis le ', bold: issuedOn },
    parties: [
      ['Locataire', `${renter.first_name} ${renter.last_name}`],
      ['Compteur', meter?.meter_number || 'Non renseigné'],
      ['Bailleur / mandataire', tenant.company_name],
    ],
    detailLabel: 'Détail du calcul',
    lines: {
      columns: [
        { label: 'Désignation', width: 120 },
        { label: 'Période', width: 125 },
        { label: 'Index', width: 110 },
        { label: 'Calcul', width: 95 },
        { label: 'Montant', width: 75, align: 'right', bold: true },
      ],
      rows,
    },
    // Un règlement partiel déjà reçu se lit sur la facture : sans cela, le locataire croirait
    // devoir une seconde fois ce qu'il a déjà payé.
    extraSectionLabel: already > 0 ? 'Règlements déjà reçus' : null,
    extraRows: already > 0
      ? {
        columns: [
          { label: 'Libellé', width: 350 },
          { label: 'Montant', width: 175, align: 'right', bold: true },
        ],
        rows: [['Déjà réglé', D.fcfa(already)]],
      }
      : null,
    total: { label: already > 0 ? 'Reste dû' : 'Montant dû', amount: D.fcfa(remaining), raw: remaining },
    wordsPrefix: 'Arrêtée la présente facture à la somme de',
    note: "Facture générée automatiquement d'après le relevé du compteur. Vérifiez les index sur votre compteur ; en cas d'écart, signalez-le avant de régler.",
    signatureTitle: 'Le bailleur / mandataire',
    // Rien n'est encaissé à l'émission : le tampon « payé » mentirait.
    showPaidBadge: false,
    issuer: null,
  });
}

function streamOwnerPayoutReceiptPdf(res, { tenant, owner, payout, issuer, verificationCode }) {
  const issuedOn = formatDateFr(isoDay(payout.created_at));
  const issuedAt = `${issuedOn} à ${formatTimeHm(payout.created_at)}`;
  const method = PAYMENT_METHOD_LABELS[payout.payment_method] ?? payout.payment_method;
  renderReceiptDocument(res, {
    tenant,
    filename: `recu-versement-${payout.id}.pdf`,
    title: 'REÇU DE VERSEMENT',
    subtitle: `Période : ${payout.period_label}`,
    meta: [['N° de reçu', `VST-${payout.id}`], verificationCode ? ['Code de vérification', verificationCode] : ['Délivré le', issuedAt]],
    intro: { prefix: 'Reçu délivré le ', bold: issuedAt },
    parties: [
      ['Bénéficiaire', owner.name],
      ['Entreprise / mandataire', tenant.company_name],
      ['Mode de paiement', method],
      ['Téléphone du bénéficiaire', owner.phone ?? '—'],
    ],
    detailLabel: 'Détail du versement',
    lines: {
      columns: [
        { label: 'Désignation', width: 235 },
        { label: 'Période', width: 160 },
        { label: 'Montant', width: 100, align: 'right', bold: true },
      ],
      rows: [[payout.notes || 'Versement loyers nets', payout.period_label, D.fcfa(payout.amount)]],
    },
    total: { label: 'Montant versé', amount: D.fcfa(payout.amount), raw: payout.amount },
    wordsPrefix: 'Arrêté le présent reçu à la somme de',
    note:
      `L'entreprise ${tenant.company_name} certifie avoir versé à ${owner.name} ` +
      `la somme ci-dessus au titre de la période ${payout.period_label}. Ce reçu fait foi de paiement.`,
    signatureTitle: 'Le cabinet / mandataire',
    showPaidBadge: true,
    issuer,
    verificationCode,
  });
}

// ── Contrat de bail : mise en page « cabinet d'avocats » — empattements (Times), noir chaud et filets fins, sans aplat de couleur. ──
const SERIF = 'Times-Roman';
const SERIF_BOLD = 'Times-Bold';
const SERIF_ITALIC = 'Times-Italic';
const CK = { INK: '#1C1917', MUTED: '#78716C', RULE: '#D6D3D1', ALERT: '#9A3412' };

/** En-tête de contrat : société à gauche, référence à droite, double filet, titre centré espacé, sous-titre en italique. */
/**
 * `blankLetterhead` (demande utilisateur, 2026-11-06, Paramètres → `contract_blank_letterhead`) :
 * laisse le haut de la page totalement vierge — aucun nom d'entreprise, logo, RCCM/IFU, activités ni
 * filet — pour que l'entreprise imprime le contrat sur SON PROPRE papier à en-tête déjà pré-imprimé
 * (qui peut porter plusieurs logos, partenaires compris), sans que notre identité ne s'y superpose. Le
 * titre et les références redescendent d'autant pour laisser cet espace réellement blanc.
 */
function drawContractHeader(doc, tenant, { title, subtitle, refLines = [], blankLetterhead = false }) {
  const left = 50;
  const width = 495;

  if (blankLetterhead) {
    const top = 150; // espace blanc réservé au papier à en-tête physique de l'entreprise.
    refLines.slice(0, 3).forEach(([label, value], i) => {
      const v = String(value ?? '—');
      const yy = top + i * 13;
      const vw = doc.font(SERIF_BOLD).fontSize(8.5).widthOfString(v);
      doc.font(SERIF_BOLD).fontSize(8.5).fillColor(CK.INK).text(v, left + width - vw, yy, { lineBreak: false });
      doc.font(SERIF).fontSize(8.5).fillColor(CK.MUTED).text(`${label} : `, 365, yy, { width: width + left - vw - 369, align: 'right', lineBreak: false });
    });
    doc.font(SERIF_BOLD).fontSize(24).fillColor(CK.INK).text(title, left, top + 42, { width, align: 'center', characterSpacing: 3, lineBreak: false });
    if (subtitle) doc.font(SERIF_ITALIC).fontSize(12).fillColor(CK.MUTED).text(subtitle, left, top + 74, { width, align: 'center', lineBreak: false });
    doc.moveTo(left + width / 2 - 24, top + 98).lineTo(left + width / 2 + 24, top + 98).lineWidth(0.8).strokeColor(CK.INK).stroke();
    doc._aimTitle = title;
    doc._aimContext = refLines[0] ? String(refLines[0][1] ?? '') : '';
    doc._aimLight = true;
    doc.y = top + 120;
    return doc.y;
  }

  let textX = left;
  const logoFile = D.imageIfExists(tenant.logo_path);
  if (logoFile) {
    try {
      doc.image(logoFile, left, 40, { fit: [38, 38], align: 'left', valign: 'center' });
      textX = left + 50;
    } catch {
      textX = left;
    }
  }
  doc.font(SERIF_BOLD).fontSize(11).fillColor(CK.INK).text(String(tenant.company_name).toUpperCase(), textX, 44, { width: 280, characterSpacing: 1.2, lineBreak: false });
  const identity = [tenant.rccm && `RCCM ${tenant.rccm}`, tenant.ifu && `IFU ${tenant.ifu}`, tenant.contact_phone].filter(Boolean).join('  ·  ');
  doc.font(SERIF).fontSize(8.5).fillColor(CK.MUTED).text(identity, textX, 60, { width: 300, lineBreak: false });
  // Activités de l'entreprise : liste à puces sur une même ligne (retour à la ligne si nombreuses), sous le RCCM/IFU.
  const acts = D.layoutActivityList(doc, parseActivities(tenant.activities), 300 - (textX - left), { font: SERIF_ITALIC, size: 8.5 });
  const extra = acts.height > 0 ? acts.height + 4 : 0;
  if (acts.height > 0) D.drawActivityList(doc, acts, textX, 73, { font: SERIF_ITALIC, size: 8.5, color: CK.INK, bullet: CK.MUTED });
  refLines.slice(0, 3).forEach(([label, value], i) => {
    const v = String(value ?? '—');
    const yy = 42 + i * 13;
    const vw = doc.font(SERIF_BOLD).fontSize(8.5).widthOfString(v);
    doc.font(SERIF_BOLD).fontSize(8.5).fillColor(CK.INK).text(v, left + width - vw, yy, { lineBreak: false });
    doc.font(SERIF).fontSize(8.5).fillColor(CK.MUTED).text(`${label} : `, 365, yy, { width: width + left - vw - 369, align: 'right', lineBreak: false });
  });
  doc.moveTo(left, 92 + extra).lineTo(left + width, 92 + extra).lineWidth(1.2).strokeColor(CK.INK).stroke();
  doc.moveTo(left, 95.5 + extra).lineTo(left + width, 95.5 + extra).lineWidth(0.4).strokeColor(CK.INK).stroke();

  doc.font(SERIF_BOLD).fontSize(24).fillColor(CK.INK).text(title, left, 118 + extra, { width, align: 'center', characterSpacing: 3, lineBreak: false });
  if (subtitle) doc.font(SERIF_ITALIC).fontSize(12).fillColor(CK.MUTED).text(subtitle, left, 150 + extra, { width, align: 'center', lineBreak: false });
  doc.moveTo(left + width / 2 - 24, 174 + extra).lineTo(left + width / 2 + 24, 174 + extra).lineWidth(0.8).strokeColor(CK.INK).stroke();
  doc._aimTitle = title;
  doc._aimContext = refLines[0] ? String(refLines[0][1] ?? '') : '';
  doc._aimLight = true;
  doc.y = 196 + extra;
  return 196 + extra;
}

/** Bloc « Les parties » du récapitulatif : deux colonnes séparées par un filet, puis lignes libellé / valeur. */
function drawContractParties(doc, y, { owner, ownerNote, renter, renterNote, rows }) {
  const left = 50;
  const width = 495;
  const mid = left + width / 2;
  doc.font(SERIF_BOLD).fontSize(8).fillColor(CK.MUTED).text('RÉCAPITULATIF', left, y, { characterSpacing: 1.5, lineBreak: false });
  doc.moveTo(left, y + 14).lineTo(left + width, y + 14).lineWidth(0.5).strokeColor(CK.RULE).stroke();
  y += 24;
  const colW = width / 2 - 18;
  const drawParty = (x, role, name, note) => {
    doc.font(SERIF_BOLD).fontSize(7.5).fillColor(CK.MUTED).text(role, x, y, { width: colW, characterSpacing: 1.2, lineBreak: false });
    doc.font(SERIF_BOLD).fontSize(13).fillColor(CK.INK).text(name, x, y + 13, { width: colW });
    const nameH = doc.heightOfString(name, { width: colW });
    if (note) doc.font(SERIF_ITALIC).fontSize(9).fillColor(CK.MUTED).text(note, x, y + 15 + nameH, { width: colW });
    return 15 + nameH + (note ? doc.heightOfString(note, { width: colW }) + 2 : 0);
  };
  const h1 = drawParty(left, 'LE BAILLEUR', owner, ownerNote);
  const h2 = drawParty(mid + 18, 'LE LOCATAIRE', renter, renterNote);
  const blockH = Math.max(h1, h2);
  doc.moveTo(mid, y).lineTo(mid, y + blockH).lineWidth(0.5).strokeColor(CK.RULE).stroke();
  y += blockH + 12;
  doc.moveTo(left, y).lineTo(left + width, y).lineWidth(0.5).strokeColor(CK.RULE).stroke();
  y += 10;
  for (const [label, value] of rows) {
    const h = doc.font(SERIF_BOLD).fontSize(10.5).heightOfString(value, { width: width - 150 });
    doc.font(SERIF_ITALIC).fontSize(10.5).fillColor(CK.MUTED).text(label, left, y, { width: 140, lineBreak: false });
    doc.font(SERIF_BOLD).fontSize(10.5).fillColor(CK.INK).text(value, left + 150, y, { width: width - 150 });
    y += Math.max(h, 14) + 7;
    doc.moveTo(left, y - 3).lineTo(left + width, y - 3).lineWidth(0.3).strokeColor(CK.RULE).stroke();
  }
  return y + 8;
}

/**
 * Écrit un texte en respectant une mise en gras simple à la Markdown (`**mot en gras**`), demandée par
 * l'utilisateur (2026-11-06) pour le modèle de contrat — voir `services/leaseContractTemplate.js`. Une
 * seule « phrase » PDFKit enchaînée (`continued: true`) qui ne fait que changer de police entre les
 * segments, pour que la justification/le retour à la ligne restent ceux d'un paragraphe normal.
 */
function drawFormattedText(doc, text, x, y, { width, align = 'justify', lineGap = 2.5, fontSize = 10.5, color = CK.INK } = {}) {
  const parts = String(text || '').split(/(\*\*[^*]+\*\*)/g).filter((s) => s.length > 0);
  if (parts.length === 0) return;
  parts.forEach((part, i) => {
    const isBold = part.startsWith('**') && part.endsWith('**');
    const content = isBold ? part.slice(2, -2) : part;
    const isLast = i === parts.length - 1;
    doc.font(isBold ? SERIF_BOLD : SERIF).fontSize(fontSize).fillColor(color);
    if (i === 0) doc.text(content, x, y, { width, align, lineGap, continued: !isLast });
    else doc.text(content, { continued: !isLast });
  });
}

/** « ARTICLE N » (petites capitales espacées), titre en gras, puis le corps justifié — jamais un titre orphelin en bas de page. */
function drawContractArticle(doc, number, title, body) {
  if (doc.y > doc.page.height - doc.page.margins.bottom - 80) doc.addPage();
  doc.font(SERIF_BOLD).fontSize(7.5).fillColor(CK.MUTED).text(`ARTICLE ${number}`, 50, doc.y, { width: 495, characterSpacing: 1.5 });
  doc.moveDown(0.15);
  doc.font(SERIF_BOLD).fontSize(12.5).fillColor(CK.INK).text(title, 50, doc.y, { width: 495 });
  doc.moveDown(0.3);
  drawFormattedText(doc, body, 50, doc.y, { width: 495 });
  doc.moveDown(1.1);
}

/**
 * Contrat de bail (étape 46) — remplace l'ancienne attestation de loyer (lettre unilatérale à texte
 * libre). Document structuré par articles, calculés depuis `data` (voir `services/leaseContract.js`
 * `buildContractData` — LIVE en brouillon, figé dans `snapshot` une fois finalisé, mais EXACTEMENT la
 * même forme dans les deux cas, donc le même rendu ici). Signé par les deux parties.
 */
function streamLeaseContractPdf(res, { tenant, data, contract, issuer, leaseId, verificationCode }) {
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="contrat-bail-${data.renter.lastName}.pdf"`);
  doc.pipe(res);

  drawContractHeader(doc, tenant, {
    title: 'CONTRAT DE BAIL',
    subtitle: contract.status === 'finalized' ? "Bail d'habitation — signé" : "Bail d'habitation",
    refLines: [
      ['Référence', `BAIL-${String(leaseId).padStart(5, '0')}`],
      [
        contract.status === 'finalized' ? 'Signé le' : 'Rédigé le',
        formatDateFr((contract.status === 'finalized' ? contract.finalizedAt : contract.createdAt).toISOString().slice(0, 10)),
      ],
      ...(verificationCode ? [['Code de vérification', verificationCode]] : []),
    ],
    blankLetterhead: Boolean(tenant.contract_blank_letterhead),
  });

  // --- Récapitulatif : les parties et les faits essentiels en un coup d'œil. ---
  let y = drawContractParties(doc, doc.y, {
    owner: data.owner.name,
    ownerNote: `représenté par l'entreprise ${tenant.company_name}`,
    renter: `${data.renter.firstName} ${data.renter.lastName}`,
    renterNote: data.renter.phone ? `Tél. ${data.renter.phone}` : null,
    rows: [
      [
        'Bien loué',
        `${data.property.code}${data.property.address ? ', ' + data.property.address : ''} — ${data.unit.designationLabel} (${data.unit.code})`,
      ],
      ['Loyer mensuel', formatFcfa(data.lease.monthlyRent)],
      ['Prise d’effet', formatDateFr(data.lease.startDate)],
    ],
  });
  doc.y = y + 10;

  // Texte des articles : rendu depuis le modèle de l'entreprise (ou le modèle par défaut), voir
  // `services/leaseContractTemplate.js` — `data.renderedText` est déjà calculé par
  // `leaseContractActions.js` (live en brouillon, figé dans `snapshot` une fois finalisé).
  let articleNumber = 0;
  for (const article of parseContractBlocks(data.renderedText)) {
    articleNumber += 1;
    drawContractArticle(doc, articleNumber, article.title, article.body);
  }

  if (data.particularConditions && data.particularConditions.trim()) {
    articleNumber += 1;
    drawContractArticle(doc, articleNumber, 'Conditions particulières', normalizeLineBreaks(data.particularConditions));
  }

  // --- Cachet de l'entreprise, jamais coupé entre deux pages. ---
  // Plus de signatures numériques (demande utilisateur, 2026-11-02) : le contrat finalisé porte
  // OBLIGATOIREMENT le cachet du DG (vérifié avant finalisation, voir `leaseContractActions.js`) —
  // plus aucune zone de signature pour le locataire ni pour l'agent.
  const SIGNATURE_BLOCK_HEIGHT = 170;
  if (doc.y + SIGNATURE_BLOCK_HEIGHT > doc.page.height - doc.page.margins.bottom) doc.addPage();
  doc.moveDown(0.5);
  doc.font(SERIF).fontSize(10).fillColor(CK.INK).text('Fait en deux exemplaires originaux, chacune des parties reconnaissant en avoir reçu un.', 50, doc.y, { width: 495 });
  doc.moveDown(1.2);

  const sigTop = doc.y;
  doc.font(SERIF_BOLD).fontSize(8).fillColor(CK.MUTED).text("POUR LE BAILLEUR (L'ENTREPRISE)", 315, sigTop, { characterSpacing: 0.5 });

  const sigImgY = sigTop + 16;
  const stampFile = issuer?.stamp_path
    ? path.join(UPLOADS_ROOT, issuer.stamp_path)
    : tenant.stamp_path
      ? path.join(UPLOADS_ROOT, tenant.stamp_path)
      : null;
  if (stampFile && fs.existsSync(stampFile)) {
    try {
      doc.opacity(0.9).image(stampFile, 350, sigImgY, { fit: [120, 120] }).opacity(1);
    } catch {
      // Cachet illisible : on continue sans (pas bloquant pour l'affichage, mais la finalisation
      // elle-même exige déjà ce cachet — voir leaseContractActions.js).
    }
  }
  if (issuer?.role) {
    doc.font(SERIF_BOLD).fontSize(9).fillColor(CK.INK).text(`${issuer.first_name} ${issuer.last_name}`, 315, sigImgY + 126);
    doc.font(SERIF).fontSize(8).fillColor(CK.MUTED).text(resolveRoleLabels(tenant)[issuer.role] ?? issuer.role, 315, sigImgY + 139);
  }

  drawFooter(doc, { verificationCode });
  doc.end();
}

// Étape 13 (idée n°9, refonte par zones) : BE/ME/SR, échelle ordonnée
// BE > SR > ME (voir constants/inspection.js) — reprise ici uniquement pour
// l'affichage, cette échelle n'a pas besoin d'être importée pour ça.
const CONDITION_LABELS = { BE: 'Bon état', ME: 'Mauvais état', SR: 'Sous réserve' };
const CONDITION_COLORS = { BE: SUCCESS_FG, ME: DANGER_FG, SR: WARNING_FG };

/**
 * Chemin disque d'un fichier téléversé référencé par son URL `/uploads/...`
 * (fichiers restés publics : logo, photos marketplace) ou `/api/files/...`
 * (fichiers désormais authentifiés — audit sécurité, étape 49) — accepte les
 * deux préfixes, cette fonction lit toujours directement sur disque, jamais
 * via HTTP, donc le contrôle d'accès de la route ne la concerne pas.
 */
function uploadedFile(publicUrl) {
  return publicUrl ? path.join(UPLOADS_ROOT, publicUrl.replace(/^\/(uploads|api\/files)\//, '')) : null;
}

/**
 * PV de sortie & décompte de caution (section 6, Sorties de locataires ;
 * refondu étape 13 idée n°9 avec la grille par zones). `report` est la forme
 * publique (`toPublicMoveOutReport`) : `zones`, `conductedAt` (chaîne
 * AAAA-MM-JJ), etc. — jamais la ligne SQL brute. Le rapport est figé à la
 * finalisation (montants stockés, jamais recalculés ici).
 */
const ADDITIONAL_DEPOSIT_PAYMENT_METHOD_LABELS = {
  especes: 'Espèces',
  mobile_money: 'Mobile Money',
  virement: 'Virement bancaire',
  cheque: 'Chèque',
};

const CONDITION_BG = { BE: '#ECFDF5', ME: '#FEF2F2', SR: '#FFFBEB' };
const CONTENT_LEFT = 50;
const CONTENT_WIDTH = 495;

/** Passe à une nouvelle page si `needed` points ne tiennent plus sous `y` ; renvoie le `y` utilisable. */
function ensureSpace(doc, y, needed) {
  if (y + needed > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
    return doc.page.margins.top;
  }
  return y;
}

/** Pastille d'état (pastille de couleur + libellé sur fond teinté). Renvoie sa largeur. */
function drawConditionPill(doc, condition, x, y) {
  const label = condition ? CONDITION_LABELS[condition] : 'Non renseigné';
  const color = condition ? CONDITION_COLORS[condition] : MUTED;
  const bg = condition ? CONDITION_BG[condition] : SURFACE_MUTED;
  doc.font(FONT_SANS_BOLD).fontSize(7.5);
  const w = doc.widthOfString(label) + 19;
  doc.roundedRect(x, y, w, 15, 7.5).fill(bg);
  doc.circle(x + 7.5, y + 7.5, 2.4).fill(color);
  doc.fillColor(color).text(label, x + 13, y + 4.2, { lineBreak: false });
  return w;
}

/**
 * Cadre d'identification d'une fiche (étape 56) : grille deux colonnes libellé/valeur, plus lisible
 * qu'une suite de lignes. `rows` : paires [libellé, valeur] lues de gauche à droite.
 */
function drawInfoPanel(doc, rows, y) {
  y = ensureSpace(doc, y, 60);
  y = D.drawSection(doc, y, 'Informations générales');
  return D.drawInfoGrid(doc, y, rows);
}

/** Résumé chiffré d'une fiche : pièces, puis éléments par état — l'essentiel lisible en un coup d'œil. */
function drawInspectionSummary(doc, zones, y) {
  const counts = { BE: 0, SR: 0, ME: 0 };
  for (const zone of zones) for (const item of zone.items) if (item.condition) counts[item.condition] += 1;
  y = ensureSpace(doc, y, 90);
  y = D.drawSection(doc, y, "Synthèse de l'état des lieux");
  return D.drawStatTiles(doc, y, [
    { label: zones.length > 1 ? 'Pièces' : 'Pièce', value: zones.length, color: D.C.ACCENT, bg: D.C.TINT },
    { label: 'Bon état', value: counts.BE, color: D.C.SUCCESS, bg: D.C.SUCCESS_BG },
    { label: 'Sous réserve', value: counts.SR, color: D.C.WARNING, bg: D.C.WARNING_BG },
    { label: 'Mauvais état', value: counts.ME, color: D.C.DANGER, bg: D.C.DANGER_BG },
  ]);
}

/**
 * Grille zones/éléments partagée entre le PV d'entrée et celui de sortie (étape 48, refaite en tableau
 * à l'étape 56 : « les PDF générés doivent être bien propres, bien designés »). Chaque pièce : un
 * bandeau-titre, puis un tableau Élément / État / Observations (+ Retenue à la sortie), lignes zébrées,
 * état en pastille de couleur, photos sous l'observation. Une pièce coupée par un saut de page reprend
 * son bandeau « (suite) » et ses en-têtes de colonnes. `moveInConditionByKey` (sortie) affiche l'état
 * d'entrée sous celui de sortie quand il a changé. Retourne le `y` après la dernière pièce.
 */
function drawInspectionZones(doc, zones, y, { moveInConditionByKey = null, showBilling = false } = {}) {
  const cols = showBilling
    ? [
        { key: 'label', title: 'Élément', x: CONTENT_LEFT, w: 135 },
        { key: 'state', title: 'État', x: CONTENT_LEFT + 135, w: 115 },
        { key: 'obs', title: 'Observations', x: CONTENT_LEFT + 250, w: 165 },
        { key: 'amount', title: 'Retenue (FCFA)', x: CONTENT_LEFT + 415, w: 80 },
      ]
    : [
        { key: 'label', title: 'Élément', x: CONTENT_LEFT, w: 165 },
        { key: 'state', title: 'État', x: CONTENT_LEFT + 165, w: 105 },
        { key: 'obs', title: 'Observations', x: CONTENT_LEFT + 270, w: 225 },
      ];
  const col = Object.fromEntries(cols.map((c) => [c.key, c]));
  const PAD = 7;

  function drawZoneHeader(zone, yy, continued) {
    doc.roundedRect(CONTENT_LEFT, yy, CONTENT_WIDTH, 24, 4).fill(PRIMARY_BG);
    doc.rect(CONTENT_LEFT, yy, 3, 24).fill(PRIMARY);
    doc.font(FONT_SANS_BOLD).fontSize(10.5).fillColor(PRIMARY).text(`${zone.label}${continued ? ' (suite)' : ''}`, CONTENT_LEFT + 12, yy + 7, { width: 330, lineBreak: false });
    const good = zone.items.filter((it) => it.condition === 'BE').length;
    doc
      .font(FONT_SANS)
      .fontSize(8)
      .fillColor(INK_SOFT)
      .text(`${zone.items.length} élément${zone.items.length > 1 ? 's' : ''} · ${good} en bon état`, CONTENT_LEFT + 300, yy + 8.5, { width: 185, align: 'right', lineBreak: false });
    yy += 24;
    // En-tête de colonnes : bandeau bleu plein, texte blanc (même design que le tableau des impayés).
    doc.rect(CONTENT_LEFT, yy, CONTENT_WIDTH, 20).fill(PRIMARY);
    for (const c of cols) {
      doc
        .font(FONT_SANS_BOLD)
        .fontSize(8.5)
        .fillColor('#FFFFFF')
        .text(c.title, c.x + PAD, yy + 6, { width: c.w - PAD * 2, align: c.key === 'amount' ? 'right' : 'left', lineBreak: false });
    }
    yy += 20;
    return yy;
  }

  for (const zone of zones) {
    y = ensureSpace(doc, y, 90);
    y = drawZoneHeader(zone, y, false);

    zone.items.forEach((item, idx) => {
      const moveInCondition = moveInConditionByKey ? moveInConditionByKey.get(`${zone.key}::${item.key}`) ?? null : null;
      const showTransition = !!moveInCondition && moveInCondition !== item.condition;
      const comment = item.comment ? normalizeLineBreaks(item.comment) : '';
      const billingLines = showBilling && item.billing?.lines?.length > 0 ? item.billing.lines : [];
      const photos = item.photoUrls ?? [];

      const labelH = doc.font(FONT_SANS_BOLD).fontSize(9).heightOfString(item.label, { width: col.label.w - PAD * 2 });
      const stateH = showTransition ? 32 : 15;
      const commentH = comment ? doc.font(FONT_SANS).fontSize(8.5).heightOfString(comment, { width: col.obs.w - PAD * 2 }) : 10;
      const billingTexts = billingLines.map((l) => `• ${l.label}${l.quantity > 1 ? ` × ${l.quantity}` : ''} : ${formatAmountPlain(l.unitPrice * l.quantity)}`);
      const billingH = billingTexts.reduce(
        (h, t) => h + doc.font(FONT_SANS).fontSize(7.5).heightOfString(t, { width: col.obs.w - PAD * 2 }) + 2,
        billingTexts.length > 0 ? 3 : 0,
      );
      const photosH = photos.length > 0 ? 50 : 0;
      const rowH = Math.max(labelH, stateH, commentH + billingH + (photosH ? photosH + 4 : 0)) + PAD * 2;

      if (y + rowH > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        y = drawZoneHeader(zone, doc.page.margins.top, true);
      }

      const top = y + PAD;
      doc.font(FONT_SANS_BOLD).fontSize(9).fillColor(INK).text(item.label, col.label.x + PAD, top, { width: col.label.w - PAD * 2 });

      drawConditionPill(doc, item.condition, col.state.x + PAD, top - 1);
      if (showTransition) {
        doc
          .font(FONT_SANS)
          .fontSize(7.5)
          .fillColor(MUTED)
          .text(`Entrée : ${CONDITION_LABELS[moveInCondition]}`, col.state.x + PAD, top + 18, { width: col.state.w - PAD * 2, lineBreak: false });
      }

      let oy = top;
      if (comment) {
        doc.font(FONT_SANS).fontSize(8.5).fillColor(INK_SOFT).text(comment, col.obs.x + PAD, oy, { width: col.obs.w - PAD * 2 });
        oy += commentH;
      } else {
        doc.font(FONT_SANS).fontSize(8.5).fillColor(FAINT).text('—', col.obs.x + PAD, oy, { lineBreak: false });
        oy += 10;
      }
      if (billingTexts.length > 0) oy += 3;
      for (const t of billingTexts) {
        doc.font(FONT_SANS).fontSize(7.5).fillColor(MUTED).text(t, col.obs.x + PAD, oy, { width: col.obs.w - PAD * 2 });
        oy += doc.font(FONT_SANS).fontSize(7.5).heightOfString(t, { width: col.obs.w - PAD * 2 }) + 2;
      }
      if (photos.length > 0) {
        let px = col.obs.x + PAD;
        for (const url of photos) {
          const file = uploadedFile(url);
          doc.roundedRect(px, oy + 4, 46, 46, 3).strokeColor(BORDER_STRONG).lineWidth(0.75).stroke();
          try {
            if (file && fs.existsSync(file)) doc.image(file, px + 1, oy + 5, { fit: [44, 44], align: 'center', valign: 'center' });
          } catch {
            // Photo illisible : on continue sans (pas bloquant pour le PV, même principe que les signatures).
          }
          px += 52;
        }
      }

      if (showBilling) {
        doc
          .font(FONT_MONO_BOLD)
          .fontSize(9)
          .fillColor(item.deduction > 0 ? DANGER_FG : FAINT)
          .text(item.deduction > 0 ? `-${formatAmountPlain(item.deduction)}` : '—', col.amount.x, top, { width: col.amount.w - PAD, align: 'right', lineBreak: false });
      }

      // Lignes blanches encadrées de fins filets, séparateurs verticaux entre colonnes.
      doc.rect(CONTENT_LEFT, y, CONTENT_WIDTH, rowH).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke();
      for (const c of cols.slice(1)) doc.moveTo(c.x, y).lineTo(c.x, y + rowH).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke();
      y += rowH;
    });
    y += 16;
  }
  return y;
}

/** Encadré « Observations générales » de la fiche. */
function drawGeneralNotes(doc, notes, y) {
  if (!notes) return y;
  const text = normalizeLineBreaks(notes);
  const h = doc.font(FONT_SANS).fontSize(9).heightOfString(text, { width: CONTENT_WIDTH - 30 });
  const boxHeight = h + 34;
  y = ensureSpace(doc, y, boxHeight);
  drawPanel(doc, CONTENT_LEFT, y, CONTENT_WIDTH, boxHeight);
  doc.font(FONT_SANS_BOLD).fontSize(7.5).fillColor(MUTED).text('OBSERVATIONS GÉNÉRALES', CONTENT_LEFT + 15, y + 12, { characterSpacing: 0.4 });
  doc.font(FONT_SANS).fontSize(9).fillColor(INK).text(text, CONTENT_LEFT + 15, y + 26, { width: CONTENT_WIDTH - 30 });
  return y + boxHeight + 15;
}

/** Encadré "Réserves du locataire" (étape 48) — mis en avant, jamais mêlé aux notes générales. */
function drawTenantReserves(doc, reserves, y) {
  if (!reserves) return y;
  if (y > doc.page.height - doc.page.margins.bottom - 60) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  const text = normalizeLineBreaks(reserves);
  const h = doc.font(FONT_SANS).fontSize(9).heightOfString(text, { width: 465 });
  const boxHeight = h + 34;
  drawPanel(doc, 50, y, 495, boxHeight, { fill: '#FEF3C7', stroke: '#FDE68A' });
  doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(WARNING_FG).text('RÉSERVES DU LOCATAIRE', 65, y + 12);
  doc.font(FONT_SANS).fontSize(9).fillColor(INK).text(text, 65, y + 26, { width: 465 });
  return y + boxHeight + 15;
}

/**
 * Tableau « façon relevé » : en-tête plein bleu à texte blanc, lignes blanches séparées par de fins
 * filets, montants alignés à droite. `columns` : [{ title, w, align }], `rows` : tableaux de textes ;
 * `row.style` ('danger' | 'success' | 'muted') colore le montant. Une ligne n'est jamais coupée.
 */
function drawStyledTable(doc, y, columns, rows, { totalRow = null } = {}) {
  const PADX = 7;
  const xs = [];
  columns.reduce((x, c) => { xs.push(x); return x + c.w; }, CONTENT_LEFT);
  const drawHead = (yy) => {
    doc.rect(CONTENT_LEFT, yy, CONTENT_WIDTH, 20).fill(PRIMARY);
    columns.forEach((c, i) => {
      doc.font(FONT_SANS_BOLD).fontSize(8.5).fillColor('#FFFFFF').text(c.title, xs[i] + PADX, yy + 6, { width: c.w - PADX * 2, align: c.align ?? 'left', lineBreak: false });
    });
    return yy + 20;
  };
  y = ensureSpace(doc, y, 60);
  y = drawHead(y);
  const drawRow = (cells, style, bold) => {
    doc.font(bold ? FONT_SANS_BOLD : FONT_SANS).fontSize(9);
    const h = Math.max(...cells.map((t, i) => doc.heightOfString(String(t ?? ''), { width: columns[i].w - PADX * 2 }))) + 12;
    if (y + h > doc.page.height - doc.page.margins.bottom) { doc.addPage(); y = drawHead(doc.page.margins.top); }
    columns.forEach((c, i) => {
      const last = c.align === 'right';
      const color = last && style === 'danger' ? DANGER_FG : last && style === 'success' ? SUCCESS_FG : last && style === 'muted' ? MUTED : INK;
      doc.font(bold || last ? FONT_SANS_BOLD : FONT_SANS).fontSize(9).fillColor(color).text(String(cells[i] ?? ''), xs[i] + PADX, y + 6, { width: c.w - PADX * 2, align: c.align ?? 'left' });
    });
    doc.rect(CONTENT_LEFT, y, CONTENT_WIDTH, h).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke();
    columns.slice(1).forEach((c, i) => doc.moveTo(xs[i + 1], y).lineTo(xs[i + 1], y + h).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke());
    y += h;
  };
  for (const r of rows) drawRow(r.cells, r.style, false);
  if (totalRow) drawRow(totalRow.cells, totalRow.style, true);
  return y + 14;
}

/** « Point de sortie » : décompte complet de la caution, de la caution versée au solde final. */
function drawExitStatement(doc, report, y) {
  const num = (v) => Number(v) || 0;
  const itemsTotal = report.zones.reduce((s, z) => s + z.items.reduce((t, it) => t + (it.deduction || 0), 0), 0);
  const extra = (report.extraLines ?? []).filter((l) => l.kind !== 'realisee_locataire');
  const doneByTenant = (report.extraLines ?? []).filter((l) => l.kind === 'realisee_locataire');
  const KIND = { main_oeuvre: "Main-d'œuvre", penalite: 'Pénalité', autre: 'Autre retenue' };
  const rentOwed = num(report.rentOwedAmount) || num(report.rentArrearsAmount);
  const knownExtra = extra.reduce((s, l) => s + l.amount, 0);
  const peintureOverflow = Math.max(0, num(report.totalDeductions) - itemsTotal - num(report.otherDeductionsAmount) - num(report.rentArrearsAmount));
  const legacyOther = extra.length === 0 ? num(report.otherDeductionsAmount) : 0;
  const gross = itemsTotal + knownExtra + legacyOther + peintureOverflow + rentOwed;
  const solde = num(report.depositAmount) - gross;

  y = ensureSpace(doc, y, 120);
  y = D.drawSection(doc, y, 'Point de sortie — décompte de la caution');
  const rows = [{ cells: ['Caution de loyer versée à l’entrée', 'Montant détenu', formatFcfa(report.depositAmount)], style: 'success' }];
  if (itemsTotal > 0) rows.push({ cells: ['Dégradations constatées', 'Voir le détail pièce par pièce ci-dessus', `- ${formatFcfa(itemsTotal)}`], style: 'danger' });
  for (const l of extra) rows.push({ cells: [KIND[l.kind] ?? 'Retenue', l.label, `- ${formatFcfa(l.amount)}`], style: 'danger' });
  if (legacyOther > 0) rows.push({ cells: ['Autres retenues', report.otherDeductionsNote ?? '', `- ${formatFcfa(legacyOther)}`], style: 'danger' });
  if (rentOwed > 0) rows.push({ cells: ['Loyers impayés', 'Déduits automatiquement de la caution', `- ${formatFcfa(rentOwed)}`], style: 'danger' });
  if (peintureOverflow > 0) rows.push({ cells: ['Dépassement caution peinture', 'Reporté sur la caution de loyer', `- ${formatFcfa(peintureOverflow)}`], style: 'danger' });
  for (const l of doneByTenant) rows.push({ cells: ['Réparation effectuée par le locataire', l.label, '0'], style: 'muted' });
  rows.push({ cells: ['Total des retenues', '', `- ${formatFcfa(gross)}`], style: 'danger' });
  y = drawStyledTable(doc, y, [
    { title: 'Désignation', w: 170 },
    { title: 'Détail', w: 225 },
    { title: 'Montant (FCFA)', w: 100, align: 'right' },
  ], rows, {
    totalRow: solde >= 0
      ? { cells: ['Solde à restituer au locataire', report.refundPaymentMethod ? `Réglé par ${ADDITIONAL_DEPOSIT_PAYMENT_METHOD_LABELS[report.refundPaymentMethod] ?? report.refundPaymentMethod}` : '', formatFcfa(solde)], style: 'success' }
      : { cells: ['Reste dû par le locataire', 'Les retenues dépassent la caution', formatFcfa(-solde)], style: 'danger' },
  });
  if (solde < 0) {
    const res = report.balanceResolution === 'paid'
      ? `Le locataire règle la différence de ${formatFcfa(-solde)}${report.balancePaymentMethod ? ` (${ADDITIONAL_DEPOSIT_PAYMENT_METHOD_LABELS[report.balancePaymentMethod] ?? report.balancePaymentMethod})` : ''}.`
      : report.balanceResolution === 'repairs_by_tenant'
        ? `Le locataire s’engage à effectuer lui-même les réparations correspondantes (équivalent de ${formatFcfa(-solde)}).`
        : `Le locataire doit compléter ${formatFcfa(-solde)} ou effectuer les réparations avant la remise des clés.`;
    doc.font(FONT_SANS_BOLD).fontSize(9).fillColor(DANGER_FG).text(res + (report.balanceNote ? ` ${report.balanceNote}` : ''), CONTENT_LEFT, y - 6, { width: CONTENT_WIDTH });
    y = doc.y + 12;
  }
  return y;
}

function streamMoveOutPdf(res, { tenant, renter, property, lease, report, moveInZones = [], additionalDeposits = [], verificationCode }) {
  // zoneKey::itemKey -> condition à l'entrée, pour expliquer la transition
  // d'état ("Bon état → Mauvais état") à côté de chaque élément facturé.
  const moveInConditionByKey = new Map();
  for (const zone of moveInZones) {
    for (const item of zone.items) {
      moveInConditionByKey.set(`${zone.key}::${item.key}`, item.condition);
    }
  }
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="pv-sortie-${renter.last_name}.pdf"`);
  doc.pipe(res);

  drawHeader(doc, tenant, {
    title: 'PROCÈS-VERBAL DE SORTIE',
    light: true,
    subtitle: '& décompte de caution',
    meta: [['Référence unité', property.unit_code ?? '—'], ...(verificationCode ? [['Code de vérification', verificationCode]] : [])],
  });
  doc.font(FONT_SANS).fontSize(9.5).fillColor(INK_SOFT).text("État des lieux de sortie réalisé le ", 50, doc.y, { continued: true });
  doc.font(FONT_SANS_BOLD).fillColor(INK).text(formatDateFr(report.conductedAt));

  const tenantName = `${renter.first_name} ${renter.last_name}`;
  const agentName = report.finalizedBy?.name ?? report.conductedBy?.name ?? null;
  let y = doc.y + 18;
  y = drawInfoPanel(
    doc,
    [
      ['Locataire', tenantName],
      ['Bien loué', `${propertyLabel(property)}${propertyAddress(property) ? ', ' + propertyAddress(property) : ''}`],
      ['Unité', property.unit_code ?? '—'],
      ['Durée du bail', `${formatDateFr(isoDateOnly(lease.start_date))} au ${formatDateFr(report.conductedAt)}`],
      ['État des lieux réalisé le', formatDateFr(report.conductedAt)],
      ['Réalisé par', report.conductedBy?.name ?? '—'],
    ],
    y,
  );
  y = drawInspectionSummary(doc, report.zones, y);
  y = drawInspectionZones(doc, report.zones, y, { moveInConditionByKey, showBilling: true });

  y = drawExitStatement(doc, report, y);

  // Cautions supplémentaires (étape 43, SBEE/SONEB/peinture) — chacune distincte de la caution de
  // loyer ci-dessus (compte 165 unique, mais des lignes SÉPARÉES sur ce PV pour rester claires, comme
  // demandé par l'utilisateur), une ligne par caution encore concernée par cette sortie (restituée).
  const returnedAdditionalDeposits = additionalDeposits.filter((d) => d.status === 'returned');
  if (returnedAdditionalDeposits.length > 0) {
    if (y > doc.page.height - doc.page.margins.bottom - 40) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    doc.font(FONT_SANS_BOLD).fontSize(11).fillColor(PRIMARY).text('CAUTIONS SUPPLÉMENTAIRES', 50, y);
    y = doc.y + 8;
    for (const d of returnedAdditionalDeposits) {
      if (y > doc.page.height - doc.page.margins.bottom - 55) {
        doc.addPage();
        y = doc.page.margins.top;
      }
      const boxH = d.deductionAmount > 0 ? 66 : 46;
      drawPanel(doc, 50, y, 495, boxH);
      const by = y + 12;
      drawPanelRow(doc, d.typeLabel, formatFcfa(d.amount), 65, by, { labelWidth: 335, valueWidth: 130 });
      let ly = by + 20;
      if (d.deductionAmount > 0) {
        drawPanelRow(
          doc,
          d.deductionNote || 'Retenue',
          `- ${formatFcfa(d.deductionAmount)}`,
          65,
          ly,
          { labelWidth: 335, valueWidth: 130, valueColor: DANGER_FG },
        );
        ly += 20;
      }
      const methodLabel = d.returnedMethod ? ADDITIONAL_DEPOSIT_PAYMENT_METHOD_LABELS[d.returnedMethod] ?? d.returnedMethod : null;
      const returnedLabel = methodLabel ? `Restitué au locataire (${methodLabel})` : 'Retenue intégrale — rien à restituer';
      drawPanelRow(doc, returnedLabel, formatFcfa(d.returnedAmount ?? 0), 65, ly, {
        labelWidth: 335,
        valueWidth: 130,
        valueColor: d.returnedAmount > 0 ? SUCCESS_FG : MUTED,
      });
      y += boxH + 10;
    }
    y += 10;
  }

  y = drawGeneralNotes(doc, report.generalNotes, y);
  y = drawTenantReserves(doc, report.tenantReserves, y);
  y = drawReopenedNotice(doc, report, y);
  drawPrintSignatureBoxes(doc, y, { tenantName, agentName, companyName: tenant.company_name });

  drawFooter(doc, { verificationCode });
  doc.end();
}

/**
 * Note de traçabilité (étape 48, étendue le 2026-10-17 pour la crédibilité du
 * document) — si cette fiche a été rouverte puis corrigée, le document final
 * dit quand, par qui, pourquoi (motif saisi par le DG à la réouverture) et
 * CE QUI a changé (`correctionChanges`, calculé à la refinalisation — voir
 * services/inspection.js `diffInspectionReport`). Affiché au locataire/
 * propriétaire : plus crédible qu'un simple « ceci a été corrigé ».
 */
function drawReopenedNotice(doc, report, y) {
  if (!report.reopenedAt) return y;
  const changes = Array.isArray(report.correctionChanges) ? report.correctionChanges : [];
  const lines = [
    `Document corrigé le ${formatDateFr(report.reopenedAt.slice(0, 10))}${report.reopenedBy ? ` par ${report.reopenedBy.name}` : ''}${report.reopenReason ? ` — motif : ${report.reopenReason}` : ''}.`,
  ];
  if (changes.length > 0) {
    lines.push(`Changements apportés : ${changes.join(' ; ')}.`);
  } else {
    lines.push('Aucun changement de contenu détecté par rapport à la version précédente.');
  }
  const text = lines.join(' ');
  const height = doc.font(FONT_SANS).fontSize(8).heightOfString(text, { width: 495 });
  y = ensureSpace(doc, y, height + 6);
  doc.font(FONT_SANS).fontSize(8).fillColor(FAINT).text(text, 50, y, { width: 495 });
  return y + height + 6;
}

/** Deux cadres vides (locataire / cabinet) à signer à la main après impression, jamais coupés entre deux pages. */
function drawPrintSignatureBoxes(doc, y, { tenantName, agentName, companyName }) {
  const H = 130;
  y = ensureSpace(doc, y + 6, H + 40);
  y = D.drawSection(doc, y, 'Signatures des parties');
  doc.font(FONT_SANS).fontSize(8.5).fillColor(MUTED).text('Document à imprimer, puis à dater et signer à la main par chacune des parties, précédé de « Lu et approuvé ».', CONTENT_LEFT, y, { width: CONTENT_WIDTH });
  y = doc.y + 8;
  const W = (CONTENT_WIDTH - 16) / 2;
  const boxes = [
    { title: 'Le locataire', name: tenantName },
    { title: 'Le bailleur / mandataire', name: agentName ? `${agentName}${companyName ? ` — ${companyName}` : ''}` : companyName },
  ];
  boxes.forEach((b, i) => {
    const x = CONTENT_LEFT + i * (W + 16);
    doc.roundedRect(x, y, W, H, 6).lineWidth(0.9).strokeColor(BORDER_STRONG).stroke();
    doc.rect(x, y, W, 22).fill(PRIMARY);
    doc.font(FONT_SANS_BOLD).fontSize(9).fillColor('#FFFFFF').text(b.title.toUpperCase(), x + 10, y + 7, { width: W - 20, lineBreak: false, characterSpacing: 0.4 });
    doc.font(FONT_SANS).fontSize(8.5).fillColor(INK).text(`Nom : ${b.name ?? '………………………………'}`, x + 10, y + 30, { width: W - 20, lineBreak: false });
    doc.fillColor(INK).text('Date : ____ / ____ / ________', x + 10, y + 46, { width: W - 20, lineBreak: false });
    doc.text('Lieu : ……………………………………', x + 10, y + 62, { width: W - 20, lineBreak: false });
    doc.font(FONT_SANS).fontSize(7.5).fillColor(FAINT).text('Signature', x + 10, y + H - 16, { width: W - 20, lineBreak: false });
  });
  return y + H + 12;
}

/**
 * État des lieux d'ENTRÉE, en PDF (étape 48 — n'existait pas avant : seule la
 * sortie s'exportait, alors que le locataire signe les deux). Même grille
 * zones/éléments que le PV de sortie, sans les colonnes de retenue/caution
 * (`showBilling: false`) : à l'entrée, on CONSTATE un état, on ne facture
 * rien.
 */
function streamMoveInPdf(res, { tenant, renter, property, lease, report, verificationCode }) {
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="etat-des-lieux-entree-${renter.last_name}.pdf"`);
  doc.pipe(res);

  drawHeader(doc, tenant, {
    title: "ÉTAT DES LIEUX D'ENTRÉE",
    light: true,
    subtitle: 'Procès-verbal contradictoire',
    meta: [['Référence unité', property.unit_code ?? '—'], ...(verificationCode ? [['Code de vérification', verificationCode]] : [])],
  });
  doc.font(FONT_SANS).fontSize(9.5).fillColor(INK_SOFT).text("État des lieux d'entrée réalisé le ", 50, doc.y, { continued: true });
  doc.font(FONT_SANS_BOLD).fillColor(INK).text(formatDateFr(report.conductedAt));

  const tenantName = `${renter.first_name} ${renter.last_name}`;
  const agentName = report.finalizedBy?.name ?? report.conductedBy?.name ?? null;
  let y = doc.y + 18;
  y = drawInfoPanel(
    doc,
    [
      ['Locataire', tenantName],
      ['Bien loué', `${propertyLabel(property)}${propertyAddress(property) ? ', ' + propertyAddress(property) : ''}`],
      ['Unité', property.unit_code ?? '—'],
      ['Date d’entrée', formatDateFr(isoDateOnly(lease.start_date))],
      ['État des lieux réalisé le', formatDateFr(report.conductedAt)],
      ['Réalisé par', report.conductedBy?.name ?? '—'],
    ],
    y,
  );
  y = drawInspectionSummary(doc, report.zones, y);
  y = drawInspectionZones(doc, report.zones, y, { showBilling: false });
  y = drawGeneralNotes(doc, report.generalNotes, y);
  y = drawTenantReserves(doc, report.tenantReserves, y);
  y = drawReopenedNotice(doc, report, y);
  drawPrintSignatureBoxes(doc, y, { tenantName, agentName, companyName: tenant.company_name });

  drawFooter(doc, { verificationCode });
  doc.end();
}

/**
 * Fiche VIERGE (entrée ou sortie), à imprimer pour un état des lieux réalisé entièrement à la main sur
 * le terrain (demande utilisateur, 2026-11-03 : « reconstituer tous les éléments de notre état des lieux
 * qu'on puisse télécharger... pour des états des lieux manuels »). Reconstitue la grille zones/éléments
 * standard (`cloneMasterZones`, services/inspection.js) — jamais liée à un bail en particulier : un outil
 * générique, téléchargeable à tout moment, à ressaisir ensuite dans l'écran habituel une fois rempli à la
 * main. Trois cases à cocher par élément (Bon état / Mauvais état / Sous réserve — mêmes trois états que
 * la saisie en ligne), une ligne d'observations, et (sortie uniquement) une ligne de retenue.
 */
/**
 * Grille en tableau compact (demande utilisateur, 2026-11-03 : « réduire le nombre de pages, 9 → 4 ») —
 * même esprit que `drawInspectionZones` (le tableau du PV rempli) plutôt que l'ancienne présentation en
 * grandes cartes empilées (4 lignes/élément, ~80-90pt) qui gonflait le document à 7-9 pages pour rien :
 * une seule ligne par élément (~28pt), cases BE/ME/SR et ligne d'observation/retenue sur la même rangée.
 */
function drawBlankChecklistZones(doc, zones, y, { showRetenue }) {
  const ROW_H = 28;
  const cols = showRetenue
    ? [
        { key: 'label', title: 'Élément', x: CONTENT_LEFT, w: 150 },
        { key: 'state', title: 'État (cocher)', x: CONTENT_LEFT + 150, w: 135 },
        { key: 'obs', title: 'Observations', x: CONTENT_LEFT + 285, w: 140 },
        { key: 'amount', title: 'Retenue (FCFA)', x: CONTENT_LEFT + 425, w: 70 },
      ]
    : [
        { key: 'label', title: 'Élément', x: CONTENT_LEFT, w: 170 },
        { key: 'state', title: 'État (cocher)', x: CONTENT_LEFT + 170, w: 155 },
        { key: 'obs', title: 'Observations', x: CONTENT_LEFT + 325, w: 170 },
      ];
  const col = Object.fromEntries(cols.map((c) => [c.key, c]));
  const PAD = 6;

  function drawZoneHeader(zone, yy, continued) {
    doc.roundedRect(CONTENT_LEFT, yy, CONTENT_WIDTH, 20, 4).fill(PRIMARY_BG);
    doc.rect(CONTENT_LEFT, yy, 3, 20).fill(PRIMARY);
    doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(PRIMARY).text(`${zone.label}${continued ? ' (suite)' : ''}`, CONTENT_LEFT + 10, yy + 5, { width: 400, lineBreak: false });
    yy += 20;
    doc.rect(CONTENT_LEFT, yy, CONTENT_WIDTH, 16).fill(PRIMARY);
    for (const c of cols) {
      doc.font(FONT_SANS_BOLD).fontSize(7.5).fillColor('#FFFFFF').text(c.title, c.x + PAD, yy + 4.5, { width: c.w - PAD * 2, lineBreak: false });
    }
    yy += 16;
    return yy;
  }

  for (const zone of zones) {
    y = ensureSpace(doc, y, 50);
    y = drawZoneHeader(zone, y, false);

    for (const item of zone.items) {
      if (y + ROW_H > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        y = drawZoneHeader(zone, doc.page.margins.top, true);
      }
      const top = y + 7;
      doc.font(FONT_SANS_BOLD).fontSize(8.5).fillColor(INK).text(item.label, col.label.x + PAD, top, { width: col.label.w - PAD * 2, height: 12, lineBreak: false, ellipsis: true });

      // Trois cases à cocher (☐), mêmes trois états que la saisie en ligne (BE/ME/SR) — dessinées comme
      // de vrais petits carrés (jamais un simple caractère ☐, peu fiable selon la police/le moteur PDF),
      // toutes les trois sur la même ligne pour tenir dans une rangée de tableau.
      let cx = col.state.x + PAD;
      for (const code of ['BE', 'ME', 'SR']) {
        doc.rect(cx, top + 0.5, 7, 7).lineWidth(0.8).strokeColor(INK_SOFT).stroke();
        doc.font(FONT_SANS).fontSize(7.5).fillColor(INK_SOFT).text(code, cx + 9, top, { lineBreak: false });
        cx += 9 + doc.widthOfString(code) + 11;
      }

      // Observations/retenue : une simple ligne à remplir à la main (jamais besoin de plusieurs lignes
      // sur une fiche VIERGE — l'agent écrit en petit, et le PV en ligne reste l'endroit pour le détail).
      doc.moveTo(col.obs.x + PAD, top + 9).lineTo(col.obs.x + col.obs.w - PAD, top + 9).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke();
      if (showRetenue) {
        doc.moveTo(col.amount.x + PAD, top + 9).lineTo(col.amount.x + col.amount.w - PAD, top + 9).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke();
      }

      doc.rect(CONTENT_LEFT, y, CONTENT_WIDTH, ROW_H).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke();
      for (const c of cols.slice(1)) doc.moveTo(c.x, y).lineTo(c.x, y + ROW_H).lineWidth(0.5).strokeColor(BORDER_STRONG).stroke();
      y += ROW_H;
    }
    y += 8;
  }
  return y;
}

/** Cadre d'identification VIERGE (lignes à remplir à la main) — même esprit que `drawInfoPanel`, sans valeurs. */
function drawBlankInfoPanel(doc, labels, y) {
  y = ensureSpace(doc, y, 70);
  y = D.drawSection(doc, y, 'Informations générales (à remplir)');
  const colW = (CONTENT_WIDTH - 16) / 2;
  labels.forEach((label, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const x = CONTENT_LEFT + col * (colW + 16);
    const ly = y + row * 26;
    doc.font(FONT_SANS).fontSize(8).fillColor(MUTED).text(label, x, ly, { lineBreak: false });
    doc.moveTo(x, ly + 15).lineTo(x + colW, ly + 15).lineWidth(0.6).strokeColor(BORDER_STRONG).stroke();
  });
  return y + Math.ceil(labels.length / 2) * 26 + 10;
}

function streamInspectionBlankFormPdf(res, { tenant, kind, zones }) {
  const isSortie = kind === 'sortie';
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="etat-des-lieux-${kind}-fiche-vierge.pdf"`);
  doc.pipe(res);

  drawHeader(doc, tenant, {
    title: isSortie ? 'ÉTAT DES LIEUX DE SORTIE' : "ÉTAT DES LIEUX D'ENTRÉE",
    light: true,
    subtitle: 'Fiche vierge — à remplir manuellement sur le terrain',
  });
  doc
    .font(FONT_SANS)
    .fontSize(8.5)
    .fillColor(MUTED)
    .text('Une fois complétée à la main, ressaisissez son contenu dans la fiche en ligne habituelle.', 50, doc.y, { width: CONTENT_WIDTH });

  let y = doc.y + 16;
  y = drawBlankInfoPanel(
    doc,
    isSortie
      ? ['Locataire', 'Bien loué / Unité', 'Date de sortie', 'Réalisé par', 'Caution versée (FCFA)', 'Mode de règlement prévu']
      : ['Locataire', 'Bien loué / Unité', "Date d'entrée", 'Réalisé par'],
    y,
  );
  y = drawBlankChecklistZones(doc, zones, y, { showRetenue: isSortie });
  y = ensureSpace(doc, y, 80);
  doc.font(FONT_SANS).fontSize(8).fillColor(MUTED).text('Notes générales :', CONTENT_LEFT, y, { lineBreak: false });
  y += 12;
  for (let i = 0; i < 3; i += 1) {
    doc.moveTo(CONTENT_LEFT, y).lineTo(CONTENT_LEFT + CONTENT_WIDTH, y).lineWidth(0.6).strokeColor(BORDER_STRONG).stroke();
    y += 16;
  }
  drawPrintSignatureBoxes(doc, y, { tenantName: null, agentName: null, companyName: tenant.company_name });

  drawFooter(doc);
  doc.end();
}

const PAYMENT_METHOD_LABELS = {
  especes: 'Espèces',
  mobile_money: 'Mobile Money',
  virement: 'Virement bancaire',
  cheque: 'Chèque',
  // Réglé par prélèvement sur la caution à la sortie (demande utilisateur, 2026-10-18) — jamais
  // sélectionnable manuellement, uniquement généré par `POST /:leaseId/move-out-report/finalize`.
  caution: 'Prélevé sur la caution',
};

const UNIT_STATUS_LABELS = { libre: 'Libre', loue: 'Loué', reserve: 'Réservé' };

// ────────────────────────────────────────────────────────────────────────
// Carnet des charges SONEB/SBEE (étape 31)
// ────────────────────────────────────────────────────────────────────────

const POINT_STATUS_LABELS = {
  paiement_non_renseigne: 'Paiement à déclarer',
  a_recouvrer: 'À recouvrer',
  a_charge_proprietaire: 'À charge du propriétaire',
  solde: 'Soldé',
};
const POINT_STATUS_COLORS = {
  paiement_non_renseigne: MUTED,
  a_recouvrer: WARNING_FG,
  a_charge_proprietaire: DANGER_FG,
  solde: SUCCESS_FG,
};
const UTILITY_SHORT = { soneb: 'SONEB', sbee: 'SBEE' };
const PAYMENT_METHOD_SHORT = { especes: 'Espèces', mobile_money: 'Mobile M.', virement: 'Virement', cheque: 'Chèque' };
// Limite basse du contenu avant de basculer sur une nouvelle page (le pied de page occupe y ≥ 772).
const CONTENT_BOTTOM = 715;

/** Montant sans suffixe, pour les colonnes de tableau (l'unité FCFA est rappelée en en-tête). */
function formatAmountPlain(amount) {
  return formatFcfa(amount).replace(' FCFA', '');
}

/** Texte sur UNE ligne, tronqué avec « … » s'il dépasse la colonne (jamais de retour à la ligne : la hauteur d'une ligne de tableau reste fixe). */
function cellText(doc, text, x, y, width, { font = FONT_SANS, size = 9, color = INK, align = 'left' } = {}) {
  doc.font(font).fontSize(size).fillColor(color);
  let t = String(text ?? '');
  if (doc.widthOfString(t) > width) {
    while (t.length > 1 && doc.widthOfString(`${t}…`) > width) t = t.slice(0, -1);
    t = `${t.trimEnd()}…`;
  }
  doc.text(t, x, y, { width, align, lineBreak: false });
}

function drawTableHeader(doc, columns, y) {
  doc.font(FONT_SANS_BOLD).fontSize(7.5).fillColor(MUTED);
  for (const c of columns) {
    doc.text(c.label, c.x, y, { width: c.width, align: c.align ?? 'left', characterSpacing: 0.3, lineBreak: false });
  }
  const lineY = y + 13;
  doc.moveTo(50, lineY).lineTo(545, lineY).strokeColor(BORDER_STRONG).lineWidth(1).stroke();
  return lineY + 8;
}

/** Passe à une nouvelle page si la place manque, en redessinant l'en-tête de tableau. */
function ensureRoom(doc, y, needed, columns) {
  if (y + needed <= CONTENT_BOTTOM) return y;
  doc.addPage();
  return columns ? drawTableHeader(doc, columns, 50) : 50;
}

const POINT_COLUMNS = [
  { label: 'RELEVÉ', x: 50, width: 150 },
  { label: 'FACTURE MÈRE', x: 205, width: 70, align: 'right' },
  { label: 'FACTURÉ', x: 280, width: 65, align: 'right' },
  { label: 'ENCAISSÉ', x: 350, width: 65, align: 'right' },
  { label: 'RESTE', x: 420, width: 55, align: 'right' },
  { label: 'STATUT', x: 482, width: 63 },
];

/** Tableau « point par relevé » : facture mère payée, facturé, encaissé, reste au propriétaire. */
function drawPointTable(doc, batches, totals, y) {
  y = drawTableHeader(doc, POINT_COLUMNS, y);
  for (const b of batches) {
    y = ensureRoom(doc, y, 30, POINT_COLUMNS);
    const [c0, c1, c2, c3, c4, c5] = POINT_COLUMNS;
    cellText(doc, `${b.propertyCode} · ${UTILITY_SHORT[b.utilityType] ?? b.utilityType}`, c0.x, y, c0.width, { font: FONT_SANS_BOLD });
    cellText(doc, formatMonthLabel(b.periodStart.slice(0, 7)), c0.x, y + 11, c0.width, { size: 7.5, color: MUTED });
    const invoice = b.mainPaid != null ? b.mainPaid : b.mainInvoice;
    cellText(doc, invoice != null ? formatAmountPlain(invoice) : '—', c1.x, y, c1.width, {
      font: FONT_MONO_BOLD, size: 8.5, align: 'right', color: b.mainPaid != null ? INK : MUTED,
    });
    cellText(doc, b.mainPaid != null ? `payée le ${formatDateSlash(b.mainPaidAt)}` : 'non déclarée', c1.x - 10, y + 11, c1.width + 10, {
      size: 6.5, color: MUTED, align: 'right',
    });
    cellText(doc, formatAmountPlain(b.billed), c2.x, y, c2.width, { font: FONT_MONO_BOLD, size: 8.5, align: 'right' });
    cellText(doc, formatAmountPlain(b.collected), c3.x, y, c3.width, { font: FONT_MONO_BOLD, size: 8.5, align: 'right' });
    cellText(doc, b.gap != null ? formatAmountPlain(b.gap) : '—', c4.x, y, c4.width, {
      font: FONT_MONO_BOLD, size: 8.5, align: 'right', color: b.gap != null && b.gap > 0 ? DANGER_FG : INK,
    });
    cellText(doc, POINT_STATUS_LABELS[b.status] ?? b.status, c5.x, y, c5.width, {
      size: 7, color: POINT_STATUS_COLORS[b.status] ?? MUTED,
    });
    y += 30;
  }
  // Ligne de total (uniquement sur les relevés dont la facture mère est déclarée payée pour « reste »).
  y = ensureRoom(doc, y, 26, POINT_COLUMNS);
  doc.moveTo(50, y - 4).lineTo(545, y - 4).strokeColor(BORDER_STRONG).lineWidth(1).stroke();
  const [c0, c1, c2, c3, c4] = POINT_COLUMNS;
  cellText(doc, 'Total', c0.x, y + 2, c0.width, { font: FONT_SANS_BOLD });
  cellText(doc, formatAmountPlain(totals.mainPaidTotal), c1.x, y + 2, c1.width, { font: FONT_MONO_BOLD, size: 8.5, align: 'right' });
  cellText(doc, formatAmountPlain(totals.billedTotal), c2.x, y + 2, c2.width, { font: FONT_MONO_BOLD, size: 8.5, align: 'right' });
  cellText(doc, formatAmountPlain(totals.collectedTotal), c3.x, y + 2, c3.width, { font: FONT_MONO_BOLD, size: 8.5, align: 'right' });
  cellText(doc, formatAmountPlain(totals.gapTotal), c4.x, y + 2, c4.width, {
    font: FONT_MONO_BOLD, size: 8.5, align: 'right', color: totals.gapTotal > 0 ? DANGER_FG : SUCCESS_FG,
  });
  return y + 26;
}

/** Panneau de synthèse : le point (facture mère payée vs encaissé) puis, si connu, le compte à reverser. */
function drawCarnetSummary(doc, carnet, y) {
  const t = carnet.totals;
  const rows = [
    ['Facture mère payée par le propriétaire', formatFcfa(t.mainPaidTotal), INK],
    ['Encaissé chez les locataires (relevés)', formatFcfa(t.collectedTotal), INK],
    ['Impayés des locataires (encore récupérables)', formatFcfa(t.tenantUnpaidTotal), t.tenantUnpaidTotal > 0 ? WARNING_FG : INK],
    ['Consommation non refacturée', formatFcfa(t.nonRebilledTotal), INK],
    ['Reste à la charge du propriétaire', formatFcfa(t.gapTotal), t.gapTotal > 0 ? DANGER_FG : SUCCESS_FG],
  ];
  const height = rows.length * 17 + 16;
  drawPanel(doc, 50, y, 495, height);
  rows.forEach(([label, value, color], i) => {
    const last = i === rows.length - 1;
    drawPanelRow(doc, label, value, 66, y + 10 + i * 17, { labelWidth: 290, valueWidth: 155, valueColor: color, fontSize: last ? 10.5 : 9.5 });
  });
  y += height + 8;

  if (t.pendingPaymentCount > 0) {
    doc.font(FONT_SANS).fontSize(8).fillColor(WARNING_FG).text(
      `${t.pendingPaymentCount} facture(s) mère(s) (${formatFcfa(t.pendingInvoiceAmount)}) pas encore déclarée(s) payée(s) : non comptée(s) dans le reste ci-dessus.`,
      50, y, { width: 495 },
    );
    y = doc.y + 8;
  }

  if (carnet.account) {
    const a = carnet.account;
    const accRows = [
      ['Charges encaissées à ce jour (toutes factures)', formatFcfa(a.collected), INK],
      ['Déjà reversées au propriétaire', formatFcfa(a.remitted), INK],
      ['Reste à reverser au propriétaire', formatFcfa(a.balance), PRIMARY],
    ];
    const accHeight = accRows.length * 17 + 16;
    drawPanel(doc, 50, y, 495, accHeight, { fill: PRIMARY_BG, stroke: PRIMARY_BORDER });
    accRows.forEach(([label, value, color], i) => {
      const last = i === accRows.length - 1;
      drawPanelRow(doc, label, value, 66, y + 10 + i * 17, { labelWidth: 290, valueWidth: 155, valueColor: color, fontSize: last ? 10.5 : 9.5 });
    });
    y += accHeight + 8;
  }
  return y;
}

const ENTRY_COLUMNS = [
  { label: 'DATE', x: 50, width: 55 },
  { label: 'LOCATAIRE', x: 108, width: 130 },
  { label: 'BIEN · UNITÉ', x: 241, width: 90 },
  { label: 'FLUIDE · PÉRIODE', x: 334, width: 90 },
  { label: 'MODE', x: 427, width: 45 },
  { label: 'MONTANT', x: 475, width: 70, align: 'right' },
];

/** Carnet des entrées : chaque règlement de charge reçu d'un locataire. */
function drawEntriesTable(doc, entries, y) {
  if (entries.items.length === 0) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Aucune charge encaissée sur cette période.', 50, y);
    return doc.y + 10;
  }
  y = drawTableHeader(doc, ENTRY_COLUMNS, y);
  for (const e of entries.items) {
    y = ensureRoom(doc, y, 18, ENTRY_COLUMNS);
    const [c0, c1, c2, c3, c4, c5] = ENTRY_COLUMNS;
    cellText(doc, formatDateSlash(e.paidAt), c0.x, y, c0.width, { font: FONT_MONO, size: 8.5 });
    cellText(doc, e.renterName, c1.x, y, c1.width);
    // Les codes d'unité reprennent déjà celui du Bien (« AUD-002-U03 ») : ne pas le répéter.
    const unitLabel = e.unitCode.startsWith(e.propertyCode) ? e.unitCode : `${e.propertyCode} · ${e.unitCode}`;
    cellText(doc, unitLabel, c2.x, y, c2.width, { color: INK_SOFT, size: 8.5 });
    cellText(doc, `${UTILITY_SHORT[e.utilityType] ?? e.utilityType} ${formatMonthLabel(e.periodStart.slice(0, 7))}${e.batchId == null ? ' (indiv.)' : ''}`, c3.x, y, c3.width, { color: INK_SOFT, size: 8 });
    cellText(doc, PAYMENT_METHOD_SHORT[e.paymentMethod] ?? e.paymentMethod, c4.x, y, c4.width, { color: MUTED, size: 7.5 });
    cellText(doc, formatAmountPlain(e.amount), c5.x, y, c5.width, { font: FONT_MONO_BOLD, size: 8.5, align: 'right' });
    y += 18;
  }
  y = ensureRoom(doc, y, 22, ENTRY_COLUMNS);
  doc.moveTo(50, y - 3).lineTo(545, y - 3).strokeColor(BORDER_STRONG).lineWidth(1).stroke();
  cellText(doc, `Total encaissé (${entries.items.length} règlement${entries.items.length > 1 ? 's' : ''})`, 50, y + 2, 300, { font: FONT_SANS_BOLD });
  cellText(doc, formatAmountPlain(entries.total), 475, y + 2, 70, { font: FONT_MONO_BOLD, size: 9, align: 'right' });
  y += 22;
  if (entries.outsideBatchesTotal > 0) {
    doc.font(FONT_SANS).fontSize(7.5).fillColor(MUTED).text(
      `dont ${formatFcfa(entries.outsideBatchesTotal)} de factures individuelles saisies hors relevé de compteurs (« indiv. »), absentes du tableau « point par relevé ».`,
      50, y, { width: 495 },
    );
    y = doc.y + 6;
  }
  return y;
}

const REMITTANCE_COLUMNS = [
  { label: 'DATE', x: 50, width: 70 },
  { label: 'LIBELLÉ', x: 125, width: 230 },
  { label: 'MODE', x: 360, width: 100 },
  { label: 'MONTANT', x: 465, width: 80, align: 'right' },
];

function drawRemittancesTable(doc, remittances, y, { emptyText = 'Aucun reversement sur cette période.' } = {}) {
  if (remittances.length === 0) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text(emptyText, 50, y);
    return doc.y + 10;
  }
  y = drawTableHeader(doc, REMITTANCE_COLUMNS, y);
  for (const r of remittances) {
    y = ensureRoom(doc, y, 18, REMITTANCE_COLUMNS);
    const [c0, c1, c2, c3] = REMITTANCE_COLUMNS;
    cellText(doc, formatDateSlash(r.paidAt), c0.x, y, c0.width, { font: FONT_MONO, size: 8.5 });
    cellText(doc, r.periodLabel || r.notes || '—', c1.x, y, c1.width, { size: 8.5 });
    cellText(doc, PAYMENT_METHOD_LABELS[r.paymentMethod] ?? r.paymentMethod, c2.x, y, c2.width, { color: MUTED, size: 8.5 });
    cellText(doc, formatAmountPlain(r.amount), c3.x, y, c3.width, { font: FONT_MONO_BOLD, size: 8.5, align: 'right' });
    y += 18;
  }
  return y + 4;
}

function periodLabelFr(from, to) {
  // Pas de flèche « → » : absente de l'alphabet WinAnsi des polices PDF standard (rendue en caractères parasites).
  const deMonth = (ym) => (/^[aeiou]/i.test(formatMonthLabel(ym)) ? `d'${formatMonthLabel(ym)}` : `de ${formatMonthLabel(ym)}`);
  return from === to ? formatMonthLabel(from) : `${deMonth(from)} à ${formatMonthLabel(to)}`;
}

function safeFilenamePart(name) {
  return String(name).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'proprietaire';
}

/**
 * Carnet des charges SONEB/SBEE d'un propriétaire (étape 31) : le point par
 * relevé (facture mère payée vs encaissé), le carnet des entrées (chaque
 * règlement reçu d'un locataire) et les reversements au propriétaire.
 * `verificationCode` : seulement pour la copie remise via le portail (cap de
 * 5 téléchargements + code de vérification, comme le relevé propriétaire).
 */
function streamUtilityCarnetPdf(res, { tenant, owner, carnet, verificationCode }) {
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="carnet-charges-${safeFilenamePart(owner.name)}.pdf"`);
  doc.pipe(res);

  const topY = drawHeader(doc, tenant, {
    title: 'CARNET DES CHARGES',
    subtitle: periodLabelFr(carnet.from, carnet.to),
    meta: [['Généré le', formatDateFr(new Date().toISOString().slice(0, 10))], ...(verificationCode ? [['Code de vérification', verificationCode]] : [])],
  });

  let y = topY;

  doc.font(FONT_SANS).fontSize(8).fillColor(MUTED).text('PROPRIÉTAIRE', 50, y, { characterSpacing: 0.6 });
  y += 13;
  doc.font(FONT_SANS_BOLD).fontSize(11).fillColor(INK).text(owner.name, 50, y);
  y += 15;
  if (owner.phone) {
    doc.font(FONT_MONO).fontSize(9).fillColor(MUTED).text(owner.phone, 50, y);
    y += 13;
  }
  y += 10;

  y = drawCarnetSummary(doc, carnet, y) + 8;

  y = ensureRoom(doc, y, 90, null);
  doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text('Point par relevé', 50, y);
  doc.font(FONT_SANS).fontSize(8).fillColor(MUTED).text('Montants en FCFA', 50, y + 3, { width: 495, align: 'right' });
  y = doc.y + 8;
  if (carnet.batches.length === 0) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Aucun relevé validé sur cette période.', 50, y);
    y = doc.y + 14;
  } else {
    y = drawPointTable(doc, carnet.batches, carnet.totals, y) + 6;
  }

  y = ensureRoom(doc, y, 90, null);
  doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text('Entrées : charges payées par les locataires', 50, y);
  doc.font(FONT_SANS).fontSize(8).fillColor(MUTED).text('Montants en FCFA', 50, y + 3, { width: 495, align: 'right' });
  y = doc.y + 8;
  y = drawEntriesTable(doc, carnet.entries, y) + 10;

  y = ensureRoom(doc, y, 80, null);
  doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text('Reversements au propriétaire (sur la période)', 50, y);
  y = doc.y + 8;
  y = drawRemittancesTable(doc, carnet.remittances, y);
  if (carnet.remittances.length > 0) {
    y = ensureRoom(doc, y, 20, null);
    cellText(doc, `Total reversé sur la période`, 50, y, 300, { font: FONT_SANS_BOLD });
    cellText(doc, formatAmountPlain(carnet.remittedInWindow), 465, y, 80, { font: FONT_MONO_BOLD, size: 9, align: 'right' });
  }

  drawFooter(doc, { verificationCode });
  doc.end();
}

/** Section « Charges SONEB / SBEE » du relevé propriétaire : version compacte du carnet. */
function drawChargesStatementSection(doc, charges, y) {
  y = ensureRoom(doc, y, 150, null);
  doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text('Charges SONEB / SBEE', 50, y);
  doc.font(FONT_SANS).fontSize(8).fillColor(MUTED).text(periodLabelFr(charges.from, charges.to), 50, y + 3, { width: 495, align: 'right' });
  y = doc.y + 8;

  if (charges.batches.length === 0 && !charges.account) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Aucun relevé de charges validé sur cette période.', 50, y);
    return doc.y + 10;
  }
  y = drawCarnetSummary(doc, charges, y);
  if (charges.batches.length > 0) {
    y = ensureRoom(doc, y, 80, null);
    y = drawPointTable(doc, charges.batches.slice(0, 18), charges.totals, y);
    if (charges.batches.length > 18) {
      doc.font(FONT_SANS).fontSize(7.5).fillColor(MUTED).text(`… et ${charges.batches.length - 18} autre(s) relevé(s) — voir le carnet des charges complet.`, 50, y - 6);
      y = doc.y + 8;
    }
  }
  if (charges.remittances.length > 0) {
    y = ensureRoom(doc, y, 70, null);
    doc.font(FONT_SANS_BOLD).fontSize(10).fillColor(INK).text('Derniers reversements de charges', 50, y);
    y = doc.y + 8;
    y = drawRemittancesTable(doc, charges.remittances.slice(0, 8), y);
  }
  return y;
}

/**
 * Relevé propriétaire : patrimoine géré (biens/unités, statut, loyer, locataire
 * en place) et historique des versements déjà effectués. Généré à la demande,
 * jamais stocké — comme l'attestation de loyer, la date est celle du jour.
 */
/**
 * Relevé propriétaire — refonte demandée par l'utilisateur : même langage
 * visuel que la quittance (`streamReceiptPdf`) : titre + bloc de méta-
 * données en libellés à droite, bloc d'identité, tableaux avec ligne
 * totale mise en évidence, plutôt que des paragraphes/listes libres.
 */
function streamOwnerStatementPdf(res, { tenant, owner, units, payouts, charges = null, depositTransfers = null, monthly = null, verificationCode }) {
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="releve-${owner.name.replace(/\s+/g, '-')}.pdf"`);
  doc.pipe(res);

  const topY = drawHeader(doc, tenant, {
    title: 'RELEVÉ PROPRIÉTAIRE',
    subtitle: owner.name,
    meta: [['Généré le', formatDateFr(new Date().toISOString().slice(0, 10))], ...(verificationCode ? [['Code de vérification', verificationCode]] : [])],
  });

  let y = topY;

  // --- Propriétaire ---
  doc.font(FONT_SANS).fontSize(8).fillColor(MUTED).text('PROPRIÉTAIRE', 50, y, { characterSpacing: 0.6 });
  y += 13;
  doc.font(FONT_SANS_BOLD).fontSize(11).fillColor(INK).text(owner.name, 50, y);
  y += 15;
  if (owner.phone) {
    doc.font(FONT_MONO).fontSize(9).fillColor(MUTED).text(owner.phone, 50, y);
    y += 13;
  }
  if (owner.address) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text(owner.address, 50, y, { width: 350 });
    y = doc.y;
  }
  y += 13;

  // --- Tableau : patrimoine géré ---
  const colUnit = { x: 50, width: 210 };
  const colStatus = { x: 265, width: 55 };
  const colRenter = { x: 325, width: 130 };
  const colRent = { x: 460, width: 85 };

  doc.font(FONT_SANS_BOLD).fontSize(8).fillColor(MUTED);
  doc.text('BIEN / UNITÉ', colUnit.x, y, { width: colUnit.width, characterSpacing: 0.3 });
  doc.text('STATUT', colStatus.x, y, { width: colStatus.width, characterSpacing: 0.3 });
  doc.text('LOCATAIRE', colRenter.x, y, { width: colRenter.width, characterSpacing: 0.3 });
  doc.text('LOYER MENSUEL', colRent.x, y, { width: colRent.width, align: 'right', characterSpacing: 0.3 });
  y += 14;
  doc.moveTo(50, y).lineTo(545, y).strokeColor(BORDER_STRONG).lineWidth(1).stroke();
  y += 10;

  if (units.length === 0) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Aucun bien enregistré.', 50, y);
    y = doc.y + 10;
  } else {
    for (const u of units) {
      if (y > 700) {
        doc.addPage();
        y = 50;
      }
      const unitLine = `${u.propertyCode} · ${u.unitCode} — ${u.designationLabel}${u.address ? `, ${u.address}` : ''}`;
      const rowHeight = Math.max(
        doc.font(FONT_SANS_BOLD).fontSize(9).heightOfString(unitLine, { width: colUnit.width }),
        14,
      );
      doc.font(FONT_SANS_BOLD).fontSize(9).fillColor(INK).text(unitLine, colUnit.x, y, { width: colUnit.width });
      doc
        .font(FONT_SANS)
        .fontSize(9)
        .fillColor(MUTED)
        .text(UNIT_STATUS_LABELS[u.status] ?? u.status, colStatus.x, y, { width: colStatus.width });
      doc
        .font(FONT_SANS)
        .fontSize(9)
        .fillColor(MUTED)
        .text(u.currentRenter ?? '—', colRenter.x, y, { width: colRenter.width });
      doc
        .font(FONT_MONO_BOLD)
        .fontSize(9)
        .fillColor(INK)
        .text(formatFcfa(u.monthlyRent), colRent.x, y, { width: colRent.width, align: 'right' });
      y += rowHeight + 12;
    }
  }

  const occupiedRent = units.filter((u) => u.status === 'loue').reduce((sum, u) => sum + u.monthlyRent, 0);
  const totalBoxHeight = 34;
  drawPanel(doc, 275, y, 270, totalBoxHeight, { fill: PRIMARY_BG, stroke: PRIMARY_BORDER });
  doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(INK).text('Loyers mensuels en cours', 290, y + 11, { width: 160 });
  doc
    .font(FONT_MONO_BOLD)
    .fontSize(12)
    .fillColor(PRIMARY)
    .text(formatFcfa(occupiedRent), 275, y + 9, { width: 255, align: 'right' });
  y += totalBoxHeight + 30;

  // --- Tableau : relevé mois par mois ---
  //
  // Demande du 2026-12-11 : « les sorties pour chaque mois, ce qui reste, les dépenses, les
  // versements ». Le relevé ne portait jusqu'ici que des cumuls ; un propriétaire qui demandait
  // « et en novembre ? » n'avait rien à lire. Placé AVANT l'historique des versements : on montre
  // d'abord le compte du mois, les versements n'en sont qu'une ligne.
  //
  // Montants sans le suffixe « FCFA », annoncé une fois en tête de section : huit colonnes sur une
  // A4 ne laissent pas la place de le répéter à chaque cellule.
  if (monthly && monthly.months.length > 0) {
    if (y > 620) {
      doc.addPage();
      y = 50;
    }
    doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text('Relevé mois par mois', 50, y);
    y = doc.y + 3;
    doc
      .font(FONT_SANS)
      .fontSize(8)
      .fillColor(MUTED)
      .text(
        monthly.commissionAtCollection
          ? 'Montants en FCFA. La commission est déduite de « lui revient ».'
          : 'Montants en FCFA. La commission est prélevée au reversement : elle n\'est pas déduite ci-dessous.',
        50, y, { width: 495 },
      );
    y = doc.y + 10;

    const mc = [
      { key: 'label', head: 'MOIS', x: 50, width: 62, align: 'left' },
      { key: 'collected', head: 'ENCAISSÉ', x: 112, width: 64, align: 'right' },
      { key: 'expenses', head: 'DÉPENSES', x: 176, width: 60, align: 'right' },
      { key: 'commission', head: 'COMMISSION', x: 236, width: 66, align: 'right' },
      { key: 'ownerShare', head: 'LUI REVIENT', x: 302, width: 66, align: 'right' },
      { key: 'paidOut', head: 'VERSÉ', x: 368, width: 58, align: 'right' },
      { key: 'monthRemaining', head: 'RESTE', x: 426, width: 58, align: 'right' },
      { key: 'balance', head: 'SOLDE', x: 484, width: 61, align: 'right' },
    ];
    const nombre = (n) => formatFcfa(n).replace(' FCFA', '');

    const têteTableau = () => {
      doc.font(FONT_SANS_BOLD).fontSize(7.5).fillColor(MUTED);
      for (const c of mc) doc.text(c.head, c.x, y, { width: c.width, align: c.align, characterSpacing: 0.3 });
      y += 13;
      doc.moveTo(50, y).lineTo(545, y).strokeColor(BORDER_STRONG).lineWidth(1).stroke();
      y += 9;
    };
    têteTableau();

    for (const m of monthly.months) {
      if (y > 720) {
        doc.addPage();
        y = 50;
        têteTableau();
      }
      doc.font(FONT_SANS_BOLD).fontSize(8.5).fillColor(INK).text(m.label, 50, y, { width: 62 });
      const cells = [
        [mc[1], nombre(m.collected), INK],
        [mc[2], m.expenses > 0 ? `-${nombre(m.expenses)}` : '—', MUTED],
        [mc[3], m.commission > 0 ? `${monthly.commissionAtCollection ? '-' : ''}${nombre(m.commission)}` : '—', MUTED],
        [mc[4], nombre(m.ownerShare), INK],
        [mc[5], m.paidOut > 0 ? `-${nombre(m.paidOut)}` : '—', MUTED],
        [mc[6], nombre(m.monthRemaining), INK],
        [mc[7], nombre(m.balance), INK],
      ];
      for (const [c, txt, color] of cells) {
        doc.font(FONT_MONO).fontSize(8.5).fillColor(color).text(txt, c.x, y, { width: c.width, align: 'right' });
      }
      y += 16;
    }

    doc.moveTo(50, y).lineTo(545, y).strokeColor(BORDER_STRONG).lineWidth(1).stroke();
    y += 8;
    doc.font(FONT_SANS_BOLD).fontSize(8.5).fillColor(INK).text('Total', 50, y, { width: 62 });
    const totaux = [
      [mc[1], nombre(monthly.totals.collected)],
      [mc[2], monthly.totals.expenses > 0 ? `-${nombre(monthly.totals.expenses)}` : '—'],
      [mc[3], monthly.totals.commission > 0 ? nombre(monthly.totals.commission) : '—'],
      [mc[4], nombre(monthly.totals.ownerShare)],
      [mc[5], monthly.totals.paidOut > 0 ? `-${nombre(monthly.totals.paidOut)}` : '—'],
      [mc[7], nombre(monthly.balance)],
    ];
    for (const [c, txt] of totaux) {
      doc.font(FONT_MONO_BOLD).fontSize(8.5).fillColor(INK).text(txt, c.x, y, { width: c.width, align: 'right' });
    }
    y += 26;
  }

  // --- Tableau : historique des versements ---
  if (y > 680) {
    doc.addPage();
    y = 50;
  }
  doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text('Historique des versements', 50, y);
  y = doc.y + 12;

  if (payouts.length === 0) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Aucun versement enregistré.', 50, y);
    y = doc.y;
  } else {
    const colDate = { x: 50, width: 90 };
    const colPeriod = { x: 145, width: 180 };
    const colMethod = { x: 330, width: 130 };
    const colAmount = { x: 460, width: 85 };

    doc.font(FONT_SANS_BOLD).fontSize(8).fillColor(MUTED);
    doc.text('DATE', colDate.x, y, { width: colDate.width, characterSpacing: 0.3 });
    doc.text('PÉRIODE', colPeriod.x, y, { width: colPeriod.width, characterSpacing: 0.3 });
    doc.text('MODE', colMethod.x, y, { width: colMethod.width, characterSpacing: 0.3 });
    doc.text('MONTANT', colAmount.x, y, { width: colAmount.width, align: 'right', characterSpacing: 0.3 });
    y += 14;
    doc.moveTo(50, y).lineTo(545, y).strokeColor(BORDER_STRONG).lineWidth(1).stroke();
    y += 10;

    for (const p of payouts) {
      if (y > 720) {
        doc.addPage();
        y = 50;
      }
      doc
        .font(FONT_MONO)
        .fontSize(9)
        .fillColor(INK)
        .text(formatDateSlash(isoDateOnly(p.paidAt)), colDate.x, y, { width: colDate.width });
      doc.font(FONT_SANS).fontSize(9).fillColor(INK).text(p.periodLabel, colPeriod.x, y, { width: colPeriod.width });
      doc
        .font(FONT_SANS)
        .fontSize(9)
        .fillColor(MUTED)
        .text(p.paymentMethodLabel, colMethod.x, y, { width: colMethod.width });
      doc
        .font(FONT_MONO_BOLD)
        .fontSize(9)
        .fillColor(INK)
        .text(formatFcfa(p.amount), colAmount.x, y, { width: colAmount.width, align: 'right' });
      y += 18;
    }
  }

  // Cautions remises au propriétaire : historique + ce qu'il détient encore (à restituer aux locataires).
  if (depositTransfers && (depositTransfers.rows.length > 0 || depositTransfers.withOwner > 0)) {
    y = Math.max(y, doc.y) + 24;
    if (y > 640) {
      doc.addPage();
      y = 50;
    }
    doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text('Cautions remises au propriétaire', 50, y);
    y = doc.y + 6;
    doc
      .font(FONT_SANS)
      .fontSize(9)
      .fillColor(MUTED)
      .text(
        'Ces sommes appartiennent aux locataires : elles restent à restituer à la sortie du bail. Elles ne sont pas des loyers et ne figurent pas dans les versements ci-dessus.',
        50, y, { width: 495 },
      );
    y = doc.y + 10;
    for (const t of depositTransfers.rows) {
      if (y > 720) {
        doc.addPage();
        y = 50;
      }
      const sign = t.direction === 'to_owner' ? 'Remis' : 'Rendu';
      doc.font(FONT_MONO).fontSize(9).fillColor(INK).text(formatDateSlash(isoDateOnly(t.paidAt)), 50, y, { width: 80 });
      doc.font(FONT_SANS).fontSize(9).fillColor(INK).text(`${sign} — ${t.typeLabel} · ${t.renterName}`, 135, y, { width: 320 });
      doc.font(FONT_MONO_BOLD).fontSize(9).fillColor(INK).text(formatFcfa(t.amount), 460, y, { width: 85, align: 'right' });
      y = Math.max(doc.y, y + 14) + 4;
    }
    drawPanel(doc, 275, y + 4, 270, 34, { fill: PRIMARY_BG, stroke: PRIMARY_BORDER });
    doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(INK).text('Cautions détenues par le propriétaire', 290, y + 15, { width: 160 });
    doc.font(FONT_MONO_BOLD).fontSize(12).fillColor(PRIMARY).text(formatFcfa(depositTransfers.withOwner), 275, y + 13, { width: 255, align: 'right' });
    y += 50;
    doc.y = y;
  }

  // Charges SONEB/SBEE (étape 31) : le point + ce qu'il reste à reverser au propriétaire.
  if (charges) {
    y = Math.max(y, doc.y) + 24;
    drawChargesStatementSection(doc, charges, y);
  }

  drawFooter(doc, { verificationCode });
  doc.end();
}

function isoDateOnly(d) {
  return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
}

/**
 * Rapport mensuel comptable exportable (étape 18, demande directe de
 * l'utilisateur : « rapport mensuel exportable » pour le comptable) — même
 * calcul que l'écran (`computeAccountingDashboard`), mis en page pour être
 * imprimé ou transmis à la direction générale ou à un comptable externe.
 */
function streamAccountingReportPdf(res, { tenant, dashboard }) {
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  const periodLabel = formatMonthLabel(dashboard.period.from.slice(0, 7));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="rapport-${dashboard.period.from.slice(0, 7)}.pdf"`);
  doc.pipe(res);

  drawHeader(doc, tenant, {
    title: 'RAPPORT MENSUEL',
    subtitle: periodLabel,
    meta: [['Période', periodLabel], ['Généré le', formatDateFr(new Date().toISOString().slice(0, 10))]],
  });

  let y = doc.y;
  if (dashboard.isClosed && dashboard.closedInfo) {
    doc
      .font(FONT_SANS)
      .fontSize(9)
      .fillColor(MUTED)
      .text(
        `Mois clôturé le ${formatDateFr(isoDateOnly(dashboard.closedInfo.closedAt))}` +
          (dashboard.closedInfo.closedBy ? ` par ${dashboard.closedInfo.closedBy.name} (${dashboard.closedInfo.closedBy.roleLabel})` : '') +
          (dashboard.closedInfo.forced ? ' — clôture anticipée' : ''),
        50,
        y,
        { width: 495 },
      );
    y = doc.y + 15;
  } else {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Mois toujours ouvert.', 50, y);
    y = doc.y + 15;
  }

  // Résumé financier : mêmes totaux que la carte du tableau de bord écran.
  const t = dashboard.totals;
  const hasOtherIncomes = Number(t.otherIncomes) > 0;
  const ex = hasOtherIncomes ? 20 : 0;
  const boxHeight = 150 + ex;
  drawPanel(doc, 50, y, 495, boxHeight);
  const boxY = y + 14;
  drawPanelRow(doc, 'Loyers encaissés', `+ ${formatFcfa(t.rentCollected)}`, 65, boxY, {
    labelWidth: 285,
    valueWidth: 180,
    valueColor: SUCCESS_FG,
  });
  drawPanelRow(doc, "Frais d'agence à l'entrée (produit de l'entreprise)", `+ ${formatFcfa(t.entryFeesCollected)}`, 65, boxY + 20, {
    labelWidth: 285,
    valueWidth: 180,
    valueColor: SUCCESS_FG,
  });
  if (hasOtherIncomes) {
    drawPanelRow(doc, 'Autres entrées (honoraires, intérêts, remboursements…)', `+ ${formatFcfa(t.otherIncomes)}`, 65, boxY + 40, {
      labelWidth: 285,
      valueWidth: 180,
      valueColor: SUCCESS_FG,
    });
  }
  drawPanelRow(doc, 'Versements aux propriétaires', `- ${formatFcfa(t.ownerPayouts)}`, 65, boxY + 40 + ex, {
    labelWidth: 285,
    valueWidth: 180,
    valueColor: DANGER_FG,
  });
  drawPanelRow(doc, "Dépenses de l'entreprise", `- ${formatFcfa(t.expenses)}`, 65, boxY + 60 + ex, {
    labelWidth: 285,
    valueWidth: 180,
    valueColor: DANGER_FG,
  });
  doc.moveTo(65, boxY + 82 + ex).lineTo(530, boxY + 82 + ex).strokeColor(BORDER).lineWidth(1).stroke();
  doc.font(FONT_SANS_BOLD).fontSize(11).fillColor(INK).text('Solde net', 65, boxY + 90 + ex);
  doc
    .font(FONT_MONO_BOLD)
    .fontSize(16)
    .fillColor(t.netCashFlow >= 0 ? PRIMARY : DANGER_FG)
    .text(formatFcfa(t.netCashFlow), 300, boxY + 86 + ex, { width: 230, align: 'right' });
  doc
    .font(FONT_SANS)
    .fontSize(8)
    .fillColor(MUTED)
    .text(
      `Impayés locataires (estimation) : ${formatFcfa(t.tenantArrears)} (${t.tenantArrearsCount}) · ` +
        `Charges impayées : ${formatFcfa(t.unpaidCharges)} (${t.unpaidChargesCount}) · ` +
        `Travaux facturés aux Biens (hors solde entreprise) : ${formatFcfa(t.propertyExpenses)}`,
      65,
      boxY + 116 + ex,
      { width: 460 },
    );
  y += boxHeight + 20;

  function sectionTitle(text) {
    if (y > doc.page.height - doc.page.margins.bottom - 60) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    doc.font(FONT_SANS_BOLD).fontSize(11).fillColor(INK).text(text, 50, y);
    y = doc.y + 8;
  }

  function line(label, value) {
    if (y > doc.page.height - doc.page.margins.bottom - 20) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    doc.font(FONT_SANS).fontSize(9.5).fillColor(INK).text(label, 50, y, { width: 350 });
    doc.font(FONT_MONO_BOLD).fontSize(9.5).fillColor(INK).text(value, 400, y, { width: 145, align: 'right' });
    y += 16;
  }

  if (dashboard.expensesByCategory.length > 0) {
    sectionTitle("Dépenses de l'entreprise par catégorie");
    for (const c of dashboard.expensesByCategory) {
      line(EXPENSE_CATEGORY_LABELS[c.category] ?? c.category, formatFcfa(c.total));
    }
    y += 8;
  }

  if (dashboard.unpaidChargesByType.length > 0) {
    sectionTitle('Charges SONEB/SBEE impayées');
    for (const c of dashboard.unpaidChargesByType) {
      line(`${UTILITY_TYPE_LABELS[c.utilityType] ?? c.utilityType} (${c.count})`, formatFcfa(c.total));
    }
    y += 8;
  }

  if (dashboard.tenantArrears.length > 0) {
    sectionTitle(`Locataires en retard (${dashboard.tenantArrears.length})`);
    const shown = dashboard.tenantArrears.slice(0, 20);
    for (const a of shown) {
      line(`${a.renterName} — ${a.daysLate} j de retard (${a.unpaidMonths} mois)`, formatFcfa(a.amountOwed));
    }
    if (dashboard.tenantArrears.length > shown.length) {
      doc.font(FONT_SANS).fontSize(8.5).fillColor(MUTED).text(`… et ${dashboard.tenantArrears.length - shown.length} autre(s).`, 50, y);
      y = doc.y + 8;
    }
  }

  drawFooter(doc);
  doc.end();
}

/**
 * États financiers SYSCOHADA (livrable 8, "au minimum le squelette") — bilan,
 * compte de résultat et tableau des flux de trésorerie d'un même exercice,
 * réunis dans UN seul document plutôt que 3 exports séparés (comme le
 * ferait un cabinet comptable réel remettant "les états financiers" en un
 * bloc). Calculs partagés avec l'écran (`glFinancialStatements.js`) — jamais
 * recalculés ici, seulement mis en page.
 */
function streamFinancialStatementsPdf(res, { tenant, fiscalYear, incomeStatement, balanceSheet, cashFlow }) {
  const doc = new PDFDocument({ size: 'A4', margins: PAGE_MARGINS, bufferPages: true });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="etats-financiers-${fiscalYear.label}.pdf"`);
  doc.pipe(res);

  drawHeader(doc, tenant, {
    title: 'ÉTATS FINANCIERS',
    subtitle: `Exercice ${fiscalYear.label}`,
    meta: [['Exercice', fiscalYear.label], ['Généré le', formatDateFr(new Date().toISOString().slice(0, 10))]],
  });
  doc
    .font(FONT_SANS)
    .fontSize(8)
    .fillColor(MUTED)
    .text(
      'Situation provisoire établie depuis les écritures enregistrées — le résultat net est une ligne calculée, ' +
        "pas une écriture d'affectation formelle. À faire valider par un expert-comptable avant toute utilisation officielle.",
      50,
      doc.y + 4,
      { width: 495 },
    );

  let y = doc.y + 16;

  function sectionTitle(text) {
    if (y > doc.page.height - doc.page.margins.bottom - 60) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    doc.font(FONT_SANS_BOLD).fontSize(12).fillColor(INK).text(text, 50, y);
    y = doc.y + 8;
  }

  function line(label, value, { bold = false, valueColor = INK } = {}) {
    if (y > doc.page.height - doc.page.margins.bottom - 20) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    doc.font(bold ? FONT_SANS_BOLD : FONT_SANS).fontSize(9.5).fillColor(bold ? INK : INK_SOFT).text(label, 50, y, { width: 350 });
    doc.font(bold ? FONT_MONO_BOLD : FONT_MONO).fontSize(9.5).fillColor(valueColor).text(formatFcfa(value), 400, y, { width: 145, align: 'right' });
    y += bold ? 18 : 15;
  }

  // ── Compte de résultat ────────────────────────────────────────────────
  sectionTitle('Compte de résultat');
  if (incomeStatement.produits.length === 0 && incomeStatement.charges.length === 0) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Aucune écriture sur cet exercice.', 50, y);
    y = doc.y + 12;
  } else {
    doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(MUTED).text('PRODUITS', 50, y);
    y = doc.y + 4;
    for (const p of incomeStatement.produits) line(`${p.code} — ${p.label}`, p.amount);
    line('Total produits', incomeStatement.totalProduits, { bold: true });
    y += 6;
    doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(MUTED).text('CHARGES', 50, y);
    y = doc.y + 4;
    for (const c of incomeStatement.charges) line(`${c.code} — ${c.label}`, c.amount);
    line('Total charges', incomeStatement.totalCharges, { bold: true });
    y += 10;
    line('Résultat net', incomeStatement.resultatNet, {
      bold: true,
      valueColor: incomeStatement.resultatNet >= 0 ? SUCCESS_FG : DANGER_FG,
    });
  }
  y += 16;

  // ── Bilan ──────────────────────────────────────────────────────────────
  sectionTitle('Bilan');
  if (balanceSheet.actif.length === 0 && balanceSheet.passif.length === 0) {
    doc.font(FONT_SANS).fontSize(9).fillColor(MUTED).text('Aucune écriture sur cet exercice.', 50, y);
    y = doc.y + 12;
  } else {
    doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(MUTED).text('ACTIF', 50, y);
    y = doc.y + 4;
    for (const a of balanceSheet.actif) line(`${a.code} — ${a.label}`, a.amount);
    line('Total actif', balanceSheet.totalActif, { bold: true });
    y += 6;
    doc.font(FONT_SANS_BOLD).fontSize(9.5).fillColor(MUTED).text('PASSIF', 50, y);
    y = doc.y + 4;
    for (const p of balanceSheet.passif) line(`${p.code} — ${p.label}`, p.amount);
    // Bug corrigé (audit comptabilité avancée du 16/10/2026) : le résultat net (bénéfice OU perte) est
    // une ligne des CAPITAUX PROPRES (passif), jamais de l'actif — une perte le réduit, elle ne
    // s'ajoute pas à l'actif. Cumulé depuis toujours, jamais seulement cet exercice — voir le
    // commentaire détaillé sur `computeBalanceSheet` (pas d'écriture de report à nouveau distincte).
    if (balanceSheet.resultatNet < 0) line('Perte cumulée non affectée', balanceSheet.resultatNet);
    if (balanceSheet.resultatNet > 0) line('Bénéfice cumulé non affecté', balanceSheet.resultatNet);
    line('Total passif', balanceSheet.totalPassif, { bold: true });
  }
  y += 16;

  // ── Tableau des flux de trésorerie ──────────────────────────────────────
  sectionTitle('Tableau des flux de trésorerie');
  line('Trésorerie en début de période', cashFlow.openingBalance);
  line('Encaissements', cashFlow.totalInflows, { valueColor: SUCCESS_FG });
  line('Décaissements', -cashFlow.totalOutflows, { valueColor: DANGER_FG });
  line('Trésorerie en fin de période', cashFlow.closingBalance, { bold: true });

  drawFooter(doc);
  doc.end();
}


module.exports = {
  streamReceiptPdf,
  streamEntryReceiptPdf,
  streamPayslipPdf,
  streamPaymentAdvicePdf,
  streamOperationReceiptPdf,
  streamSubscriptionInvoicePdf,
  buildSubscriptionReceiptBuffer,
  streamChargeReceiptPdf,
  streamChargeInvoicePdf,
  streamCollectionReceiptPdf,
  streamOwnerPayoutReceiptPdf,
  streamLeaseContractPdf,
  streamOwnerStatementPdf,
  streamUtilityCarnetPdf,
  streamMoveOutPdf,
  streamMoveInPdf,
  streamInspectionBlankFormPdf,
  streamFinancialStatementsPdf,
  streamAccountingReportPdf,
  formatFcfa,
  formatMonthLabel,
  formatPeriodLabel,
  formatDateFr,
  rentDueOffsetPhrase,
  openingDebtExtraRows,
};
