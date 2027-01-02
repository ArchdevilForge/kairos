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

const EXPECTED_THEMES = [
  'dark',
  'light',
  'catppuccin-mocha',
  'catppuccin-macchiato',
  'catppuccin-frappe',
  'catppuccin-latte',
  'rose-pine-moon',
  'tokyo-night',
  'gruvbox-dark',
  'nord',
];

const WCAG_AA_TEXT_MIN = 4.5;
const WCAG_AA_UI_MIN = 3.0;

function parseCssColor(raw) {
  const value = raw.trim();
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        1,
      ];
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        1,
      ];
    }
    return null;
  }

  const rgbaMatch = value.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i,
  );
  if (rgbaMatch) {
    return [
      Number(rgbaMatch[1]),
      Number(rgbaMatch[2]),
      Number(rgbaMatch[3]),
      rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1,
    ];
  }

  const spaceRgbaMatch = value.match(
    /^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:\/\s*([\d.]+%?)\s*)?\)$/i,
  );
  if (spaceRgbaMatch) {
    let alpha = 1;
    if (spaceRgbaMatch[4] !== undefined) {
      alpha = spaceRgbaMatch[4].endsWith('%')
        ? Number(spaceRgbaMatch[4].slice(0, -1)) / 100
        : Number(spaceRgbaMatch[4]);
    }
    return [
      Number(spaceRgbaMatch[1]),
      Number(spaceRgbaMatch[2]),
      Number(spaceRgbaMatch[3]),
      alpha,
    ];
  }

  return null;
}

function alphaComposite(fg, bg) {
  const a = fg[3];
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

function srgbChannelToLinear(channel255) {
  const c = channel255 / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]) {
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCustomPropertiesFromBody(body) {
  const tokens = new Map();
  for (const line of body.split('\n')) {
    const tokenMatch = line.match(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i);
    if (tokenMatch) {
      tokens.set(tokenMatch[1], tokenMatch[2].trim());
    }
  }
  return tokens;
}

function resolveTokenValue(tokens, tokenName, seen = new Set()) {
  if (seen.has(tokenName)) {
    return null;
  }
  const raw = tokens.get(tokenName);
  if (!raw) {
    return null;
  }
  const varMatch = raw.match(/^var\(\s*(--[a-z0-9-]+)\s*\)$/i);
  if (!varMatch) {
    return raw;
  }
  seen.add(tokenName);
  return resolveTokenValue(tokens, varMatch[1], seen);
}

function parseThemeBlocks(cssText) {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const themes = new Map();
  const blockRe = /(?::root\s*,\s*)?\[data-theme="([^"]+)"\]\s*\{([^}]+)\}/g;
  let match;
  while ((match = blockRe.exec(stripped)) !== null) {
    themes.set(match[1], parseCustomPropertiesFromBody(match[2]));
  }

  const sharedMatch = stripped.match(/:root\s*,\s*\[data-theme\]\s*\{([^}]+)\}/);
  const sharedTokens = sharedMatch ? parseCustomPropertiesFromBody(sharedMatch[1]) : new Map();

  const redUpMatch = stripped.match(
    /:root\[data-candle-polarity="red-up"\][^\{]*\{([^}]+)\}/,
  );
  const redUpTokens = redUpMatch ? parseCustomPropertiesFromBody(redUpMatch[1]) : new Map();

  return { themes, sharedTokens, redUpTokens };
}

function buildContrastAuditPairs() {
  const pairs = [];

  const textForegrounds = [
    '--text-primary',
    '--text-secondary',
    '--text-muted',
    '--accent-brand',
    '--accent-brand-text',
    '--accent-info',
    '--pnl-pos',
    '--pnl-neg',
    '--state-warn',
  ];
  const baseSurfaces = ['--bg-canvas', '--bg-surface', '--bg-elevated'];

  // 27 normal-text pairs on solid base surfaces
  for (const fg of textForegrounds) {
    for (const bg of baseSurfaces) {
      pairs.push({
        label: `${fg} on ${bg}`,
        fg,
        bg,
        minRatio: WCAG_AA_TEXT_MIN,
        rule: 'WCAG 2.2 SC 1.4.3',
      });
    }
  }

  // 12 normal-text pairs on alpha-composited soft badge surfaces over --bg-surface and --bg-canvas
  const softBadges = [
    ['--accent-brand', '--accent-brand-soft'],
    ['--accent-brand-text', '--accent-brand-soft'],
    ['--accent-info', '--accent-info-soft'],
    ['--pnl-pos', '--candle-bull-soft'],
    ['--pnl-neg', '--candle-bear-soft'],
    ['--state-warn', '--state-warn-soft'],
  ];
  for (const [fg, soft] of softBadges) {
    for (const host of ['--bg-surface', '--bg-canvas']) {
      pairs.push({
        label: `${fg} on ${soft} (over ${host})`,
        fg,
        bg: soft,
        host,
        minRatio: WCAG_AA_TEXT_MIN,
        rule: 'WCAG 2.2 SC 1.4.3',
      });
    }
  }

  // 1 primary CTA text pair
  pairs.push({
    label: '--bg-canvas on --accent-brand-solid',
    fg: '--bg-canvas',
    bg: '--accent-brand-solid',
    minRatio: WCAG_AA_TEXT_MIN,
    rule: 'WCAG 2.2 SC 1.4.3',
  });

  // 3 interactive hover/active surface text pairs over --bg-surface
  pairs.push(
    {
      label: '--text-primary on --bg-active (over --bg-surface)',
      fg: '--text-primary',
      bg: '--bg-active',
      host: '--bg-surface',
      minRatio: WCAG_AA_TEXT_MIN,
      rule: 'WCAG 2.2 SC 1.4.3',
    },
    {
      label: '--text-primary on --bg-hover (over --bg-surface)',
      fg: '--text-primary',
      bg: '--bg-hover',
      host: '--bg-surface',
      minRatio: WCAG_AA_TEXT_MIN,
      rule: 'WCAG 2.2 SC 1.4.3',
    },
    {
      label: '--text-secondary on --bg-hover (over --bg-surface)',
      fg: '--text-secondary',
      bg: '--bg-hover',
      host: '--bg-surface',
      minRatio: WCAG_AA_TEXT_MIN,
      rule: 'WCAG 2.2 SC 1.4.3',
    },
  );

  // 6 non-text border pairs on --bg-canvas and --bg-surface
  for (const border of ['--border-hairline', '--border-hover', '--border-strong']) {
    for (const bg of ['--bg-canvas', '--bg-surface']) {
      pairs.push({
        label: `${border} on ${bg}`,
        fg: border,
        bg,
        minRatio: WCAG_AA_UI_MIN,
        rule: 'WCAG 2.2 SC 1.4.11',
      });
    }
  }

  // 4 non-text interactive control pairs (switch track/thumb, focus ring)
  pairs.push(
    {
      label: '--accent-brand on --bg-canvas',
      fg: '--accent-brand',
      bg: '--bg-canvas',
      minRatio: WCAG_AA_UI_MIN,
      rule: 'WCAG 2.2 SC 1.4.11',
    },
    {
      label: '--accent-brand on --bg-surface',
      fg: '--accent-brand',
      bg: '--bg-surface',
      minRatio: WCAG_AA_UI_MIN,
      rule: 'WCAG 2.2 SC 1.4.11',
    },
    {
      label: '--bg-canvas on --accent-brand',
      fg: '--bg-canvas',
      bg: '--accent-brand',
      minRatio: WCAG_AA_UI_MIN,
      rule: 'WCAG 2.2 SC 1.4.11',
    },
    {
      label: '--text-primary on --bg-elevated',
      fg: '--text-primary',
      bg: '--bg-elevated',
      minRatio: WCAG_AA_UI_MIN,
      rule: 'WCAG 2.2 SC 1.4.11',
    },
  );

  return pairs;
}

