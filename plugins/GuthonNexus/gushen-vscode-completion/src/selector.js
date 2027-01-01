const path = require('node:path');
const { SCHEME: API_EDITOR_SCHEME, decodeIdentity } = require('./source/virtual-fs');
const { SCHEME: DATABASE_EDITOR_SCHEME } = require('./database-source-editor');
const { SCHEME: SVN_EDITOR_SCHEME } = require('./svn/virtual-fs');
const { isWorkspaceKey } = require('./workspace-identity');

function sourceFileWorkspace(workspaces, file) {
  if (!file || !path.isAbsolute(file)) return;
  const matches = workspaces.filter(workspace => workspace.sourceRoots?.some(root => {
    if (!root.path || !path.isAbsolute(root.path)) return false;
    const relative = path.relative(root.path, file);
    return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }));
  if (matches.length === 1) return matches[0];
}

function virtualSourceIdentity(uri, home) {
  const { scheme, authority } = uri;
  const sourceMode = scheme === API_EDITOR_SCHEME ? 'api'
    : scheme === DATABASE_EDITOR_SCHEME ? 'database' : scheme === SVN_EDITOR_SCHEME ? 'svn' : '';
  if (!sourceMode) return;
  if (sourceMode === 'database' && (!home || new URLSearchParams(uri.query).get('home') !== home)) return;
  const workspaceKey = sourceMode === 'api' ? decodeIdentity(uri).workspaceKey : authority;
  if (isWorkspaceKey(workspaceKey)) return { workspaceKey, sourceMode };
}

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
  sourceFileWorkspace,
  virtualSourceIdentity,
};
