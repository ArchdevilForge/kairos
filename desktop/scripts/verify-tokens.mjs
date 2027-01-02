import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SRC_DIR = path.resolve(__dirname, '../src');
const CSS_PATH = path.resolve(SRC_DIR, 'styles/theme.css');

const BANNED_HEX_RE = /#(?:000000|ffffff|30d158|ff3b30)\b/gi;
const BANNED_EMOJI_RE = /[\p{Extended_Pictographic}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;
const BANNED_MASTER_RE = /\bMasterTrader\b|master_trader|master_position/g;
const BANNED_ORDER_CTA_RE =
  /(?:\b(?:place[_\s-]?order|submit[_\s-]?order|auto[_\s-]?(?:order|trade)|execute[_\s-]?(?:order|trade)|market[_\s-]?(?:buy|sell)|buy[_\s-]?now|sell[_\s-]?now|one[_\s-]?click[_\s-]?(?:buy|sell|order))\b|自动下单|一键下单|市价买入|市价卖出|立即买入|立即卖出)/gi;
const BANNED_BUTTON_BUY_SELL_RE =
  /<(?:button|a)\b[^>]*>\s*(?:buy|sell|place\s+order|submit\s+order|下单|买入|卖出)\s*<\/(?:button|a)>/gi;
const BANNED_PIXEL_FONT_RE = /\btext-\[\d+(?:\.\d+)?px\]/g;

const REQUIRED_TOKENS = [
  '--bg-canvas',
  '--bg-surface',
  '--bg-elevated',
  '--border-hairline',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--accent-brand',
  '--candle-bull',
  '--candle-bear',
  '--accent-info',
  '--state-warn',
  '[data-theme="light"]',
  '.tabular-nums',
  '--text-ui-xs',
  '--text-caption',
];

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function collectMatches(filePath, content, re) {
  const hits = [];
  const lines = content.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    re.lastIndex = 0;
    const match = re.exec(line);
    if (match) {
      hits.push(`${path.relative(SRC_DIR, filePath)}:${idx + 1} -> ${match[0]}`);
    }
  }
  return hits;
}

function main() {
  if (!fs.existsSync(SRC_DIR)) {
    console.error(`verify-tokens: missing source directory ${SRC_DIR}`);
    process.exit(1);
  }
  if (!fs.existsSync(CSS_PATH)) {
    console.error(`verify-tokens: missing theme stylesheet ${CSS_PATH}`);
    process.exit(1);
  }

  const cssText = fs.readFileSync(CSS_PATH, 'utf8');
  const missingTokens = REQUIRED_TOKENS.filter((token) => !cssText.includes(token));
  if (missingTokens.length > 0) {
    console.error('verify-tokens: theme.css missing required tokens:', missingTokens);
    process.exit(1);
  }

  const files = walkFiles(SRC_DIR);
  const violations = [];
  let tabularUsageCount = 0;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    violations.push(...collectMatches(file, content, BANNED_HEX_RE));
    violations.push(...collectMatches(file, content, BANNED_EMOJI_RE));
    violations.push(...collectMatches(file, content, BANNED_MASTER_RE));
    violations.push(...collectMatches(file, content, BANNED_ORDER_CTA_RE));
    violations.push(...collectMatches(file, content, BANNED_BUTTON_BUY_SELL_RE));
    violations.push(...collectMatches(file, content, BANNED_PIXEL_FONT_RE));

    if (!file.endsWith('theme.css') && /\btabular-nums\b/.test(content)) {
      tabularUsageCount += 1;
    }
  }

  // Guard against unguarded root overflow: hidden locks in theme.css (html/body/#root)
  const rootBlockMatch = cssText.match(/html,\s*body,\s*#root\s*\{([^}]*)\}/s);
  if (rootBlockMatch && /\boverflow\s*:\s*hidden\b/.test(rootBlockMatch[1])) {
    violations.push(
      'styles/theme.css -> unguarded root `overflow: hidden` lock in html, body, #root block',
    );
  }

  // Guard against unguarded root overflow-hidden locks in App.tsx (<main> or root shell)
  const appPath = path.resolve(SRC_DIR, 'App.tsx');
  if (fs.existsSync(appPath)) {
    const appText = fs.readFileSync(appPath, 'utf8');
    const appLines = appText.split('\n');
    for (let idx = 0; idx < appLines.length; idx += 1) {
      const line = appLines[idx];
      if (/<main\b[^>]*className="[^"]*(?<![:\w-])overflow-hidden\b/.test(line)) {
        violations.push(
          `App.tsx:${idx + 1} -> unguarded root overflow-hidden lock on <main>`,
        );
      }
      if (/className="[^"]*\bh-full\b[^"]*(?<![:\w-])overflow-hidden\b/.test(line)) {
        violations.push(
          `App.tsx:${idx + 1} -> unguarded root h-full overflow-hidden shell lock`,
        );
      }
    }
  }

  if (tabularUsageCount === 0) {
    violations.push('No TypeScript/TSX file references .tabular-nums for numeric alignment');
  }

  if (violations.length > 0) {
    console.error('verify-tokens FAILED:');
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(
    `verify-tokens OK: scanned ${files.length} files (${tabularUsageCount} files using tabular-nums), zero policy/token violations.`,
  );
}

main();
