/**
 * Keep complete, import-free helper modules only where a Code body refers to them.
 * This is module selection, not function rewriting: helper source stays unchanged.
 * Identifiers in strings/comments deliberately count too, causing harmless extra
 * inclusion rather than risking a missing dependency in template expressions.
 */
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const DECLARATIONS = new Set(['function', 'class', 'const', 'let', 'var']);
const REGEX_PREFIX = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield', 'await', 'in', 'of']);

function identifiers(source) {
  return new Set(source.match(IDENTIFIER) ?? []);
}

/** Small lexical reader for declaration boundaries; unsupported shapes fail closed. */
function topLevelTokens(source) {
  const tokens = [];
  const stack = [];
  let previous = '';
  let i = 0;
  let template = false;
  const token = (value) => {
    if (!stack.length) tokens.push(value);
    previous = value;
  };
  while (i < source.length) {
    const char = source[i];
    if (template) {
      if (char === '\\') { i += 2; continue; }
      if (char === '`') { template = false; previous = 'literal'; i++; continue; }
      if (char === '$' && source[i + 1] === '{') {
        stack.push('${'); template = false; previous = '{'; i += 2; continue;
      }
      i++; continue;
    }
    if (/\s/u.test(char)) { i++; continue; }
    if (char === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i + 2); i = end < 0 ? source.length : end + 1; continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 2; continue;
    }
    if (char === '"' || char === "'") {
      const quote = char; let closed = false; i++;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i++] === quote) { closed = true; break; }
      }
      if (!closed) return null;
      token('literal'); continue;
    }
    if (char === '`') { template = true; i++; continue; }
    if (char === '/' && (!previous || REGEX_PREFIX.has(previous) || /^[({[,:;=!?+*%&|^~<>-]$/.test(previous))) {
      let inClass = false; let closed = false; i++;
      while (i < source.length) {
        const part = source[i++];
        if (part === '\\') { i++; continue; }
        if (part === '[') inClass = true;
        else if (part === ']') inClass = false;
        else if (part === '/' && !inClass) { closed = true; break; }
        else if (part === '\n' || part === '\r') return null;
      }
      if (!closed) return null;
      while (/[A-Za-z]/.test(source[i] ?? '') && i < source.length) i++;
      token('literal'); continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = i++;
      while (i < source.length && /[\w$]/.test(source[i])) i++;
      token(source.slice(start, i)); continue;
    }
    if (/[0-9]/.test(char)) {
      i++;
      while (i < source.length && /[\w.]/.test(source[i])) i++;
      token('literal'); continue;
    }
    if ('([{'.includes(char)) {
      token(char); stack.push(char); i++; continue;
    }
    if (')]}'.includes(char)) {
      const opening = stack.pop();
      if (char === '}' && opening === '${') { template = true; previous = 'literal'; i++; continue; }
      if (opening !== ({ ')': '(', ']': '[', '}': '{' })[char]) return null;
      token(char); i++; continue;
    }
    // Non-ASCII declaration names and unfamiliar punctuation are not guessed.
    if (char.charCodeAt(0) > 127) return null;
    token(char); i++;
  }
  return template || stack.length ? null : tokens;
}

function moduleBindings(source) {
  const tokens = topLevelTokens(source);
  if (!tokens) return null;
  const bindings = new Set();
  let variable = false;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i];
    if (value === 'import') throw new Error('Bundled Code modules must be import-free');
    if (value === ';') variable = false;
    if (value === ',' && variable) return null; // Multiple/destructured bindings: keep the complete bundle.
    if (!DECLARATIONS.has(value)) continue;
    let next = i + 1;
    if (value === 'function' && tokens[next] === '*') next++;
    const name = tokens[next];
    if (!/^[A-Za-z_$][\w$]*$/.test(name ?? '')) return null;
    bindings.add(name);
    variable = ['const', 'let', 'var'].includes(value);
  }
  return bindings.size ? bindings : null;
}

function stripExports(source) {
  // The existing modules use named declarations; unsupported export forms stay
  // visible and will fail at build/test time instead of being silently rewritten.
  return source.replace(/^export\s+(?=(?:async\s+)?function|const|let|var|class)/gm, '')
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');
}

/**
 * @param {string} body Exact n8n Code body, excluding helper modules.
 * @param {Record<string, string>} modules Named source modules in original order.
 * @returns {{names: string[], source: string, fallback: boolean}}
 */
export function selectCodeBundles(body, modules) {
  if (typeof body !== 'string') throw new TypeError('Code body must be a string');
  const entries = Object.entries(modules).filter(([, source]) => source !== '');
  if (entries.some(([, source]) => typeof source !== 'string')) throw new TypeError('Code modules must be strings');
  const metadata = entries.map(([name, source]) => ({ name, source, bindings: moduleBindings(source), references: identifiers(source) }));
  const fallback = metadata.some(module => module.bindings === null);
  const needed = new Set();
  const references = identifiers(body);
  const mentions = (module, refs) => [...module.bindings].some(name => refs.has(name));
  if (fallback) metadata.forEach(module => needed.add(module.name));
  else {
    for (const module of metadata) if (mentions(module, references)) needed.add(module.name);
    // Close over dependencies of entire selected modules, including private helpers.
    let changed;
    do {
      changed = false;
      for (const selected of metadata.filter(module => needed.has(module.name))) {
        for (const dependency of metadata) {
          if (!needed.has(dependency.name) && mentions(dependency, selected.references)) {
            needed.add(dependency.name); changed = true;
          }
        }
      }
    } while (changed);
  }
  const selected = metadata.filter(module => needed.has(module.name));
  return { names: selected.map(module => module.name), source: selected.map(module => stripExports(module.source)).join('\n'), fallback };
}

/** Return executable Code source; no runtime loader or external dependency is added. */
export function bundleCode(body, modules) {
  const bundle = selectCodeBundles(body, modules).source;
  return bundle ? `${bundle}\n${body}` : body;
}
