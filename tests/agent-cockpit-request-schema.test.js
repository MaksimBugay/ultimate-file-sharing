const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const AgentMetadata = require('../js/agent-metadata.js');

const source = fs.readFileSync(require.resolve('../js/agent-cockpit.js'), 'utf8');
const start = source.indexOf('    // The items an agent\'s request schema');
const end = source.indexOf('    function createRequestInput(field, part)');
assert.ok(start >= 0 && end > start, 'request schema helpers not found in agent-cockpit.js');
const constants = source.match(/const contextTypes = new Map\(\[[\s\S]*?]\);\n/)[0];

const helpers = (() => {
  const context = vm.createContext({ AgentMetadata, JSON, RegExp, Number, Array, Object, Map, Set });
  vm.runInContext(constants + source.slice(start, end)
    + '\nthis.helpers = {readRequestFields, isLeftOut, requestValueError, requestItems, takeRequestValues};', context);
  return context.helpers;
})();
const plain = value => JSON.parse(JSON.stringify(value));
const encode = schema => Buffer.from(JSON.stringify(schema), 'utf8').toString('base64');
const parts = field => plain(field.parts).map(({ key, label, required, value }) => ({ key, label, required, value }));

function itemSchema(type, name, value, others = {}) {
  const properties = { type: { const: type }, value: { type: 'string', ...value }, ...others };
  if (name) properties.name = { const: name };
  return { type: 'object', required: Object.keys(properties), additionalProperties: false, properties };
}

function requestSchema(minItems, ...prefixItems) {
  return { type: 'object', required: ['items'], properties: { items: { type: 'array', minItems, prefixItems, items: false } } };
}

// as interview_insights' agent.json gives it
const interviewSchema = requestSchema(2,
  itemSchema('STRING', 'company', { minLength: 1, description: 'the company that interviews, e.g. Wise' }),
  itemSchema('STRING', 'position', { minLength: 1, description: 'the position interviewed for, é.g. Senior Java Engineer' }),
  itemSchema('STRING', 'interviewType', { minLength: 1, default: 'system design', description: 'optional: the one stage' }));

// a repository with the branch to push into, as feature_developer's agent.json gives it
const repositorySchema = requestSchema(1, itemSchema('GITHUB_REPOSITORY', null,
  { pattern: '^https://github\\.com/[A-Za-z0-9-]+/[A-Za-z0-9._-]+?(\\.git)?/?$' },
  { ref: { type: 'string', title: 'Branch', pattern: '^[A-Za-z0-9._/-]{1,255}$', description: 'the existing branch' } }));

test('the fields of a request schema keep its order, names, descriptions and defaults', () => {
  const fields = helpers.readRequestFields(encode(interviewSchema));
  assert.deepEqual(plain(fields).map(({ type, name, optional }) => ({ type, name, optional })), [
    { type: 'STRING', name: 'company', optional: false },
    { type: 'STRING', name: 'position', optional: false },
    { type: 'STRING', name: 'interviewType', optional: true }
  ]);
  assert.deepEqual(parts(fields[2]), [{ key: 'value', label: 'interviewType', required: true, value: 'system design' }]);
  assert.equal(fields[1].parts[0].description, 'the position interviewed for, é.g. Senior Java Engineer', 'UTF-8 is decoded');
});

test('a repository with a required branch has a part for each, labelled by type and title', () => {
  const [field] = helpers.readRequestFields(encode(repositorySchema));
  assert.equal(field.name, undefined);
  assert.deepEqual(parts(field), [
    { key: 'value', label: 'Repository URL', required: true, value: '' },
    { key: 'ref', label: 'Branch', required: true, value: '' }
  ]);
  const [url, ref] = field.parts;
  assert.equal(helpers.requestValueError(url, 'https://github.com/acme/shop.git'), '');
  assert.match(helpers.requestValueError(url, 'https://gitlab.com/acme/shop'), /format/);
  assert.match(helpers.requestValueError(ref, ' '), /Enter a value/);
  assert.match(helpers.requestValueError(ref, 'feature discounts'), /format/);
  assert.deepEqual(plain(helpers.requestItems([field], [{ value: 'https://github.com/acme/shop.git', ref: 'feature/x' }])),
    [{ type: 'GITHUB_REPOSITORY', value: 'https://github.com/acme/shop.git', ref: 'feature/x' }]);
});

test('the requested repository is marked primary only when asked to, and read back from raw JSON', () => {
  const fields = helpers.readRequestFields(encode(repositorySchema));
  const values = [{ value: 'https://github.com/acme/shop.git', ref: 'feature/x' }];
  const primary = { type: 'GITHUB_REPOSITORY', value: 'https://github.com/acme/shop.git', ref: 'feature/x', primary: true };
  assert.deepEqual(plain(helpers.requestItems(fields, values, 0)), [primary]);
  const other = { type: 'GITHUB_REPOSITORY', value: 'https://github.com/acme/lib.git' };
  const taken = helpers.takeRequestValues(fields, [primary, other]);
  assert.deepEqual(plain(taken), { values, rest: [other], primary: 0 });
  assert.equal(helpers.takeRequestValues(fields, [{ ...primary, primary: false }]).primary, -1);
});

test('no fields without a schema or for one the builder cannot fill in', () => {
  assert.deepEqual(plain(helpers.readRequestFields(null)), []);
  assert.deepEqual(plain(helpers.readRequestFields('not base64!')), []);
  assert.deepEqual(plain(helpers.readRequestFields(encode({ type: 'object' }))), []);
  const withFlag = itemSchema('GITHUB_REPOSITORY', null, {}, { primary: { type: 'boolean' } });
  assert.deepEqual(plain(helpers.readRequestFields(encode(requestSchema(1, withFlag)))), [], 'a required flag is no text');
  const anyType = itemSchema('STRING', 'x', {});
  delete anyType.properties.type.const;
  assert.deepEqual(plain(helpers.readRequestFields(encode(requestSchema(1, anyType)))), []);
});

test('the request leaves out empty optional items and keeps required ones', () => {
  const fields = helpers.readRequestFields(encode(interviewSchema));
  const values = [{ value: 'Wise' }, { value: '' }, { value: ' ' }];
  assert.equal(helpers.isLeftOut(fields[2], values[2]), true);
  assert.equal(helpers.isLeftOut(fields[1], values[1]), false);
  assert.deepEqual(plain(helpers.requestItems(fields, values)), [
    { type: 'STRING', name: 'company', value: 'Wise' },
    { type: 'STRING', name: 'position', value: '' }
  ]);
});

test('raw JSON items fill the request fields they match and leave the rest as added items', () => {
  const fields = helpers.readRequestFields(encode(interviewSchema));
  const extra = { type: 'STRING', name: 'notes', value: 'remote only' };
  const described = { type: 'STRING', name: 'position', value: 'Lead', description: 'kept as added item' };
  const { values, rest } = helpers.takeRequestValues(fields, [
    extra, described, { type: 'STRING', name: 'company', value: 'Wise' }, { type: 'STRING', name: 'position', value: 'Engineer' }
  ]);
  assert.deepEqual(plain(values), [{ value: 'Wise' }, { value: 'Engineer' }, { value: '' }]);
  assert.deepEqual(plain(rest), [extra, described]);
  const [repository] = helpers.readRequestFields(encode(repositorySchema));
  assert.deepEqual(plain(helpers.takeRequestValues([repository],
    [{ type: 'GITHUB_REPOSITORY', value: 'https://github.com/acme/shop.git', ref: 'feature/x' }]).values),
    [{ value: 'https://github.com/acme/shop.git', ref: 'feature/x' }]);
});
