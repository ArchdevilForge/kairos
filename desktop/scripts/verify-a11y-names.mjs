import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, '../src');

const FORM_CONTROL_TAGS = new Set(['input', 'textarea', 'select']);

function walkTsxFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsxFiles(full));
    } else if (entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function getTagName(tagNode, sf) {
  return tagNode.getText(sf);
}

function getAttr(openingEl, attrName, sf) {
  for (const prop of openingEl.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === attrName) {
      return prop;
    }
  }
  return null;
}

function getAttrKey(attr, sf) {
  if (!attr || !attr.initializer) return null;
  if (ts.isStringLiteral(attr.initializer)) {
    const val = attr.initializer.text.trim();
    return val ? `literal:${val}` : null;
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      const val = expr.text.trim();
      return val ? `literal:${val}` : null;
    }
    const text = expr.getText(sf).trim();
    return text ? `expr:${text}` : null;
  }
  return null;
}

function hasNonEmptyAttr(openingEl, attrName, sf) {
  const attr = getAttr(openingEl, attrName, sf);
  if (!attr || !attr.initializer) return false;
  if (ts.isStringLiteral(attr.initializer)) {
    return attr.initializer.text.trim().length > 0;
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return expr.text.trim().length > 0;
    }
    if (
      expr.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(expr) && expr.text === 'undefined')
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function isAriaHidden(openingEl, sf) {
  const attr = getAttr(openingEl, 'aria-hidden', sf);
  if (!attr) return false;
  if (!attr.initializer) return true;
  if (ts.isStringLiteral(attr.initializer)) {
    return attr.initializer.text === 'true';
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (ts.isStringLiteral(expr) && expr.text === 'true') return true;
  }
  return false;
}

function isHiddenFormControl(openingEl, sf) {
  if (isAriaHidden(openingEl, sf)) return true;
  const typeAttr = getAttr(openingEl, 'type', sf);
  if (typeAttr?.initializer && ts.isStringLiteral(typeAttr.initializer)) {
    if (typeAttr.initializer.text === 'hidden') return true;
  }
  const classAttr = getAttr(openingEl, 'className', sf);
  if (classAttr?.initializer) {
    const raw = classAttr.initializer.getText(sf);
    if (/\bhidden\b/.test(raw)) return true;
  }
  return false;
}

function collectLabelForKeys(sf) {
  const keys = new Set();
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (getTagName(node.tagName, sf) === 'label') {
        const htmlForAttr = getAttr(node, 'htmlFor', sf);
        const key = getAttrKey(htmlForAttr, sf);
        if (key) keys.add(key);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return keys;
}

function exprMayRenderVisibleText(expr, sf) {
  if (!expr) return false;
  if (ts.isParenthesizedExpression(expr)) {
    return exprMayRenderVisibleText(expr.expression, sf);
  }
  if (
    expr.kind === ts.SyntaxKind.NullKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    (ts.isIdentifier(expr) && expr.text === 'undefined')
  ) {
    return false;
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text.trim().length > 0;
  }
  if (ts.isConditionalExpression(expr)) {
    return (
      exprMayRenderVisibleText(expr.whenTrue, sf) ||
      exprMayRenderVisibleText(expr.whenFalse, sf)
    );
  }
  if (ts.isBinaryExpression(expr)) {
    if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return exprMayRenderVisibleText(expr.right, sf);
    }
    if (
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ) {
      return (
        exprMayRenderVisibleText(expr.left, sf) ||
        exprMayRenderVisibleText(expr.right, sf)
      );
    }
    return true;
  }
  if (ts.isJsxSelfClosingElement(expr)) {
    return jsxChildHasVisibleText(expr, sf);
  }
  if (ts.isJsxElement(expr)) {
    return jsxChildHasVisibleText(expr, sf);
  }
  if (ts.isJsxFragment(expr)) {
    return jsxChildrenHaveVisibleText(expr.children, sf);
  }
  return true;
}

function jsxChildHasVisibleText(child, sf) {
  if (ts.isJsxText(child)) {
    return child.getText(sf).trim().length > 0;
  }
  if (ts.isJsxSelfClosingElement(child)) {
    if (isAriaHidden(child, sf)) return false;
    const tag = getTagName(child.tagName, sf);
    if (tag === 'img') {
      return hasNonEmptyAttr(child, 'alt', sf);
    }
    return false;
  }
  if (ts.isJsxElement(child)) {
    if (isAriaHidden(child.openingElement, sf)) return false;
    return jsxChildrenHaveVisibleText(child.children, sf);
  }
  if (ts.isJsxFragment(child)) {
    return jsxChildrenHaveVisibleText(child.children, sf);
  }
  if (ts.isJsxExpression(child)) {
    return exprMayRenderVisibleText(child.expression, sf);
  }
  return false;
}

function jsxChildrenHaveVisibleText(children, sf) {
  for (const child of children) {
    if (jsxChildHasVisibleText(child, sf)) {
      return true;
    }
  }
  return false;
}

function checkFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const relPath = path.relative(SRC_DIR, filePath);
  const labelForKeys = collectLabelForKeys(sf);
  const violations = [];

  function report(node, message) {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push(`${relPath}:${line + 1} -> ${message}`);
  }

  function visit(node, insideLabel) {
    if (ts.isJsxSelfClosingElement(node)) {
      const tag = getTagName(node.tagName, sf);
      if (FORM_CONTROL_TAGS.has(tag) && !isHiddenFormControl(node, sf)) {
        const idKey = getAttrKey(getAttr(node, 'id', sf), sf);
        const named =
          insideLabel ||
          hasNonEmptyAttr(node, 'aria-label', sf) ||
          hasNonEmptyAttr(node, 'aria-labelledby', sf) ||
          (idKey !== null && labelForKeys.has(idKey));
        if (!named) {
          report(
            node,
            `<${tag}> lacks an accessible name (use LabeledField, SearchInput, <label htmlFor>, aria-label, or aria-labelledby)`,
          );
        }
      } else if (tag === 'button' && !isAriaHidden(node, sf)) {
        const named =
          hasNonEmptyAttr(node, 'aria-label', sf) ||
          hasNonEmptyAttr(node, 'aria-labelledby', sf);
        if (!named) {
          report(
            node,
            '<button /> without text content lacks aria-label or aria-labelledby',
          );
        }
      }
      return;
    }

    if (ts.isJsxElement(node)) {
      const opening = node.openingElement;
      const tag = getTagName(opening.tagName, sf);

      if (FORM_CONTROL_TAGS.has(tag) && !isHiddenFormControl(opening, sf)) {
        const idKey = getAttrKey(getAttr(opening, 'id', sf), sf);
        const named =
          insideLabel ||
          hasNonEmptyAttr(opening, 'aria-label', sf) ||
          hasNonEmptyAttr(opening, 'aria-labelledby', sf) ||
          (idKey !== null && labelForKeys.has(idKey));
        if (!named) {
          report(
            opening,
            `<${tag}> lacks an accessible name (use LabeledField, SearchInput, <label htmlFor>, aria-label, or aria-labelledby)`,
          );
        }
      } else if (tag === 'button' && !isAriaHidden(opening, sf)) {
        const named =
          hasNonEmptyAttr(opening, 'aria-label', sf) ||
          hasNonEmptyAttr(opening, 'aria-labelledby', sf) ||
          jsxChildrenHaveVisibleText(node.children, sf);
        if (!named) {
          report(
            opening,
            '<button> with icon or decorative content lacks aria-label or aria-labelledby (use IconButton or SwitchRow)',
          );
        }
      }

      const nextInsideLabel = insideLabel || tag === 'label';
      for (const child of node.children) {
        visit(child, nextInsideLabel);
      }
      // Also traverse JSX inside opening element attributes (e.g. endAdornment={<IconButton ... />}, action={<button ... />})
      ts.forEachChild(opening.attributes, (attrChild) => visit(attrChild, insideLabel));
      return;
    }

    ts.forEachChild(node, (child) => visit(child, insideLabel));
  }

  visit(sf, false);
  return violations;
}

function main() {
  if (!fs.existsSync(SRC_DIR)) {
    console.error(`verify-a11y-names: missing source directory ${SRC_DIR}`);
    process.exit(1);
  }

  const files = walkTsxFiles(SRC_DIR);
  const violations = [];

  for (const file of files) {
    violations.push(...checkFile(file));
  }

  if (violations.length > 0) {
    console.error('verify-a11y-names FAILED:');
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(
    `verify-a11y-names OK: scanned ${files.length} TSX files, zero unlabeled form controls or icon/decorative buttons.`,
  );
}

main();
