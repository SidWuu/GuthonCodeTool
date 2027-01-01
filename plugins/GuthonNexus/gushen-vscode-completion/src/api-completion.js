const fs = require('node:fs');
const path = require('node:path');

const DIALECT_FILE_CACHE = new Map();
const MAX_DIALECT_CACHE_ENTRIES = 64;
const VERSIONED_BACKEND_API_RE = /^(?:\$vs\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+|SQLTools\.[A-Za-z_]\w*)$/;

function normalizeDialect(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  if (/^v?1\.5(?:\.\d+)*$/i.test(raw)) return '1.5';
  if (/^v?2(?:\.\d+)*$/i.test(raw)) return '2.0';
  if (/^v?3(?:\.\d+)*$/i.test(raw)) return '2.0';
  return null;
}

function readCachedJson(filePath, generation = '') {
  if (!filePath) return { exists: false, valid: false, data: null };
  let stat;
  try {
    stat = fs.statSync(filePath, { bigint: true });
  } catch {
    DIALECT_FILE_CACHE.delete(filePath);
    return { exists: false, valid: false, data: null };
  }
  if (!stat.isFile()) return { exists: false, valid: false, data: null };
  const signature = `${stat.size}:${stat.mtimeNs ?? stat.mtimeMs}:${stat.ino ?? ''}:${generation}`;
  const cached = DIALECT_FILE_CACHE.get(filePath);
  if (cached && cached.signature === signature) return cached.result;
  let result;
  try {
    result = { exists: true, valid: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')), signature };
  } catch {
    result = { exists: true, valid: false, data: null, signature };
  }
  if (DIALECT_FILE_CACHE.size >= MAX_DIALECT_CACHE_ENTRIES) {
    const oldest = DIALECT_FILE_CACHE.keys().next().value;
    if (oldest !== undefined) DIALECT_FILE_CACHE.delete(oldest);
  }
  DIALECT_FILE_CACHE.set(filePath, { signature, result });
  return result;
}

function findGuthonDir(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return null;
  let current = path.resolve(workspaceRoot);
  try {
    if (fs.statSync(current).isFile()) current = path.dirname(current);
  } catch {
    // Non-existent path: still inspect direct .guthon then walk parents.
  }
  for (let depth = 0; depth < 6; depth += 1) {
    const guthonDir = path.join(current, '.guthon');
    const indexPath = path.join(guthonDir, 'api-index.json');
    const versionsPath = path.join(guthonDir, 'api-versions.json');
    if (fs.existsSync(indexPath) || fs.existsSync(versionsPath)) {
      return { root: current, guthonDir, indexPath, versionsPath };
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function inferWorkspaceKeyFromPath(startPath) {
  if (!startPath || typeof startPath !== 'string') return '';
  let current = path.resolve(startPath);
  try {
    if (fs.statSync(current).isFile()) current = path.dirname(current);
  } catch {
    current = path.dirname(current);
  }
  for (let depth = 0; depth < 8; depth += 1) {
    const marker = path.join(current, 'context', 'source-mode.json');
    const loaded = readCachedJson(marker);
    if (loaded.valid && typeof loaded.data?.workspaceKey === 'string' && loaded.data.workspaceKey.trim()) {
      return loaded.data.workspaceKey.trim();
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return '';
}

function itemApiPath(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.apiPath === 'string' && item.apiPath) return item.apiPath.trim();
  if (typeof item.body === 'string') {
    const open = item.body.indexOf('(');
    return (open === -1 ? item.body : item.body.slice(0, open)).trim();
  }
  return '';
}

function resolveDialectFilter(workspaceRoot, workspaceKey = '', explicitDialect = '', options = {}) {
  const generation = options?.generation ?? '';
  const located = findGuthonDir(workspaceRoot);
  const versionsEntry = located ? readCachedJson(located.versionsPath, generation) : { exists: false, valid: false, data: null };
  const indexEntry = located ? readCachedJson(located.indexPath, generation) : { exists: false, valid: false, data: null };

  const effectiveKey = (typeof workspaceKey === 'string' && workspaceKey.trim())
    ? workspaceKey.trim()
    : (options?.documentPath ? inferWorkspaceKeyFromPath(options.documentPath) : '');

  let rawVersion = '';
  let source = 'unspecified';
  if (typeof explicitDialect === 'string' && explicitDialect.trim()) {
    rawVersion = explicitDialect.trim();
    source = 'explicit';
  } else if (versionsEntry.valid && versionsEntry.data && typeof versionsEntry.data === 'object') {
    const map = versionsEntry.data.workspaces;
    if (effectiveKey && map && typeof map === 'object' && typeof map[effectiveKey] === 'string' && map[effectiveKey].trim()) {
      rawVersion = map[effectiveKey].trim();
      source = 'api-versions';
    } else if (!effectiveKey && options?.allowDefault !== false && typeof versionsEntry.data.default === 'string' && versionsEntry.data.default.trim()) {
      rawVersion = versionsEntry.data.default.trim();
      source = 'api-versions';
    }
  }

  if (!rawVersion && effectiveKey && normalizeDialect(options?.configuredVersion)) {
    rawVersion = options.configuredVersion.trim();
    source = 'workspace-config';
  }
  const dialect = normalizeDialect(rawVersion);
  const platformVersion = rawVersion || null;
  const confirmed = Boolean(dialect);
  const fallbackMode = confirmed ? null : 'common';
  const label = dialect === '1.5'
    ? '1.5'
    : dialect === '2.0'
      ? (platformVersion && platformVersion !== '2.0' ? `2.0 (${platformVersion})` : '2.0')
      : '公共集合（未确认方言）';

  if (!indexEntry.valid || !indexEntry.data || typeof indexEntry.data !== 'object') {
    return {
      active: false,
      hasApiIndex: false,
      workspaceRoot: located?.root || workspaceRoot || '',
      workspaceKey: effectiveKey,
      platformVersion,
      dialect,
      confirmed,
      source,
      fallbackMode,
      label,
      allowedApis: null,
      commonApis: null,
      knownApis: null,
      allows: () => true,
      allowsItem: () => true,
      apiVersionsFor: () => [],
    };
  }

  const payload = indexEntry.data;
  let allowedApis;
  let commonApis;
  let knownApis;
  let v15 = null;
  let v20 = null;

  if (payload.versions && typeof payload.versions === 'object') {
    v15 = new Set(Array.isArray(payload.versions['1.5']?.apis) ? payload.versions['1.5'].apis : []);
    v20 = new Set(Array.isArray(payload.versions['2.0']?.apis) ? payload.versions['2.0'].apis : []);
    knownApis = new Set([...v15, ...v20]);
    commonApis = new Set([...v15].filter((api) => v20.has(api)));
    allowedApis = dialect === '1.5' ? v15 : dialect === '2.0' ? v20 : commonApis;
  } else if (Array.isArray(payload.apis)) {
    const legacy = new Set(payload.apis);
    knownApis = legacy;
    commonApis = legacy;
    allowedApis = legacy;
  } else {
    return {
      active: false,
      hasApiIndex: false,
      workspaceRoot: located?.root || workspaceRoot || '',
      workspaceKey: effectiveKey,
      platformVersion,
      dialect,
      confirmed,
      source,
      fallbackMode,
      label,
      allowedApis: null,
      commonApis: null,
      knownApis: null,
      allows: () => true,
      allowsItem: () => true,
      apiVersionsFor: () => [],
    };
  }

  const allows = (apiPath) => {
    const normalized = typeof apiPath === 'string' ? apiPath.trim() : '';
    if (!normalized || !VERSIONED_BACKEND_API_RE.test(normalized)) return true;
    return allowedApis.has(normalized);
  };
  const allowsItem = (item) => {
    if (!item || typeof item !== 'object') return false;
    if (Array.isArray(item.body) || item.group === 'syntax' || item.completionKind === 'module') return true;
    return allows(itemApiPath(item));
  };
  const apiVersionsFor = (apiPath) => {
    const normalized = typeof apiPath === 'string' ? apiPath.trim() : '';
    if (!normalized) return [];
    if (v15 && v20) {
      const result = [];
      if (v15.has(normalized)) result.push('1.5');
      if (v20.has(normalized)) result.push('2.0');
      return result;
    }
    return allowedApis.has(normalized) ? [dialect || '1.5/2.0'] : [];
  };

  return {
    active: true,
    hasApiIndex: true,
    workspaceRoot: located?.root || workspaceRoot || '',
    workspaceKey: effectiveKey,
    platformVersion,
    dialect,
    confirmed,
    source,
    fallbackMode,
    label,
    allowedApis,
    commonApis,
    knownApis,
    allows,
    allowsItem,
    apiVersionsFor,
  };
}

function filterItemsByDialect(items, dialectFilter) {
  if (!Array.isArray(items) || !dialectFilter || !dialectFilter.active) return items;
  return items.filter((item) => dialectFilter.allowsItem(item));
}

function formatDialectProvenance(dialectFilter) {
  if (!dialectFilter || !dialectFilter.active) return '';
  return `方言 ${dialectFilter.label}`;
}

function dialectDocumentationSuffix(dialectFilter) {
  if (!dialectFilter || !dialectFilter.active) return '';
  return `\n\n> 谷神方言：${dialectFilter.label}`;
}

function clearDialectFilterCache() {
  DIALECT_FILE_CACHE.clear();
}

// Official presentation/data with Nexus aliases and all non-GSS completion data retained.
function enrichCompletionData(data, catalog) {
  const old = data.java || [];
  const pathOf = item => typeof item.body === 'string' ? item.body.split('(')[0] : '';
  const paths = new Set();
  const official = [{prefix:'vs', aliases:['$vs'], body:'$vs', language:'java', group:'official-module',completionKind:'module',apiPath:'$vs',description:'谷神公共对象'}];
  for (const [moduleName, module] of Object.entries(catalog.modules)) {
    official.push({prefix: moduleName, aliases:[module.fullName], body:module.fullName,
      language:'java', group:'official-module', completionKind:'module', apiPath:module.fullName,
      description:module.description});
    for (const method of module.functions) {
      const apiPath = `${module.fullName}.${method.name}`;
      const legacy = old.filter(item => pathOf(item) === apiPath);
      paths.add(apiPath);
      const args = method.params.map(p => p.varName || 'param');
      const descriptions = [...new Set(legacy.map(item=>item.description).filter(Boolean))];
      official.push({prefix:legacy[0]?.prefix || `${moduleName}.${method.name}`,
        aliases:[apiPath,...legacy.map(item=>item.prefix)], language:'java', group:legacy[0]?.group || moduleName,
        apiPath, signature:method.label, completionKind:'function', body:`${apiPath}(${args.join(',')})`,
        description:legacy[0]?.description || module.description,
        officialDocumentation:method.doc + (descriptions.length ? '\n\n' + descriptions.join('\n\n') : '')});
    }
  }
  const retained = old.filter(item=>!paths.has(pathOf(item))).map(item=>{
    const apiPath = pathOf(item);
    if (!/^[A-Za-z_$][\w$.]*$/.test(apiPath) || !String(item.body).includes('(')) return item;
    return {...item,apiPath,completionKind:'function',signature:apiPath.split('.').at(-1)+item.body.slice(item.body.indexOf('(')),officialDocumentation:item.description || ''};
  });
  return {...data, java:[...retained,...official]};
}

// Keep syntax snippets intact. API identity includes the full owner and overload,
// independently of whether a catalog displays a short or qualified method name.
function mergeApiCompletionItems(...sources) {
  const normalize = value => value.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\s+/g,
    token => /^\s/.test(token) ? '' : token);
  const entries = sources.flat().map(item => {
    if (Array.isArray(item.body) || item.group === 'syntax') return {item};
    const call = /^([\w$.]+)(\([\s\S]*\))$/.exec(String(item.body || ''));
    if (!call) return {item};
    const apiPath = item.apiPath || call[1];
    const bodyKey = apiPath + normalize(call[2]);
    const signature = item.signature?.match(/^[\w$.]+(\([\s\S]*)$/)?.[1];
    return {item, bodyKey, signatureKey: signature ? apiPath + normalize(signature) : undefined};
  });
  const signatures = new Map();
  for (const {bodyKey, signatureKey} of entries) {
    if (!signatureKey) continue;
    if (!signatures.has(bodyKey)) signatures.set(bodyKey, new Set());
    signatures.get(bodyKey).add(signatureKey);
  }
  const merged = [], positions = new Map();
  for (const {item, bodyKey, signatureKey} of entries) {
    const known = signatures.get(bodyKey);
    // An untyped legacy template can match a single known overload. If several
    // typed overloads share its template, keep it rather than guessing a type.
    const key = signatureKey || (known?.size === 1 ? [...known][0] : bodyKey);
    if (!key || !positions.has(key)) {
      if (key) positions.set(key, merged.length);
      merged.push(item);
      continue;
    }
    const index = positions.get(key), first = merged[index];
    merged[index] = {...first, aliases: [...new Set([
      first.prefix, ...(first.aliases || []), item.prefix, ...(item.aliases || []),
    ].filter(Boolean))]};
  }
  return merged;
}

module.exports = {
  clearDialectFilterCache,
  dialectDocumentationSuffix,
  enrichCompletionData,
  filterItemsByDialect,
  formatDialectProvenance,
  inferWorkspaceKeyFromPath,
  mergeApiCompletionItems,
  normalizeDialect,
  resolveDialectFilter,
};
