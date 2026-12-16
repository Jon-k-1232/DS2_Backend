const { mapReadRows } = require('../../../../utils/cooperative');
const { incrementAnInvoiceOrQuote } = require('../../sharedInvoiceFunctions');
const fs = require('fs');
const path = require('path');
const dayjs = require('dayjs');
const { getObject } = require('../../../../utils/s3');
const { resolveOwnLogoPrefixes, isAuthorizedDownloadKey } = require('../../../../utils/downloadAuthorization');

const isSupportedImageBuffer = buffer => {
   if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
   // PNG signature
   if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
   ) {
      return true;
   }
   // JPEG signature
   if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      return true;
   }
   return false;
};

const fetchS3LogoBuffer = async key => {
   if (!key) return null;
   const { body } = await getObject(key);
   return isSupportedImageBuffer(body) ? body : null;
};

const safeFetchS3LogoBuffer = async key => {
   if (!key) return null;
   try {
      return await fetchS3LogoBuffer(key);
   } catch (error) {
      console.warn(`Unable to load logo from S3 key ${key}: ${error.message}`);
      return null;
   }
};

const loadCompanyLogo = async accountBillingInformation => {
   const rawLogoValue = accountBillingInformation?.account_company_logo;
   const noImagePath = path.join(__dirname, '../../../../images/noImage.png');
   // review/full-audit-2026-09 finding 1: this used to re-derive the account's
   // S3 namespace via sanitizeAccountName(accountBillingInformation.account_name)
   // — a MUTABLE field — on every call, both for the fallback key AND the
   // authorization prefix below. accountBillingInformation always comes from
   // accountService.getAccount()'s `SELECT *`, so storage_slug is already on
   // the row; see src/utils/storageSlug.js.
   const storageSlug = accountBillingInformation?.storage_slug || '';
   const fallbackS3Key = storageSlug && (!accountBillingInformation?.entity_letterhead || accountBillingInformation.entity_letterhead.is_default) ? `${storageSlug}/app/assets/logo.png` : null;

   const candidateLogoKey = typeof rawLogoValue === 'string' ? rawLogoValue.trim() : '';

   // review/full-audit-2026-09 finding 2: account_company_logo is a free-text
   // field that used to be fetched here with no check that the key actually
   // belonged to this account — PUT /account/updateAccount now validates new
   // values, but this guards values already on record from before that
   // validation existed. A foreign/malformed key is never fetched: skip
   // straight to this account's own fallback key (and, after that, the
   // generic "no image") — never another account's object, and never a 500.
   const allowedLogoPrefixes = resolveOwnLogoPrefixes({ storageSlug });
   const logoKey = candidateLogoKey && isAuthorizedDownloadKey(candidateLogoKey, allowedLogoPrefixes) ? candidateLogoKey : '';
   if (candidateLogoKey && !logoKey) {
      console.warn(`Ignoring account_company_logo "${candidateLogoKey}" for invoice generation — not under this account's own logo prefix.`);
   }

   // An explicitly uploaded entity logo is frozen evidence. Missing or altered
   // bytes must stop issuance instead of silently printing a different logo.
   const digest=accountBillingInformation?.entity_letterhead?.logo_sha256;
   if (digest) {
      if (!logoKey) throw new Error('The business logo does not belong to this account.');
      const body=await safeFetchS3LogoBuffer(logoKey);
      if (!body || require('crypto').createHash('sha256').update(body).digest('hex')!==digest) throw new Error('The business logo is missing or changed. Upload it again before issuing.');
      return body;
   }
   if (logoKey) {
      try {
         let logoBuffer = await safeFetchS3LogoBuffer(logoKey);

         if (!logoBuffer && fallbackS3Key && fallbackS3Key !== logoKey) {
            logoBuffer = await safeFetchS3LogoBuffer(fallbackS3Key);
         }

         if (logoBuffer) {
            const expected=accountBillingInformation?.entity_letterhead?.logo_sha256;
            if(expected && require('crypto').createHash('sha256').update(logoBuffer).digest('hex')!==expected) throw new Error('The business logo changed. Upload a new logo before issuing.');
            return logoBuffer;
         }
      } catch (error) {
         console.warn(`Unable to load logo using key ${logoKey}: ${error.message}`);
      }
   }

   if (isSupportedImageBuffer(rawLogoValue)) {
      return rawLogoValue;
   }

   if (fallbackS3Key) {
      const fallbackBuffer = await safeFetchS3LogoBuffer(fallbackS3Key);
      if (fallbackBuffer) {
         return fallbackBuffer;
      }
   }

   return fs.readFileSync(noImagePath);
};

