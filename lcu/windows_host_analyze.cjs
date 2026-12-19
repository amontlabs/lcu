'use strict';
// Structural analysis of the installed app's minified main bundle, run by
// lcu/windows_host.py with the Node that LCU already uses for the Windows host.
// It parses with the vendored acorn parser (lcu/vendor/acorn) and never executes,
// evaluates or rewrites app code: the generated module is a verbatim selection of
// the bundle's own top-level declarations, in their original order.
//
// Request (JSON on stdin):
//   {op: 'host', source}      locate the native-pipe host factory and emit its module
//   {op: 'requires', files}   list the require() specifiers of each {member: source}
//   {op: 'webpack', entry, chunks, roots}
//                             derive the webpack runtime that serves a host found in a webpack module
// Response (JSON on stdout): {ok: true, ...} or {ok: false, error}.

const {isBuiltin} = require('node:module');
const acorn = require('./vendor/acorn/acorn.js');

const FACTORY_OPTIONS = ['nativePipeDirectory', 'windowsHelperPath', 'windowsHelperTransportModulePath'];
const FACTORY_MARKERS = ['closeActiveTurn', 'nativePipeDirectory'];
const WEBPACK_RUNTIME = 'lcu-webpack-runtime.cjs';

class Unsupported extends Error {}

function parse(source) {
  try {
    return acorn.parse(source, {ecmaVersion: 'latest', sourceType: 'script',
      allowHashBang: true, allowReturnOutsideFunction: true});
  } catch (error) {
    throw new Unsupported(`source does not parse (${error.message})`);
  }
}

function memberRoot(node) {
  while (node && node.type === 'MemberExpression') node = node.object;
  return node && node.type === 'Identifier' ? node.name : null;
}

function patternNames(node, out) {
  switch (node.type) {
    case 'Identifier': out.push(node.name); break;
    case 'ObjectPattern':
      for (const property of node.properties) {
        patternNames(property.type === 'RestElement' ? property.argument : property.value, out);
      }
      break;
    case 'ArrayPattern':
      for (const element of node.elements) if (element) patternNames(element, out);
      break;
    case 'RestElement': patternNames(node.argument, out); break;
    case 'AssignmentPattern': patternNames(node.left, out); break;
    default: throw new Unsupported(`unsupported binding pattern ${node.type}`);
  }
  return out;
}

function collectVars(node, out) {
  if (!node) return;
  switch (node.type) {
    case 'VariableDeclaration':
      if (node.kind === 'var') for (const d of node.declarations) patternNames(d.id, out);
      break;
    case 'BlockStatement': for (const s of node.body) collectVars(s, out); break;
    case 'IfStatement': collectVars(node.consequent, out); collectVars(node.alternate, out); break;
    case 'ForStatement': collectVars(node.init, out); collectVars(node.body, out); break;
    case 'ForInStatement': case 'ForOfStatement':
      collectVars(node.left, out); collectVars(node.body, out); break;
    case 'WhileStatement': case 'DoWhileStatement': case 'LabeledStatement':
      collectVars(node.body, out); break;
    case 'TryStatement':
      collectVars(node.block, out);
      if (node.handler) collectVars(node.handler.body, out);
      collectVars(node.finalizer, out);
      break;
    case 'SwitchStatement':
      for (const c of node.cases) for (const s of c.consequent) collectVars(s, out);
      break;
    default: break;
  }
}

function lexicalNames(statements) {
  const out = [];
  for (const s of statements) {
    if (s.type === 'VariableDeclaration' && s.kind !== 'var') {
      for (const d of s.declarations) patternNames(d.id, out);
    } else if ((s.type === 'ClassDeclaration' || s.type === 'FunctionDeclaration') && s.id) {
      out.push(s.id.name);
    }
  }
  return out;
}

function hoistedNames(statements) {
  const out = lexicalNames(statements);
  for (const s of statements) collectVars(s, out);
  return out;
}

