'use strict';
const dayjs = require('dayjs');
const { positiveInteger } = require('./requestValidation');
const { ruleError } = require('../endpoints/payments/ledger-helpers');
const { billingDateToday } = require('../endpoints/invoice/billingDate');

// Validate the submitted values before the legacy mappers coerce them. In
// particular Number(true), Number([10]) and invalid optional IDs must not turn
// a malformed request into a different, valid financial event.
const invalid = message => {
   const error = ruleError(message, 400);
   error.inputValidation = true;
   throw error;
};
const emptySelection = value => value == null || value === '';
const scalarNumber = value => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));

function validLedgerDate(value) {
   if (typeof value !== 'string') return false;
   const match = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
   if (!match) return false;
   const [, yearText, monthText, dayText] = match;
   const year = Number(yearText), month = Number(monthText), day = Number(dayText);
   const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
   const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
   return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] && Number.isFinite(Date.parse(value));
}

function validateWriteOffDate(value) {
   // pg can return a stored SQL DATE as a Date at local midnight.
   if (value instanceof Date) value = dayjs(value).format('YYYY-MM-DD');
   if (!validLedgerDate(value)) invalid('A valid write-off date is required.');
   // writeoff_date is a SQL DATE, so an ISO input keeps its written calendar day.
   if (value.slice(0, 10) > billingDateToday()) invalid("A write-off can't be dated after today.");
}

// customer_payments.payment_reference_number (and the retainer column that receives the same reference) is
// varchar(50): migrations/tables.sql, CREATE TABLE customer_payments / customer_retainers_and_prepayments.
const PAYMENT_REFERENCE_MAX = 50;

// Every writer that stores a payment or receipt reference in those columns calls this first, so an
// over-long value is a 400 with the limit named and never a Postgres 22001 (HTTP 500).
function assertPaymentReference(value, label = 'Payment reference') {
   if (value == null) return;
   if ([...String(value)].length > PAYMENT_REFERENCE_MAX) invalid(`${label} supports at most ${PAYMENT_REFERENCE_MAX} characters.`);
}

// A payment records money that has already arrived: its date is a SQL DATE and may not be after today on the
// firm's billing calendar (America/Phoenix; the same "today" the receipt cutoffs use). The submitted calendar
// day counts, including for an ISO timestamp with an offset.
function assertPaymentDateNotFuture(value) {
   // A number would be read as milliseconds since 1970 here but handed to the DATE column as written, so only a
   // written calendar day (string) or a Date is a payment date.
   if (!(typeof value === 'string' && validLedgerDate(value)) && !(value instanceof Date && !Number.isNaN(value.getTime()))) invalid('A valid payment date is required.');
   const day = typeof value === 'string' ? value.slice(0, 10) : dayjs(value).format('YYYY-MM-DD');
   if (day > billingDateToday()) invalid("A payment can't be dated in the future. Enter the day the money was received.");
}

// A retainer refund/adjustment records something that already happened, so its
// event_date follows the write-off rule: a real calendar day, never after today.
function validateRetainerEventDate(value) {
   if (!validLedgerDate(value)) invalid('A valid calendar date (YYYY-MM-DD) is required.');
   if (value.slice(0, 10) > billingDateToday()) invalid("A retainer refund or adjustment can't be dated after today.");
}

function validatePositiveMoney(value, label) {
   if (!scalarNumber(value)) invalid(`${label} amount must be a finite number.`);
   const amount = Number(value);
   if (amount <= 0) invalid(`${label} amount must be greater than $0.00.`);
   if (amount > 99999999.99) invalid(`${label} amount exceeds the supported maximum of $99999999.99.`);
   if (!/^\d+(?:\.\d{1,2})?$/.test(String(value).trim())) invalid(`${label} amount must be entered with at most two decimal places.`);
}