const addInvoiceDetails = async (calculatedInvoices, invoiceQueryData, invoicesToCreateMap, accountBillingInformation, globalInvoiceNote, billingDate, options = {}) => {
   const companyLogo = options.companyLogo ?? await loadCompanyLogo(accountBillingInformation);
   // One firm-local billing date for the whole batch (numbering year, invoice
   // date, due date) — never re-read the clock per customer.
   const statementDate = billingDate ? dayjs(billingDate) : dayjs();
   const billingYear = invoiceQueryData.billingYear || statementDate.year();

   return mapReadRows(calculatedInvoices, (invoiceCalculation, i) => {
      const { customer_id, invoiceNote, includeCreditStatement = false, issueReason = 'Finalize selected statement (sent and locked).' } = invoicesToCreateMap[invoiceCalculation.customer_id];
      const { lastInvoiceNumber, customerInformation } = invoiceQueryData;
      // No conforming statement yet for this year → the sequence restarts at 00001.
      const startingInvoiceNumber = lastInvoiceNumber?.invoice_number || `${invoiceQueryData.billingEntity?.invoice_prefix || 'INV'}-${billingYear}-00000`;

      const customerContactInformation = customerInformation[customer_id];
      if (!customerContactInformation) {
         throw new Error(`Client ${customer_id} has no active mailing address on file; add one before invoicing.`);
      }
      const invoiceNumber = incrementAnInvoiceOrQuote(startingInvoiceNumber, i, billingYear);
      const dueDate = statementDate.add(16, 'day').format('MM/DD/YYYY');

      const lastWorkThrough = options.lastWorkThrough?.[customer_id];
      const lateEntries = lastWorkThrough ? invoiceCalculation.transactions.allTransactionRecords
         .filter(t => t.is_transaction_billable && Number.isSafeInteger(Number(t.transaction_id)) && Number(t.transaction_id) > 0 &&
            t.transaction_date && dayjs(t.transaction_date).isValid() && dayjs(t.transaction_date).format('YYYY-MM-DD') <= dayjs(lastWorkThrough).format('YYYY-MM-DD'))
         .map(t => ({ date: dayjs(t.transaction_date).format('YYYY-MM-DD'), description: t.detailed_work_description || t.job_description || '', amount: t.total_transaction })) : [];
      const paymentDisplay = invoiceQueryData.paymentDisplay?.[customer_id];
      const heldOrigins = new Set((invoiceQueryData.customerCreditLots?.[customer_id] || [])
         .filter(lot => lot.kind === 'held_receipt' && !lot.receiptBlocked && lot.availableCents > 0)
         .map(lot => lot.origin_receipt_id));
      // Only identify an aggregate credit row when it belongs to one receipt.
      const heldReceiptId = heldOrigins.size === 1 ? [...heldOrigins][0] : null;
      return {
         ...(paymentDisplay && { paymentDisplay }),
         ...(heldOrigins.size && { heldReceiptId }),
         ...(options.lastWorkThrough && { lastWorkThrough, workThroughDate: invoiceQueryData.workThroughDate, lateEntries }), billing_entity_id:invoiceQueryData.billingEntity?.billing_entity_id, letterhead:invoiceQueryData.billingEntity, logo_sha256:require('crypto').createHash('sha256').update(companyLogo).digest('hex'), includeCreditStatement, issueReason, invoiceNumber, dueDate, billingDate: statementDate.format('YYYY-MM-DD'), globalInvoiceNote, invoiceNote, accountBillingInformation, customerContactInformation, companyLogo, ...invoiceCalculation };
   }, 1);
};

// loadCompanyLogo is exported alongside the main entry point so its
// authorization behaviour (review/full-audit-2026-09 finding 2 — a foreign
// or malformed account_company_logo key must never be fetched, and must
// never surface as a 500) can be unit/integration-tested directly, without
// having to drive an entire invoice finalize just to reach it.
module.exports = { addInvoiceDetails, loadCompanyLogo };