function staticString(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

// Scope-aware reference collector. `free` holds every identifier the visited
// code reads or writes without declaring it itself; `written` the written ones.
// The function a call runs right away: `(()=>{...})()` or `(function(){...}).call(this)`. Its
// body runs at the depth of the call, not later.
function invokedFunction(callee) {
  const method = callee.type === 'MemberExpression' && !callee.computed && ['call', 'apply'].includes(callee.property.name);
  const target = method ? callee.object : callee;
  return /^(?:Arrow)?FunctionExpression$/.test(target.type) ? target : null;
}

class Scan {
  constructor() {
    this.scopes = [];
    this.free = new Set();
    this.written = new Set();
    this.requires = new Set();
    this.imports = new Set();
    this.problems = new Set();
    this.memberWritten = new Set();
    this.depth = 0;
    this.immediate = new Set();
    this.parents = [];
    this.freeRefs = new Map();
    this.trackRefs = false;
    // Set for webpack module code: the module's require parameter, and what it reaches. `eager`
    // runs when the module loads; `lazy` only if the function around it is called.
    this.webpackRequire = null;
    this.eager = new Set();
    this.lazy = new Set();
    this.eagerRequires = new Set();
  }

  bound(name) {
    for (let i = this.scopes.length - 1; i >= 0; i--) if (this.scopes[i].has(name)) return true;
    return false;
  }

  ref(name, write, node = null) {
    if (this.bound(name)) return;
    // Dynamic code and an escaping `require` hide dependencies from this static analysis.
    if (name === 'eval') this.problems.add('eval, which makes name resolution dynamic');
    if (name === 'require') this.problems.add('a reference to require other than a require("literal") call');
    this.free.add(name);
    if (write) this.written.add(name);
    if (this.trackRefs && node) {
      const at = this.parents.at(-1) === node ? this.parents.length - 1 : this.parents.length;
      let list = this.freeRefs.get(name);
      if (!list) this.freeRefs.set(name, list = []);
      list.push({node, parent: this.parents[at - 1], grandparent: this.parents[at - 2],
        declaration: this.parents[at - 3], container: this.parents[at - 4]});
    }
  }

  // Code that runs while the module loads (not inside a function) and assigns to a property
  // path rooted at a free name: the carried closure must either contain it or refuse.
  noteMemberWrite(target) {
    if (target.type !== 'MemberExpression' || this.depth > 0) return;
    const root = memberRoot(target);
    if (root !== null && !this.bound(root)) this.memberWritten.add(root);
  }

  scoped(names, body) {
    if (names.includes('require') || names.includes('eval')) {
      this.problems.add('a binding named require or eval, which hides dependencies');
    }
    this.scopes.push(new Set(names));
    try { body(); } finally { this.scopes.pop(); }
  }

  visit(node) {
    if (!node) return;
    if (!this.trackRefs) {
      const handler = this['on' + node.type];
      if (handler) handler.call(this, node); else this.children(node);
      return;
    }
    this.parents.push(node);
    try {
      const handler = this['on' + node.type];
      if (handler) handler.call(this, node); else this.children(node);
    } finally {
      this.parents.pop();
    }
  }

  children(node) {
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item.type === 'string') this.visit(item);
      } else if (value && typeof value.type === 'string') {
        this.visit(value);
      }
    }
  }

  // Binding patterns: names are declared elsewhere; only defaults and computed keys evaluate.
  declPattern(node) {
    switch (node.type) {
      case 'ObjectPattern':
        for (const p of node.properties) {
          if (p.type === 'RestElement') { this.declPattern(p.argument); continue; }
          if (p.computed) this.visit(p.key);
          this.declPattern(p.value);
        }
        break;
      case 'ArrayPattern': for (const e of node.elements) if (e) this.declPattern(e); break;
      case 'RestElement': this.declPattern(node.argument); break;
      case 'AssignmentPattern': this.declPattern(node.left); this.visit(node.right); break;
      default: break;
    }
  }

  // Assignment targets: identifiers are written, member targets are evaluated.
  assignPattern(node) {
    switch (node.type) {
      case 'Identifier': this.ref(node.name, true, node); break;
      case 'ObjectPattern':
        for (const p of node.properties) {
          if (p.type === 'RestElement') { this.assignPattern(p.argument); continue; }
          if (p.computed) this.visit(p.key);
          this.assignPattern(p.value);
        }
        break;
      case 'ArrayPattern': for (const e of node.elements) if (e) this.assignPattern(e); break;
      case 'RestElement': this.assignPattern(node.argument); break;
      case 'AssignmentPattern': this.assignPattern(node.left); this.visit(node.right); break;
      default: this.noteMemberWrite(node); this.visit(node); break;
    }
  }

  onIdentifier(node) { this.ref(node.name, false, node); }
  onMemberExpression(node) { this.visit(node.object); if (node.computed) this.visit(node.property); }
  onProperty(node) { if (node.computed) this.visit(node.key); this.visit(node.value); }
  onMethodDefinition(node) { if (node.computed) this.visit(node.key); this.visit(node.value); }
  onPropertyDefinition(node) {
    if (node.computed) this.visit(node.key);
    if (node.value) this.scoped(['arguments'], () => this.visit(node.value));
  }
  onLabeledStatement(node) { this.visit(node.body); }
  onBreakStatement() {}
  onContinueStatement() {}
  onMetaProperty() {}
  onWithStatement() { throw new Unsupported('a with statement makes name resolution dynamic'); }
  // import() of a computed specifier is a runtime path the caller supplies (the host
  // loads its helper transport this way); a literal specifier is a static dependency.
  onImportExpression(node) {
    const spec = staticString(node.source);
    if (spec !== null) this.imports.add(spec);
    this.children(node);
  }

  onVariableDeclaration(node) {
    for (const d of node.declarations) {
      this.declPattern(d.id);
      this.visit(d.init);
      // A nested `var x = ...` outside any function still writes the top-level x.
      if (node.kind === 'var' && d.init) for (const name of patternNames(d.id, [])) this.ref(name, true);
    }
  }

  onAssignmentExpression(node) {
    if (node.left.type === 'Identifier' || node.operator !== '=') {
      if (node.left.type === 'Identifier') this.ref(node.left.name, true, node.left);
      else { this.noteMemberWrite(node.left); this.visit(node.left); }
    } else {
      this.assignPattern(node.left);
    }
    this.visit(node.right);
  }

  onUpdateExpression(node) {
    if (node.argument.type === 'Identifier') this.ref(node.argument.name, true, node.argument);
    else { this.noteMemberWrite(node.argument); this.visit(node.argument); }
  }

  onUnaryExpression(node) {
    if (node.operator === 'delete') this.noteMemberWrite(node.argument);
    this.visit(node.argument);
  }

  onCallExpression(node) {
    if (node.callee.type === 'Identifier' && node.callee.name === 'require' && !this.bound('require')) {
      this.free.add('require');
      const spec = node.arguments.length === 1 ? staticString(node.arguments[0]) : null;
      if (spec !== null) this.requires.add(spec); else this.problems.add('require() with a non-literal argument');
      if (spec !== null && this.depth === 0) this.eagerRequires.add(spec);
      for (const argument of node.arguments) this.visit(argument);
      return;
    }
    if (this.webpackRequire !== null && !this.bound(this.webpackRequire)) this.noteWebpackCall(node);
    const invoked = invokedFunction(node.callee);
    if (invoked) this.immediate.add(invoked);
    this.children(node);
  }

  noteWebpackCall(node) {
    const {callee, arguments: args} = node;
    const direct = callee.type === 'Identifier' && callee.name === this.webpackRequire;
    const bound = callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'bind' &&
      callee.object.type === 'Identifier' && callee.object.name === this.webpackRequire;
    const id = args[direct ? 0 : 1];
    if ((!direct && !bound) || id?.type !== 'Literal' || typeof id.value !== 'number') return;
    (direct && this.depth === 0 ? this.eager : this.lazy).add(id.value);
  }

  onFunction(node) {
    const arrow = node.type === 'ArrowFunctionExpression';
    const expressionName = node.type === 'FunctionExpression' && node.id ? [node.id.name] : [];
    const names = [];
    for (const p of node.params) patternNames(p, names);
    if (!arrow) names.push('arguments');
    const deferred = !this.immediate.has(node);
    if (deferred) this.depth++;
    try {
      this.scoped(expressionName, () => this.scoped(names, () => {
        for (const p of node.params) this.declPattern(p);
        if (node.body.type !== 'BlockStatement') { this.visit(node.body); return; }
        this.scoped(hoistedNames(node.body.body), () => { for (const s of node.body.body) this.visit(s); });
      }));
    } finally {
      if (deferred) this.depth--;
    }
  }
  onFunctionDeclaration(node) { this.onFunction(node); }
  onFunctionExpression(node) { this.onFunction(node); }
  onArrowFunctionExpression(node) { this.onFunction(node); }

  onClass(node) {
    const name = node.type === 'ClassExpression' && node.id ? [node.id.name] : [];
    this.scoped(name, () => { this.visit(node.superClass); this.visit(node.body); });
  }
  onClassDeclaration(node) { this.onClass(node); }
  onClassExpression(node) { this.onClass(node); }
  onStaticBlock(node) {
    this.scoped(['arguments', ...hoistedNames(node.body)], () => { for (const s of node.body) this.visit(s); });
  }

  onBlockStatement(node) {
    this.scoped(lexicalNames(node.body), () => { for (const s of node.body) this.visit(s); });
  }
  onSwitchStatement(node) {
    this.visit(node.discriminant);
    this.scoped(lexicalNames(node.cases.flatMap(c => c.consequent)), () => {
      for (const c of node.cases) { this.visit(c.test); for (const s of c.consequent) this.visit(s); }
    });
  }
  onForStatement(node) {
    const lexical = node.init && node.init.type === 'VariableDeclaration' ? lexicalNames([node.init]) : [];
    this.scoped(lexical, () => {
      this.visit(node.init); this.visit(node.test); this.visit(node.update); this.visit(node.body);
    });
  }
  onForInStatement(node) {
    const lexical = node.left.type === 'VariableDeclaration' ? lexicalNames([node.left]) : [];
    this.scoped(lexical, () => {
      if (node.left.type === 'VariableDeclaration') {
        this.visit(node.left);
        // `for (var x of ...)` outside any function writes the top-level x.
        if (node.left.kind === 'var') for (const d of node.left.declarations) {
          for (const name of patternNames(d.id, [])) this.ref(name, true, d.id);
        }
      } else {
        this.assignPattern(node.left);
      }
      this.visit(node.right); this.visit(node.body);
    });
  }
  onForOfStatement(node) { this.onForInStatement(node); }
  onCatchClause(node) {
    const names = node.param ? patternNames(node.param, []) : [];
    this.scoped(names, () => { if (node.param) this.declPattern(node.param); this.visit(node.body); });
  }

  // A whole program (a chunk file) as its own function-like scope.
  program(node) {
    this.scoped(hoistedNames(node.body), () => { for (const s of node.body) this.visit(s); });
  }
}

