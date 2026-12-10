const { SCHEME: API_EDITOR_SCHEME } = require('./source/virtual-fs');
const { SCHEME: DATABASE_EDITOR_SCHEME } = require('./database-source-editor');
const { SCHEME: SVN_EDITOR_SCHEME } = require('./svn/virtual-fs');

function createDocumentSelector(languages, schemes) {
  return languages.flatMap((language) =>
    schemes.map((scheme) => ({ language, scheme }))
  );
}

const editableSourceSelector = createDocumentSelector(
    ['java', 'guthon-gss', 'javascript', 'sql'],
    ['file', 'untitled', API_EDITOR_SCHEME, DATABASE_EDITOR_SCHEME, SVN_EDITOR_SCHEME]
);

module.exports = {
  createDocumentSelector,
  editableSourceSelector,
};
