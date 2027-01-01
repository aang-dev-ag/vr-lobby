/**
 * Project-specific Oxlint rules for web/src with self-contained 1-line fix hints.
 */
const TOOLS_IMPORT_RE = /(?:^|\/)tools\//;
const CRATES_IMPORT_RE = /(?:^|\/)(?:crates|sidecars)\//;
const THREE_EXAMPLES_RE = /^three\/examples\//;
const TEST_FILE_RE = /\.test\.ts$/;
const COMMENT_RE = /\/\/|\/\*/;

function sourceValue(node) {
  return node.source && node.source.type === 'Literal' && typeof node.source.value === 'string'
    ? node.source.value
    : null;
}

function importChecks(context, check) {
  return {
    ImportDeclaration(node) {
      const value = sourceValue(node);
      if (value !== null) check(node.source, value);
    },
    ImportExpression(node) {
      const value = sourceValue(node);
      if (value !== null) check(node.source, value);
    },
  };
}

export default {
  meta: { name: 'vr-lobby' },
  rules: {
    'no-tools-import': {
      create(context) {
        if (TEST_FILE_RE.test(context.filename)) return {};
        return importChecks(context, (node, value) => {
          if (TOOLS_IMPORT_RE.test(value)) {
            context.report({
              node,
              message:
                'web/src production code must not import from tools/. Share contracts via the schemas in protocol/ and a Vitest parity test (see agents/memory/agent-world.md).',
            });
          }
        });
      },
    },
    'no-crates-import': {
      create(context) {
        return importChecks(context, (node, value) => {
          if (CRATES_IMPORT_RE.test(value)) {
            context.report({
              node,
              message:
                'web/src must stay decoupled from crates/ and sidecars/. Share wire formats via the schemas in protocol/ and protocol/test-vectors.json.',
            });
          }
        });
      },
    },
    'no-static-three-examples': {
      create(context) {
        if (/(?:\.test\.ts$|[\\/]modelLoader\.ts$)/.test(context.filename)) return {};
        return {
          ImportDeclaration(node) {
            const value = sourceValue(node);
            if (value !== null && THREE_EXAMPLES_RE.test(value)) {
              context.report({
                node: node.source,
                message:
                  'Do not statically import three/examples/* (pulls GLTFLoader into the main chunk). Use dynamic import() inside web/src/world/assets/modelLoader.ts.',
              });
            }
          },
        };
      },
    },
    'no-uncommented-empty-catch': {
      create(context) {
        return {
          CatchClause(node) {
            if (node.body.body.length !== 0) return;
            const text = context.sourceCode.getText(node.body);
            if (!COMMENT_RE.test(text)) {
              context.report({
                node,
                message:
                  'Empty catch blocks hide failures. Handle/log the error, or add a brief inline comment explaining why ignoring it is intentional.',
              });
            }
          },
        };
      },
    },
    'no-focused-or-skipped-test': {
      create(context) {
        return {
          CallExpression(node) {
            const { callee } = node;
            if (
              callee.type === 'MemberExpression' &&
              !callee.computed &&
              callee.object.type === 'Identifier' &&
              /^(?:describe|it|test)$/.test(callee.object.name) &&
              callee.property.type === 'Identifier' &&
              /^(?:only|skip)$/.test(callee.property.name)
            ) {
              context.report({
                node: callee,
                message: 'Do not commit skipped or focused tests (.skip/.only). Fix or remove the test instead.',
              });
            }
          },
        };
      },
    },
  },
};