// Scan visits declaration initializers directly and skips the block of a function body.
// Revisit the statements without binding the listener handle, so nested shadows still
// resolve locally but every use of this handle must be a direct close() call.
function onlyClosesListener({grandparent: call, declaration, container}) {
  if (declaration?.type !== 'VariableDeclaration' || !['const', 'let'].includes(declaration.kind)) return false;
  const id = declaration.declarations.find(d => d.init === call)?.id;
  if (id?.type !== 'Identifier') return false;
  const block = container?.type === 'BlockStatement' ? container : container?.body;
  if (block?.type !== 'BlockStatement' || !block.body.includes(declaration)) return false;
  const scan = Object.assign(new Scan(), {trackRefs: true});
  for (const statement of block.body) scan.visit(statement);
  return (scan.freeRefs.get(id.name) || []).every(({node, parent: member, grandparent: use}) =>
    member?.type === 'MemberExpression' && member.object === node && !member.computed &&
    member.property.name === 'close' && use?.type === 'CallExpression' && use.callee === member &&
    use.arguments.length === 0);
}

function classify(spec) {
  return {spec, builtin: isBuiltin(spec)};
}

function problemsOf(scan, where) {
  if (scan.problems.size) {
    throw new Unsupported(`${where} uses unsupported ${[...scan.problems].join(', ')}`);
  }
}

function listRequires(files) {
  const result = {};
  for (const [name, source] of Object.entries(files)) {
    const program = parse(source);
    const scan = new Scan();
    scan.program(program);
    problemsOf(scan, name);
    result[name] = {requires: [...scan.requires].sort().map(classify),
      imports: [...scan.imports].sort().map(classify)};
  }
  return {ok: true, files: result};
}

function hasFactoryOptions(node) {
  if (!Array.isArray(node?.params) || node.params.length === 0) return false;
  const first = node.params[0];
  if (first.type !== 'ObjectPattern') return false;
  const keys = new Set();
  for (const p of first.properties) {
    if (p.type !== 'Property' || p.computed) continue;
    if (p.key.type === 'Identifier') keys.add(p.key.name);
    else if (p.key.type === 'Literal') keys.add(String(p.key.value));
  }
  return (keys.has('codexCliPath') || keys.has('getCodexCliPath')) && FACTORY_OPTIONS.every(name => keys.has(name));
}

function isFactory(node) {
  return node.type === 'FunctionDeclaration' && Boolean(node.id) && hasFactoryOptions(node);
}

function usesArguments(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier') return node.name === 'arguments';
  if (node.type === 'MemberExpression') return usesArguments(node.object) || (node.computed && usesArguments(node.property));
  if (node.type === 'Property') return (node.computed && usesArguments(node.key)) || usesArguments(node.value);
  if (node.type === 'MethodDefinition') return node.computed && usesArguments(node.key);
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' ||
      node.type === 'StaticBlock' || node.type === 'PropertyDefinition') return false;
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) {
      if (value.some(item => item && typeof item.type === 'string' && usesArguments(item))) return true;
    } else if (value && typeof value.type === 'string') {
      if (usesArguments(value)) return true;
    }
  }
  return false;
}

// A top-level statement made only of assignments to (or updates of) bindings or property
// paths rooted at them, such as `v = interop(v);` or `state.value = 1, state.n++;`. Such a
// statement finishes initialising those bindings, so it travels with their declarations.
// The bundler can fold a side-effect import into the same statement (`v = interop(v),
// require("http");`); such a require("literal") call is carried with it as a dependency.
function initializerRoots(statement) {
  if (statement.type !== 'ExpressionStatement') return null;
  const expression = statement.expression;
  const parts = expression.type === 'SequenceExpression' ? expression.expressions : [expression];
  const roots = [];
  for (const part of parts) {
    let target;
    if (part.type === 'AssignmentExpression') target = part.left;
    else if (part.type === 'UpdateExpression') target = part.argument;
    else if (isRequireCall(part)) continue;
    else return null;
    const root = memberRoot(target);
    if (root === null) return null;
    roots.push(root);
  }
  return roots.length ? [...new Set(roots)] : null;
}

function isRequireCall(node) {
  return node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' &&
    node.arguments.length === 1 && staticString(node.arguments[0]) !== null;
}

function entriesOf(program, webpackRequire) {
  const entries = [];
  const newScan = () => Object.assign(new Scan(), {webpackRequire, trackRefs: true});
  const add = (entry, scan) => {
    entry.free = scan.free; entry.written = scan.written;
    entry.requires = scan.requires; entry.imports = scan.imports; entry.problems = scan.problems;
    entry.memberWritten = scan.memberWritten;
    entry.eager = scan.eager; entry.lazy = scan.lazy;
    entry.freeRefs = scan.freeRefs;
    if (entry.names.includes('require') || entry.names.includes('eval')) {
      scan.problems.add('a binding named require or eval, which hides dependencies');
    }
    entry.index = entries.length;
    entries.push(entry);
  };
  for (const statement of program.body) {
    const scan = newScan();
    if (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') {
      scan.visit(statement);
      add({kind: statement.type === 'ClassDeclaration' ? 'class' : 'function', names: [statement.id.name],
        node: statement, text: null}, scan);
    } else if (statement.type === 'VariableDeclaration') {
      for (const d of statement.declarations) {
        const declaratorScan = newScan();
        declaratorScan.declPattern(d.id);
        declaratorScan.visit(d.init);
        add({kind: statement.kind, names: patternNames(d.id, []), node: d, declaration: statement}, declaratorScan);
      }
    } else {
      scan.visit(statement);
      const roots = initializerRoots(statement);
      add({kind: roots ? 'assign' : 'other', names: roots || [], node: statement}, scan);
    }
  }
  return entries;
}

