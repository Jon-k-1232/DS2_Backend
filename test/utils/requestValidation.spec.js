const { requireObjectBody } = require('../../src/utils/requestValidation');

describe('requireObjectBody', () => {
    it('should return 400 with default message when key provided and body is empty', () => {
        const req = { body: {} };
        const res = {
            status: function(code) {
                this.code = code;
                return this;
            },
            json: function(obj) {
                this.body = obj;
                return this;
            }
        };
        const next = () => { throw new Error('next should not be called'); };

        const middleware = requireObjectBody('thing');
        middleware(req, res, next);

        expect(res.code).to.equal(400);
        expect(res.body).to.deep.equal({ status: 400, message: 'thing must be a non-empty object.' });
    });
});