// Owner decision: a negative entry in a new payment, write-off or retainer is
// the same single credit as its positive amount (the mappers store -|amount|),
// never a reversal. Zero, nonfinite and sub-cent entries are still refused.
function validateCreditMoney(value, label) {
   if (!scalarNumber(value)) invalid(`${label} amount must be a finite number.`);
   const amount = Math.abs(Number(value));
   if (amount === 0) invalid(`${label} amount must be greater than $0.00.`);
   if (amount > 99999999.99) invalid(`${label} amount exceeds the supported maximum of $99999999.99.`);
   if (!/^-?\d+(?:\.\d{1,2})?$/.test(String(value).trim())) invalid(`${label} amount must be entered with at most two decimal places.`);
}

// signedAmount is for the create routes only. Edits, pending approval, quotes
// and receipts keep the positive-amount rule.
function validateLedgerInput(data, kind, { update = false, signedAmount = false } = {}) {
   if (!data || typeof data !== 'object' || Array.isArray(data)) invalid(`${kind} must be an object.`);
   const label = { payment: 'Payment', writeoff: 'Write-off', retainer: 'Retainer' }[kind];
   if (!(kind === 'retainer' && update && data.unitCost === undefined)) {
      (signedAmount && !update ? validateCreditMoney : validatePositiveMoney)(data.unitCost, label);
   }

   if (update) {
      const recordId = kind === 'writeoff' ? data.writeoffID ?? data.writeOffID : data[kind + 'ID'];
      if (!positiveInteger(recordId)) invalid(`${label} ID must be a positive integer.`);
   }

   if (!update || data.customerID !== undefined) {
      const id = data.customerID;
      if (!scalarNumber(id) || !Number.isSafeInteger(Number(id)) || Number(id) < 1 || Number(id) > 2147483647) invalid('Client ID must be a positive integer.');
   }

   const optionalIDs = kind === 'payment' ? ['selectedJobID', 'selectedInvoiceID', 'selectedRetainerID'] : kind === 'writeoff' ? ['selectedJobID', 'customerInvoiceID'] : [];
   for (const field of optionalIDs) {
      const value = data[field];
      if (emptySelection(value)) continue;
      if (!scalarNumber(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 2147483647) invalid(field === 'customerInvoiceID' ? 'Client invoice ID must be a positive integer or an empty selection.' : `${field} must be a positive integer ID or an empty selection.`);
   }

   if (kind === 'writeoff' && (!update || data.selectedDate !== undefined)) validateWriteOffDate(data.selectedDate);
   if (kind === 'payment' && (!update || data.transactionDate !== undefined) && !validLedgerDate(data.transactionDate)) invalid('A valid payment date is required.');
   // On update the stored date may legitimately already be later than today; updatePaymentCore refuses only a changed date.
   if (kind === 'payment' && !update) assertPaymentDateNotFuture(data.transactionDate);

   const reasonKey = data.writeoffReason == null && data.writeOffReason !== undefined ? 'writeOffReason' : 'writeoffReason';
   const required = kind === 'writeoff' ? reasonKey : kind === 'retainer' ? 'typeOfHold' : null;
   if (required && (!update || data[required] !== undefined)) {
      const value = data[required];
      if (typeof value !== 'string' || !value.trim() || ['null', 'undefined'].includes(value)) invalid(kind === 'writeoff' ? 'A write-off reason is required.' : 'Select a type of hold (Retainer or Prepayment).');
   }
   const textFields = kind === 'writeoff' ? [[reasonKey, 50]] : [['formOfPayment', 50], ['paymentReferenceNumber', PAYMENT_REFERENCE_MAX], ...(kind === 'retainer' ? [['displayName', 100], ['typeOfHold', 50]] : [])];
   for (const [field, max] of [...textFields, ['note', null]]) {
      const value = data[field];
      if (value == null) continue;
      if (typeof value !== 'string' || value.includes('\0')) invalid(`${field} must be text without null characters.`);
      if (max && [...value].length > max) invalid(`${field} supports at most ${max} characters.`);
   }
   return data;
}

module.exports = { validateLedgerInput, validatePositiveMoney, validateCreditMoney, validLedgerDate, validateWriteOffDate, validateRetainerEventDate, assertPaymentDateNotFuture, assertPaymentReference, PAYMENT_REFERENCE_MAX };