// The webpack module table of a chunk (`exports.ids=[...],exports.modules={...}`) or of the
// entry (a `var` of the runtime's function): an object whose every key is a numeric module id.
function isModuleTable(node) {
  return node?.type === 'ObjectExpression' && node.properties.length > 0 && node.properties.every(property =>
    property.type === 'Property' && property.key.type === 'Literal' && typeof property.key.value === 'number' &&
    /^(?:Arrow)?FunctionExpression$/.test(property.value.type));
}

// A chunk or entry is one statement, after any "use strict" directive.
function soleStatement(program) {
  const statements = program.body.filter(statement => !statement.directive);
  return statements.length === 1 ? statements[0] : null;
}

function chunkExports(program) {
  const statement = soleStatement(program);
  if (statement?.type !== 'ExpressionStatement') return {};
  const {expression} = statement;
  const found = {};
  for (const part of expression.type === 'SequenceExpression' ? expression.expressions : [expression]) {
    if (part.type !== 'AssignmentExpression' || part.left.type !== 'MemberExpression' ||
        part.left.object.name !== 'exports') continue;
    found[part.left.property.name] = part.right;
  }
  return found;
}

// The entry's runtime function: `(()=>{var ...;function r(id){...}...;var o=r(N);module.exports=o})()`.
function entryRuntime(program) {
  const statement = soleStatement(program);
  const call = statement?.type === 'ExpressionStatement' ? statement.expression : null;
  const body = call?.type === 'CallExpression' && call.arguments.length === 0 ? call.callee.body?.body : null;
  if (!Array.isArray(body) || body.length < 3) return null;
  const [start, finish] = body.slice(-2);
  const [startup] = start.type === 'VariableDeclaration' ? start.declarations : [];
  const value = finish.type === 'ExpressionStatement' && finish.expression.type === 'AssignmentExpression' ? finish.expression : null;
  if (startup?.init?.type !== 'CallExpression' || startup.init.callee.type !== 'Identifier' || !value ||
      value.left.type !== 'MemberExpression' || value.left.object.name !== 'module' || value.left.property.name !== 'exports' ||
      value.right.type !== 'Identifier' || value.right.name !== startup.id.name) return null;
  return {body, start, finish, require: startup.init.callee.name};
}

function moduleTables(program) {
  const tables = [chunkExports(program).modules];
  for (const statement of entryRuntime(program)?.body ?? []) {
    if (statement.type === 'VariableDeclaration') tables.push(...statement.declarations.map(item => item.init));
  }
  return tables.filter(isModuleTable);
}

function findInlinedFactories(moduleFn) {
  if (moduleFn.body.type !== 'BlockStatement') return [];
  const found = [];
  const scopes = [];
  const shadowed = () => new Set(scopes.flatMap(scope => [...scope]));
  const scoped = (names, body) => {
    scopes.push(new Set(names));
    try { body(); } finally { scopes.pop(); }
  };
  const visitList = list => { for (const item of list) if (item && typeof item.type === 'string') walk(item); };
  const walkPattern = node => {
    if (!node) return;
    switch (node.type) {
      case 'ObjectPattern':
        for (const p of node.properties) {
          if (p.type === 'RestElement') walkPattern(p.argument);
          else { if (p.computed) walk(p.key); walkPattern(p.value); }
        }
        break;
      case 'ArrayPattern': for (const e of node.elements) if (e) walkPattern(e); break;
      case 'RestElement': walkPattern(node.argument); break;
      case 'AssignmentPattern': walkPattern(node.left); walk(node.right); break;
      default: break;
    }
  };
  const visitFn = (node, includeId) => {
    const names = [];
    if (includeId && node.id) names.push(node.id.name);
    for (const p of node.params) patternNames(p, names);
    if (node.type !== 'ArrowFunctionExpression') names.push('arguments');
    scoped(names, () => {
      for (const p of node.params) walkPattern(p);
      if (node.body.type !== 'BlockStatement') { walk(node.body); return; }
      scoped(hoistedNames(node.body.body), () => visitList(node.body.body));
    });
  };
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression' && /^(?:Arrow)?FunctionExpression$/.test(node.callee.type) &&
        hasFactoryOptions(node.callee)) {
      found.push({moduleFn, factory: node.callee, shadowed: shadowed()});
    }
    switch (node.type) {
      case 'FunctionDeclaration': visitFn(node, false); return;
      case 'FunctionExpression': case 'ArrowFunctionExpression': visitFn(node, true); return;
      case 'ClassDeclaration': walk(node.superClass); walk(node.body); return;
      case 'ClassExpression':
        scoped(node.id ? [node.id.name] : [], () => { walk(node.superClass); walk(node.body); });
        return;
      case 'StaticBlock': scoped(['arguments', ...hoistedNames(node.body)], () => visitList(node.body)); return;
      case 'PropertyDefinition':
        if (node.computed) walk(node.key);
        if (node.value) scoped(['arguments'], () => walk(node.value));
        return;
      case 'BlockStatement': scoped(lexicalNames(node.body), () => visitList(node.body)); return;
      case 'SwitchStatement':
        walk(node.discriminant);
        scoped(lexicalNames(node.cases.flatMap(c => c.consequent)), () => {
          for (const c of node.cases) { walk(c.test); visitList(c.consequent); }
        });
        return;
      case 'ForStatement': {
        const lexical = node.init && node.init.type === 'VariableDeclaration' ? lexicalNames([node.init]) : [];
        scoped(lexical, () => { walk(node.init); walk(node.test); walk(node.update); walk(node.body); });
        return;
      }
      case 'ForInStatement': case 'ForOfStatement': {
        const lexical = node.left.type === 'VariableDeclaration' ? lexicalNames([node.left]) : [];
        scoped(lexical, () => { walk(node.left); walk(node.right); walk(node.body); });
        return;
      }
      case 'CatchClause':
        scoped(node.param ? patternNames(node.param, []) : [], () => {
          if (node.param) walkPattern(node.param);
          walk(node.body);
        });
        return;
      case 'MemberExpression': walk(node.object); if (node.computed) walk(node.property); return;
      case 'Property': if (node.computed) walk(node.key); walk(node.value); return;
      case 'MethodDefinition': if (node.computed) walk(node.key); walk(node.value); return;
      case 'VariableDeclaration':
        for (const d of node.declarations) { walkPattern(d.id); walk(d.init); }
        return;
      default:
        for (const key of Object.keys(node)) {
          if (key === 'type' || key === 'start' || key === 'end') continue;
          const value = node[key];
          if (Array.isArray(value)) visitList(value);
          else if (value && typeof value.type === 'string') walk(value);
        }
    }
  };
  visitList(moduleFn.body.body);
  return found;
}

