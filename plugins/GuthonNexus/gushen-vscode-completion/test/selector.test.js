const test = require('node:test');
const assert = require('node:assert/strict');

const { createDocumentSelector, editableSourceSelector } = require('../src/selector');

test('registers completion for saved and untitled documents', () => {
  assert.deepEqual(createDocumentSelector(['java'], ['file', 'untitled']), [
    { language: 'java', scheme: 'file' },
    { language: 'java', scheme: 'untitled' },
  ]);
});

test('registers all supported languages for both schemes', () => {
  const selector = createDocumentSelector(
    ['java', 'javascript', 'sql'],
    ['file', 'untitled']
  );

  assert.equal(selector.length, 6);
  assert(selector.some((item) => item.language === 'java' && item.scheme === 'untitled'));
  assert(selector.some((item) => item.language === 'javascript' && item.scheme === 'untitled'));
  assert(selector.some((item) => item.language === 'sql' && item.scheme === 'untitled'));
});

test('language providers cover each editable source scheme', () => {
    for (const language of ['guthon-gss', 'java', 'javascript', 'sql']) {
        const schemes = editableSourceSelector.filter(item => item.language === language).map(item => item.scheme);
        assert.deepEqual(schemes.sort(), [
            'file', 'guthon-api-edit', 'guthon-database-edit', 'guthon-svn-edit', 'untitled',
        ], language);
    }
});
