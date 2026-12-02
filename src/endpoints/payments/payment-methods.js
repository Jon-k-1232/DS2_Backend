'use strict';
// Single source of truth for the payment methods accepted on new receipts and refunds.
// Stored legacy rows keep their original value; label() falls back to the stored text.
const PAYMENT_METHODS=['check','cash','ach','credit_card','debit_card','other'];
const LABELS={check:'Check',cash:'Cash',ach:'ACH',credit_card:'Credit card',debit_card:'Debit card',other:'Other'};
const PAYMENT_METHOD_MESSAGE='Choose a payment method.';
const isPaymentMethod=value=>typeof value==='string' && PAYMENT_METHODS.includes(value);
const label=value=>Object.prototype.hasOwnProperty.call(LABELS,value)?LABELS[value]:(value==null?'':String(value));
module.exports={PAYMENT_METHODS,PAYMENT_METHOD_MESSAGE,isPaymentMethod,label};