// A webpack module's body is a program with one extra import, its require parameter: the one
// module holding the factory goes through the same extraction, its require served by the
// runtime the installer derives from the app's entry (`op: 'webpack'`). Its other parameters
// stay undeclared, so needing one is an unresolved identifier and stops the install.
function webpackHost(program, source) {
  const modules = moduleTables(program).flatMap(table => table.properties.map(property => property.value));
  const holders = modules.filter(fn => fn.body.type === 'BlockStatement' && fn.body.body.some(isFactory));
  const factories = holders.flatMap(fn => fn.body.body.filter(isFactory));
  if (factories.length > 1) return {ok: true, matches: factories.length};
  let fn = null, inlined = null;
  if (factories.length === 1) {
    [fn] = holders;
  } else {
    const candidates = modules
      .filter(m => source.slice(m.start, m.end).includes('windowsHelperTransportModulePath'))
      .flatMap(findInlinedFactories);
    if (candidates.length !== 1) return {ok: true, matches: candidates.length};
    inlined = candidates[0];
    fn = inlined.moduleFn;
  }
  const parameter = fn.params[2];
  if (parameter?.type !== 'Identifier') throw new Unsupported('the webpack module of the native-pipe host has no require parameter');
  const strict = [program.body[0], fn.body.body[0]].some(item => item?.directive === 'use strict') ? '"use strict";' : '';
  const prefix = `${strict}const ${parameter.name}=require("./${WEBPACK_RUNTIME}");\n`;
  const body = source.slice(fn.body.start + 1, fn.body.end - 1);
  const offset = prefix.length - (fn.body.start + 1);
  return hostModule(`${prefix}${body}`, parameter.name, inlined ? {
    start: inlined.factory.start + offset,
    end: inlined.factory.end + offset,
    shadowed: inlined.shadowed,
  } : null);
}

