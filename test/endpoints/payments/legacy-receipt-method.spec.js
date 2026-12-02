const { legacyReceiptMethod } = require('../../../src/endpoints/payments/legacy-obligations');
const { isPaymentMethod } = require('../../../src/endpoints/payments/payment-methods');

describe('legacy payment -> receipt method mapping', () => {
   const cases = {
      Check: 'check',
      'check #1042': 'check',
      Cash: 'cash',
      ACH: 'ach',
      'ach transfer': 'ach',
      'Credit Card': 'credit_card',
      'credit card (Visa)': 'credit_card',
      'Debit Card': 'debit_card',
      Venmo: 'other',
      'Wire Transfer': 'other',
      '': 'other'
   };

   for (const [text, method] of Object.entries(cases)) {
      it(`${JSON.stringify(text)} maps to ${method}`, () => {
         expect(legacyReceiptMethod(text)).to.equal(method);
      });
   }

   it('a missing form of payment maps to other', () => {
      expect(legacyReceiptMethod(null)).to.equal('other');
      expect(legacyReceiptMethod(undefined)).to.equal('other');
   });

   it('only ever yields an accepted payment method code', () => {
      for (const text of [...Object.keys(cases), null, undefined]) expect(isPaymentMethod(legacyReceiptMethod(text))).to.equal(true);
   });
});