function verifyThemeContrast(cssText) {
  const { themes, sharedTokens, redUpTokens } = parseThemeBlocks(cssText);
  const violations = [];
  const pairs = buildContrastAuditPairs();
  let evaluatedCount = 0;

  for (const expectedTheme of EXPECTED_THEMES) {
    if (!themes.has(expectedTheme)) {
      violations.push(`theme.css missing theme block [data-theme="${expectedTheme}"]`);
    }
  }

  const polarities = [
    { name: 'green-up', overrides: sharedTokens },
    ...(redUpTokens.size > 0
      ? [{ name: 'red-up', overrides: new Map([...sharedTokens, ...redUpTokens]) }]
      : []),
  ];

  for (const [themeName, baseTokens] of themes.entries()) {
    for (const polarity of polarities) {
      const tokens = new Map([...baseTokens, ...polarity.overrides]);
      const scope = polarity.name === 'green-up' ? themeName : `${themeName} (${polarity.name})`;
      for (const pair of pairs) {
        const rawFg = resolveTokenValue(tokens, pair.fg);
        const rawBg = resolveTokenValue(tokens, pair.bg);
        if (!rawFg) {
          violations.push(`[${scope}] missing or cyclic token ${pair.fg} for "${pair.label}"`);
          continue;
        }
        if (!rawBg) {
          violations.push(`[${scope}] missing or cyclic token ${pair.bg} for "${pair.label}"`);
          continue;
        }

        const parsedFg = parseCssColor(rawFg);
        const parsedBg = parseCssColor(rawBg);
        if (!parsedFg) {
          violations.push(`[${scope}] unparseable color ${pair.fg}="${rawFg}"`);
          continue;
        }
        if (!parsedBg) {
          violations.push(`[${scope}] unparseable color ${pair.bg}="${rawBg}"`);
          continue;
        }

        let effectiveBg = parsedBg;
        if (pair.host) {
          const rawHost = resolveTokenValue(tokens, pair.host);
          const parsedHost = rawHost ? parseCssColor(rawHost) : null;
          if (!parsedHost) {
            violations.push(`[${scope}] missing/unparseable host token ${pair.host}`);
            continue;
          }
          effectiveBg = alphaComposite(parsedBg, parsedHost);
        }

        const effectiveFg = alphaComposite(parsedFg, effectiveBg);
        const ratio = contrastRatio(effectiveFg, effectiveBg);
        evaluatedCount += 1;

        if (ratio < pair.minRatio) {
          violations.push(
            `[${scope}] ${pair.label} = ${ratio.toFixed(3)}:1 < ${pair.minRatio.toFixed(1)}:1 (${pair.rule})`,
          );
        }
      }
    }
  }

  return {
    themeCount: themes.size,
    evaluatedCount,
    violations,
  };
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

    if (!file.endsWith('theme.css') && /\btabular-nums\b/.test(content)) {
      tabularUsageCount += 1;
    }
  }

  if (tabularUsageCount === 0) {
    violations.push('No TypeScript/TSX file references .tabular-nums for numeric alignment');
  }

  const contrastResult = verifyThemeContrast(cssText);
  violations.push(...contrastResult.violations);

  if (violations.length > 0) {
    console.error('verify-tokens FAILED:');
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(
    `verify-tokens OK: scanned ${files.length} files (${tabularUsageCount} files using tabular-nums), verified ${contrastResult.evaluatedCount} WCAG 2.2 AA pairs across ${contrastResult.themeCount} themes, zero violations.`,
  );
}

main();