function hostModule(source, webpackRequire = null, inlined = null) {
  const program = parse(source);
  let factory, factorySource, factoryScan = null;
  if (inlined) {
    factorySource = source.slice(inlined.start, inlined.end);
  } else {
    const matches = program.body.filter(isFactory);
    if (!matches.length && webpackRequire === null) return webpackHost(program, source);
    if (matches.length !== 1) return {ok: true, matches: matches.length};
    factory = matches[0];
    factorySource = source.slice(factory.start, factory.end);
  }
  for (const marker of FACTORY_MARKERS) {
    if (!factorySource.includes(marker)) {
      return {ok: false, error: `the native-pipe host factory no longer exposes ${marker}`};
    }
  }
  if (inlined) {
    factory = parse(`(${factorySource})`).body[0].expression;
    factoryScan = Object.assign(new Scan(), {webpackRequire, trackRefs: true});
    factoryScan.visit(factory);
    for (const name of factoryScan.free) {
      if (inlined.shadowed.has(name)) {
        throw new Unsupported(`the inlined native-pipe host factory captures enclosing local binding ${name}`);
      }
    }
  }
  const entries = entriesOf(program, webpackRequire);
  const factoryEntry = inlined ? {
    kind: 'inlined-factory', names: [], node: factory, text: factorySource, index: entries.length,
    free: factoryScan.free, written: factoryScan.written, requires: factoryScan.requires,
    imports: factoryScan.imports, problems: factoryScan.problems, memberWritten: factoryScan.memberWritten,
    eager: factoryScan.eager, lazy: factoryScan.lazy, freeRefs: factoryScan.freeRefs,
  } : entries.find(entry => entry.node === factory);
  const providers = new Map();
  for (const entry of entries) {
    if (entry.kind === 'assign' || entry.kind === 'other') continue;
    for (const name of entry.names) {
      if (!providers.has(name)) providers.set(name, []);
      providers.get(name).push(entry);
    }
  }
  const assignments = new Map();
  for (const entry of entries) {
    if (entry.kind !== 'assign') continue;
    for (const name of entry.names) {
      if (!assignments.has(name)) assignments.set(name, []);
      assignments.get(name).push(entry);
    }
  }

  const included = new Set();
  const queue = [factoryEntry];
  included.add(queue[0]);
  const unresolved = new Set();
  const includedNames = new Set();
  const take = entry => {
    if (included.has(entry)) return;
    included.add(entry);
    queue.push(entry);
    for (const name of entry.names) includedNames.add(name);
  };
  for (const name of queue[0].names) includedNames.add(name);
  const others = entries.filter(entry => entry.kind === 'other');
  // A direct webpack module namespace import: `const d = r(40)` (not `r(40).createState()` or destructuring).
  const webpackImport = provider => webpackRequire !== null && provider.node.id?.type === 'Identifier' &&
    provider.node.init?.type === 'CallExpression' &&
    provider.node.init.callee.type === 'Identifier' && provider.node.init.callee.name === webpackRequire &&
    provider.node.init.arguments.length === 1 &&
    provider.node.init.arguments[0].type === 'Literal' && typeof provider.node.init.arguments[0].value === 'number';
  // An imported module namespace: every declaration of the name calls require(), or is a direct webpack import.
  const moduleBinding = name => (providers.get(name) || []).every(
    provider => ['let', 'const', 'var'].includes(provider.kind) &&
      (provider.requires.size > 0 || webpackImport(provider)));
  for (;;) {
    while (queue.length) {
      const entry = queue.pop();
      if (entry.problems.size) {
        throw new Unsupported(`a required declaration uses unsupported ${[...entry.problems].join(', ')}`);
      }
      for (const name of entry.free) {
        if (providers.has(name)) {
          for (const provider of providers.get(name)) take(provider);
          for (const assignment of assignments.get(name) || []) take(assignment);
        } else if (name !== 'require' && !(name in globalThis)) {
          unresolved.add(name);
        }
      }
    }
    // Any other top-level statement (a registering or mutating call, a guarded block) that
    // touches a needed binding declared by the app itself runs at load and can initialise
    // state the host relies on, so it is carried verbatim with its own dependencies, under
    // the same refusals. A statement that touches needed bindings only through imported
    // modules (a call into zod, the logger or a Node built-in whose result is discarded)
    // changes state inside modules this installer copies verbatim; carrying it would drag in
    // whatever else it references (the real bundle's reaches the Electron-bound bootstrap
    // chunk), so it is left out and counted in the generated module's header.
    const before = included.size;
    for (const entry of others) {
      if (included.has(entry)) continue;
      if ([...entry.free].some(name => includedNames.has(name) && !moduleBinding(name))) take(entry);
    }
    if (included.size === before) break;
  }
  const uncarried = others.filter(entry => !included.has(entry) &&
    [...entry.free].some(name => includedNames.has(name))).length;
  if (unresolved.size) {
    return {ok: false, error: `the native-pipe host factory needs unresolved identifiers: ${[...unresolved].sort().slice(0, 8).join(', ')}`};
  }
  for (const entry of entries) {
    if (included.has(entry)) continue;
    for (const name of entry.written) {
      if (includedNames.has(name)) {
        return {ok: false, error: `binding ${name} is reassigned by code outside the native-pipe host's dependencies`};
      }
    }
    for (const name of entry.memberWritten) {
      if (includedNames.has(name)) {
        return {ok: false, error: `a property of ${name} is assigned by top-level code outside the native-pipe host's dependencies`};
      }
    }
  }

  const ordered = [...included].sort((a, b) => a.index - b.index);
  const first = program.body[0];
  const strict = first && first.type === 'ExpressionStatement' && first.directive === 'use strict';
  const pieces = ['// Generated by LCU from the installed app: verbatim top-level declarations the native-pipe',
    '// host factory depends on, in their original order. Not part of the LCU archive or Git.'];
  if (uncarried) {
    pieces.push(`// ${uncarried} top-level statement(s) that only call into imported modules were not carried.`);
  }
  if (strict) pieces.push('"use strict";');
  const specs = new Set();
  const imports = new Set();
  for (const entry of ordered) {
    for (const spec of entry.requires) specs.add(spec);
    for (const spec of entry.imports) imports.add(spec);
    if (entry.kind === 'inlined-factory') continue;
    let text = entry.kind === 'let' || entry.kind === 'const' || entry.kind === 'var'
      ? `${entry.kind} ${source.slice(entry.node.start, entry.node.end)};`
      : source.slice(entry.node.start, entry.node.end);
    if ((entry.kind === 'assign' || entry.kind === 'other') && !/[;}]$/.test(text)) text += ';';
    pieces.push(text);
  }
  pieces.push(inlined ? `module.exports = (${factorySource});` : `module.exports = ${factory.id.name};`, '');
  specs.delete(`./${WEBPACK_RUNTIME}`);
  const writtenInIncluded = name => [...included].some(entry => entry.written.has(name));
  const allFreeRefsOf = name => {
    const refs = [];
    for (const entry of included) for (const item of entry.freeRefs.get(name) || []) refs.push(item);
    return refs;
  };
  // Uses of the webpack require in the extracted code that may load module `id`: everything except
  // a direct numeric call `r(otherId)`, a bound numeric import `r.bind(r|null, otherId)` (including
  // the `r` receiver argument), or a non-loading webpack helper call (`r.n`, `r.d`, `r.r`, `r.o`).
  const isBoundOtherImport = (call, id) => {
    const callee = call?.type === 'CallExpression' && !call.optional ? call.callee : null;
    if (callee?.type !== 'MemberExpression' || callee.computed || callee.optional ||
        callee.object.type !== 'Identifier' || callee.object.name !== webpackRequire ||
        callee.property.type !== 'Identifier' || callee.property.name !== 'bind') return false;
    const arg = call.arguments[1];
    return call.arguments.length === 2 && arg?.type === 'Literal' && typeof arg.value === 'number' && arg.value !== id;
  };
  const importSites = id => allFreeRefsOf(webpackRequire).filter(({node, parent, grandparent}) => {
    if (parent?.type === 'CallExpression' && !parent.optional && parent.callee === node) {
      const arg = parent.arguments[0];
      return !(parent.arguments.length === 1 && arg?.type === 'Literal' && typeof arg.value === 'number' && arg.value !== id);
    }
    if (parent?.type === 'MemberExpression' && !parent.computed && !parent.optional && parent.object === node &&
        parent.property.type === 'Identifier' && grandparent?.type === 'CallExpression' && !grandparent.optional &&
        grandparent.callee === parent) {
      if (['n', 'd', 'r', 'o'].includes(parent.property.name)) return false;
      if (parent.property.name === 'bind') return !isBoundOtherImport(grandparent, id);
    }
    if (parent?.type === 'CallExpression' && parent.arguments[0] === node && isBoundOtherImport(parent, id)) {
      return false;
    }
    return true;
  }).length;
  const singleWebpackImport = name => {
    const list = providers.get(name);
    if (!list || list.length !== 1 || assignments.has(name) || writtenInIncluded(name)) return null;
    const [provider] = list;
    if (!['let', 'const', 'var'].includes(provider.kind) || !webpackImport(provider)) return null;
    const id = provider.node.init.arguments[0].value;
    return importSites(id) === 1 ? {provider, id} : null;
  };
  let defaultPipe = null;
  let defaultPipeBinding = null;
  if (webpackRequire !== null && factory.params[0]?.type === 'ObjectPattern') {
    const prop = factory.params[0].properties.find(p => p.type === 'Property' && !p.computed &&
      (p.key.type === 'Identifier' ? p.key.name : p.key.type === 'Literal' ? String(p.key.value) : null) === 'nativePipeDirectory');
    if (prop?.value.type === 'AssignmentPattern' &&
        prop.value.right.type === 'MemberExpression' && !prop.value.right.computed &&
        prop.value.right.object.type === 'Identifier' && prop.value.right.property.type === 'Identifier') {
      const bindingName = prop.value.right.object.name;
      const imp = singleWebpackImport(bindingName);
      const refs = imp ? allFreeRefsOf(bindingName) : [];
      if (imp && refs.length === 1 && refs[0].node === prop.value.right.object) {
        defaultPipe = {id: imp.id, exportName: prop.value.right.property.name};
        defaultPipeBinding = bindingName;
      }
    }
  }
  const pipeListeners = [];
  if (webpackRequire !== null) {
    for (const name of [...includedNames].sort()) {
      if (name === defaultPipeBinding) continue;
      const imp = singleWebpackImport(name);
      if (!imp) continue;
      const refs = allFreeRefsOf(name);
      if (!refs.length) continue;
      const exports = new Set();
      let ok = true;
      for (const ref of refs) {
        const {node, parent: member, grandparent: call} = ref;
        if (member?.type !== 'MemberExpression' || member.computed || member.optional || member.object !== node ||
            member.property.type !== 'Identifier' ||
            call?.type !== 'CallExpression' || call.optional || call.callee !== member || call.arguments.length !== 2) {
          ok = false;
          break;
        }
        const cb = call.arguments[1];
        if (!cb || !/^(?:Arrow)?FunctionExpression$/.test(cb.type) ||
            cb.params.length > 1 || cb.params.some(param => param.type === 'RestElement') ||
            cb.params.some(usesArguments) || (cb.type === 'FunctionExpression' && usesArguments(cb.body)) ||
            !onlyClosesListener(ref)) {
          ok = false;
          break;
        }
        exports.add(member.property.name);
      }
      if (ok && exports.size === 1) pipeListeners.push({id: imp.id, exportName: [...exports][0]});
    }
  }
  const factoryName = inlined ? (factory.id?.name || '<inlined>') : factory.id.name;
  return {ok: true, matches: 1, factory: factoryName, uncarried, module: pieces.join('\n'),
    requires: [...specs].sort().map(classify), imports: [...imports].sort().map(classify),
    ...(webpackRequire === null ? {} : {webpack: {
      eager: moduleIds(ordered, 'eager'), lazy: moduleIds(ordered, 'lazy'),
      ...(defaultPipe ? {defaultPipe} : {}),
      ...(pipeListeners.length ? {pipeListeners} : {}),
    }})};
}

