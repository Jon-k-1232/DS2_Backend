const { PAYMENT_METHODS, PAYMENT_METHOD_MESSAGE, isPaymentMethod, label } = require('../../../src/endpoints/payments/payment-methods');
const receipts = require('../../../src/endpoints/payments/receipts-service');
const corrections = require('../../../src/endpoints/corrections/corrections-service');

describe('payment methods', () => {
   it('accepts exactly check, cash, ach, credit_card, debit_card and other', () => {
      expect(PAYMENT_METHODS).to.deep.equal(['check', 'cash', 'ach', 'credit_card', 'debit_card', 'other']);
      for (const m of PAYMENT_METHODS) expect(isPaymentMethod(m)).to.equal(true);
      for (const m of ['wire', 'Check', '', null, undefined, 5, ['check']]) expect(isPaymentMethod(m)).to.equal(false);
   });

   it('has human labels, and shows legacy or unknown stored values unchanged', () => {
      expect(PAYMENT_METHODS.map(label)).to.deep.equal(['Check', 'Cash', 'ACH', 'Credit card', 'Debit card', 'Other']);
      expect(label('Venmo')).to.equal('Venmo');
      expect(label(null)).to.equal('');
      expect(label('constructor')).to.equal('constructor');
   });

   it('uses the plain message', () => {
      expect(PAYMENT_METHOD_MESSAGE).to.equal('Choose a payment method.');
   });

   it('receipt creation refuses an unknown method with the new message', async () => {
      let caught;
      try { await receipts.create({}, { accountId: 1, actorId: 1, body: { customerId: 1, entityId: 1, amount: '10.00', date: '2026-01-02', method: 'wire' } }); } catch (e) { caught = e; }
      expect(caught && caught.message).to.equal('Choose a payment method.');
      expect(caught.statusCode).to.equal(400);
   });

   it('receipt creation does not refuse the new methods on method grounds', async () => {
      for (const method of ['ach', 'credit_card', 'debit_card']) {
         let caught;
         try { await receipts.create({}, { accountId: 1, actorId: 1, body: { customerId: 1, entityId: 1, amount: '10.00', date: '2026-01-02', method } }); } catch (e) { caught = e; }
         expect(caught && caught.message, method).to.not.equal('Choose a payment method.');
      }
   });

   it('refund creation refuses an unknown method with the new message', async () => {
      let caught;
      try { await corrections.refund({},{ accountId: 1, actorId: 1, body: { amount: '10.00', reason: 'Customer asked for money back', date: '2026-01-02', method: 'wire', reference: 'r1' } }); } catch (e) { caught = e; }
      expect(caught && caught.message).to.equal('Choose a payment method.');
   });
});