const moduleIds = (entries, kind) => [...new Set(entries.flatMap(entry => [...entry[kind]]))].sort((a, b) => a - b);

function scanModule(fn) {
  const scan = Object.assign(new Scan(), {webpackRequire: fn.params[2]?.name ?? null});
  scan.scoped(fn.params.slice(0, 2).flatMap(parameter => patternNames(parameter, [])), () => {
    if (fn.body.type === 'BlockStatement') scan.program(fn.body); else scan.visit(fn.body);
  });
  return scan;
}

function webpackModuleExports(fn) {
  const found = new Map();
  if (fn.body.type !== 'BlockStatement') return found;
  const eName = fn.params[0]?.type === 'Identifier' ? fn.params[0].name : null;
  const tName = fn.params[1]?.type === 'Identifier' ? fn.params[1].name : null;
  const rName = fn.params[2]?.type === 'Identifier' ? fn.params[2].name : null;
  const collectObject = obj => {
    if (obj?.type !== 'ObjectExpression') return;
    for (const prop of obj.properties) {
      if (prop.type !== 'Property' || prop.computed) continue;
      const key = prop.key.type === 'Identifier' ? prop.key.name
        : prop.key.type === 'Literal' ? String(prop.key.value) : null;
      if (key !== null) found.set(key, prop.value);
    }
  };
  for (const statement of fn.body.body) {
    if (statement.type !== 'ExpressionStatement') continue;
    const {expression} = statement;
    for (const part of expression.type === 'SequenceExpression' ? expression.expressions : [expression]) {
      if (rName && tName && part.type === 'CallExpression' && part.callee.type === 'MemberExpression' &&
          !part.callee.computed && part.callee.object.type === 'Identifier' && part.callee.object.name === rName &&
          part.callee.property.type === 'Identifier' && part.callee.property.name === 'd' &&
          part.arguments.length >= 2 && part.arguments[0].type === 'Identifier' && part.arguments[0].name === tName) {
        for (const arg of part.arguments.slice(1, 3)) collectObject(arg);
      } else if (eName && part.type === 'AssignmentExpression' && part.operator === '=' &&
          part.left.type === 'MemberExpression' && !part.left.computed &&
          part.left.object.type === 'Identifier' && part.left.object.name === eName &&
          part.left.property.type === 'Identifier' && part.left.property.name === 'exports') {
        collectObject(part.right);
      }
    }
  }
  return found;
}

function resolveExportedFunction(fn, exportValue) {
  let target = exportValue;
  if (exportValue?.type === 'ArrowFunctionExpression' && exportValue.params.length === 0 &&
      exportValue.body.type === 'Identifier') {
    target = exportValue.body;
  } else if (exportValue?.type === 'FunctionExpression' && exportValue.params.length === 0 &&
      exportValue.body.body.length === 1 && exportValue.body.body[0].type === 'ReturnStatement' &&
      exportValue.body.body[0].argument?.type === 'Identifier') {
    target = exportValue.body.body[0].argument;
  }
  if (target?.type === 'Identifier') {
    for (const statement of fn.body.body) {
      if (statement.type === 'FunctionDeclaration' && statement.id?.name === target.name) return statement;
      if (statement.type === 'VariableDeclaration') {
        for (const d of statement.declarations) {
          if (d.id.type === 'Identifier' && d.id.name === target.name &&
              /^(?:Arrow)?FunctionExpression$/.test(d.init?.type)) {
            return d.init;
          }
        }
      }
    }
    return null;
  }
  return /^(?:Arrow)?FunctionExpression$/.test(target?.type) ? target : null;
}

function pipeListenerShim(requireName, id, exportName) {
  return `${requireName}.m[${id}]=(e)=>{const net=require("node:net"),fs=require("node:fs");` +
    `e.exports={${JSON.stringify(exportName)}:(pipePath,onSocket)=>{` +
    `if(process.platform!=="win32")try{fs.unlinkSync(pipePath)}catch{}` +
    `const pending=(globalThis[Symbol.for("lcu.pipeServerReady")]??=[]);` +
    `let settled=false,listenOk=false,resolveReady,rejectReady;` +
    `pending.push(new Promise((res,rej)=>{resolveReady=res;rejectReady=rej}));` +
    `const server=net.createServer((socket)=>onSocket(socket));` +
    `const onReady=()=>{if(settled)return;settled=true;listenOk=true;server.off("error",onStartError);resolveReady()};` +
    `const onStartError=(err)=>{if(settled)return;settled=true;server.off("listening",onReady);rejectReady(err)};` +
    `server.once("listening",onReady);server.once("error",onStartError);` +
    `server.listen(pipePath);` +
    `let closed=false;` +
    `const close=()=>{if(closed)return;closed=true;` +
    `if(!settled){settled=true;server.off("listening",onReady);server.off("error",onStartError);resolveReady()}` +
    `server.on("error",()=>{});` +
    `try{server.close(()=>{if(listenOk&&process.platform!=="win32")try{fs.unlinkSync(pipePath)}catch{}})}catch{}};` +
    `return{close};}};};`;
}

// The app's own entry with its last statements, which start the app, replaced: it registers
// every chunk (their modules only run when required) and exports the webpack require instead.
// The walk from the host's `eager` and `lazy` modules refuses what it could not run on the
// original Node, and returns the packages that loading it requires.
function webpackRuntime({entry, chunks, eager, lazy, defaultPipe, pipeListeners}) {
  const program = parse(entry);
  const runtime = entryRuntime(program);
  if (!runtime) throw new Unsupported('the webpack entry does not have the expected runtime shape');
  const assigned = new Set();
  visitAssignments(runtime.body, runtime.require, name => assigned.add(name));
  if (!assigned.has('e') || !assigned.has('f.require')) throw new Unsupported('the webpack entry has no synchronous chunk loader');
  const modules = new Map();
  const moduleSourceById = new Map();
  const register = (table, src) => {
    for (const {key, value} of table.properties) {
      modules.set(key.value, value);
      moduleSourceById.set(key.value, src);
    }
  };
  moduleTables(program).forEach(table => register(table, entry));
  const ids = [];
  for (const [name, source] of Object.entries(chunks)) {
    const chunk = parse(source);
    const {ids: listed, modules: table} = chunkExports(chunk);
    if (listed?.type !== 'ArrayExpression' || !isModuleTable(table)) throw new Unsupported(`${name} is not a webpack chunk`);
    ids.push(...listed.elements.map(element => element.value));
    register(table, source);
  }
  const scans = new Map();
  const scanOf = id => {
    if (!scans.has(id)) scans.set(id, modules.has(id) ? scanModule(modules.get(id)) : null);
    return scans.get(id);
  };
  const reached = (roots, follow) => {
    const seen = new Set(roots);
    for (const id of seen) for (const next of follow(id)) seen.add(next);
    return seen;
  };
  const reachesElectron = rootId => {
    const seen = new Set([rootId]);
    for (const id of seen) {
      const scan = scanOf(id);
      if (!scan) continue;
      if ([...scan.requires].some(spec => spec === 'electron' || spec.startsWith('electron/'))) return true;
      for (const next of [...scan.eager, ...scan.lazy]) seen.add(next);
    }
    return false;
  };
  const overrides = new Map();
  if (defaultPipe && modules.has(defaultPipe.id) && reachesElectron(defaultPipe.id)) {
    const fn = modules.get(defaultPipe.id);
    const modText = moduleSourceById.get(defaultPipe.id).slice(fn.start, fn.end);
    if (modText.includes('SKY_CUA_NATIVE_PIPE_DIRECTORY') && modText.includes('codex-computer-use-') &&
        webpackModuleExports(fn).has(defaultPipe.exportName)) {
      overrides.set(defaultPipe.id,
        `${runtime.require}.m[${defaultPipe.id}]=(e)=>{e.exports={${JSON.stringify(defaultPipe.exportName)}:` +
        `${JSON.stringify('\\\\.\\pipe\\codex-computer-use-')}+require("node:crypto").randomUUID()}};`);
    }
  }
  for (const {id, exportName} of pipeListeners || []) {
    if (overrides.has(id) || !modules.has(id) || !reachesElectron(id)) continue;
    const fn = modules.get(id);
    const src = moduleSourceById.get(id);
    const modText = src.slice(fn.start, fn.end);
    if (!modText.includes('browser-use-peer-authorization.node')) continue;
    const listenFn = resolveExportedFunction(fn, webpackModuleExports(fn).get(exportName));
    if (!listenFn || listenFn.params.length !== 2) continue;
    const listenText = src.slice(listenFn.start, listenFn.end);
    if (listenText.includes('.listen(') && listenText.includes('.Socket') && listenText.includes('creationTime')) {
      overrides.set(id, pipeListenerShim(runtime.require, id, exportName));
    }
  }
  let loaded, candidates;
  for (;;) {
    loaded = reached(eager, id => {
      if (overrides.has(id)) return [];
      if (!modules.has(id)) throw new Unsupported(`the native-pipe host needs webpack module ${id}, which no chunk provides`);
      return scanOf(id).eager;
    });
    // A lazy call is only a candidate: a call site can be unused, or guard a package the Electron app alone has.
    candidates = reached([...eager, ...lazy], id => {
      if (overrides.has(id)) return [];
      const scan = scanOf(id);
      return scan ? [...scan.eager, ...scan.lazy] : [];
    });
    const shared = [...overrides.keys()].filter(ovId =>
      [...candidates].some(id => !overrides.has(id) && (scanOf(id)?.eager.has(ovId) || scanOf(id)?.lazy.has(ovId))));
    if (!shared.length) break;
    for (const ovId of shared) overrides.delete(ovId);
  }
  for (const id of candidates) {
    if (overrides.has(id)) continue;
    const scan = scanOf(id);
    if (!scan) continue;
    if ([...scan.requires].some(spec => spec === 'electron' || spec.startsWith('electron/'))) {
      throw new Unsupported(`the native-pipe host depends on Electron through webpack module ${id}`);
    }
  }
  const packageNames = (ids, specs) => [...ids].filter(id => !overrides.has(id))
    .flatMap(id => [...(specs(scanOf(id)) ?? [])]).filter(spec => !isBuiltin(spec))
    .map(spec => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/'));
  const registered = ids.sort((a, b) => a - b).map(id => `${runtime.require}.e(${id});`).join('');
  const shims = [...overrides.keys()].sort((a, b) => a - b).map(id => overrides.get(id)).join('');
  return {ok: true, packages: {required: [...new Set(packageNames(loaded, scan => scan.eagerRequires))].sort(),
    optional: [...new Set(packageNames(candidates, scan => scan?.requires))].sort()},
    runtime: `${entry.slice(0, runtime.start.start)}${registered}${shims}module.exports=${runtime.require};${entry.slice(runtime.finish.end)}`};
}

function visitAssignments(statements, name, found) {
  for (const statement of statements) {
    const {expression} = statement;
    for (const part of expression?.type === 'SequenceExpression' ? expression.expressions : [expression]) {
      if (part?.type !== 'AssignmentExpression' || part.left.type !== 'MemberExpression') continue;
      const path = [];
      let target = part.left;
      while (target.type === 'MemberExpression' && !target.computed) { path.unshift(target.property.name); target = target.object; }
      if (target.type === 'Identifier' && target.name === name) found(path.join('.'));
    }
  }
}

function main(request) {
  if (request.op === 'host' && typeof request.source === 'string') return hostModule(request.source);
  if (request.op === 'requires' && request.files && typeof request.files === 'object') {
    return listRequires(request.files);
  }
  if (request.op === 'webpack' && typeof request.entry === 'string') return webpackRuntime(request);
  throw new Unsupported('unknown analyzer request');
}

const chunks = [];
process.stdin.on('data', chunk => chunks.push(chunk));
process.stdin.on('end', () => {
  let response;
  try {
    response = main(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch (error) {
    if (!(error instanceof Unsupported)) throw error;
    response = {ok: false, error: error.message};
  }
  process.stdout.write(JSON.stringify(response));
});
