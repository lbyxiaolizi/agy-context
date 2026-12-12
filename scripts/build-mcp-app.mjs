/**
 * @fileoverview Zero-dependency single-file bundler for the Antigravity MCP App Dashboard.
 * Combines mcp-app/src/template.html, styles.css, assets/theme.css, vendor/ext-apps-lite.mjs,
 * and app.js into a self-contained mcp-app/dashboard.html (zero CDN dependencies).
 *
 * Usage:
 *   node scripts/build-mcp-app.mjs          # Build mcp-app/dashboard.html atomically
 *   node scripts/build-mcp-app.mjs --check  # Verify mcp-app/dashboard.html is up to date
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'mcp-app', 'src');
const TEMPLATE_HTML = path.join(SRC_DIR, 'template.html');
const STYLES_CSS = path.join(SRC_DIR, 'styles.css');
const APP_JS = path.join(SRC_DIR, 'app.js');
const THEME_CSS = path.join(ROOT, 'assets', 'theme.css');
const VENDOR_SDK = path.join(ROOT, 'mcp-app', 'vendor', 'ext-apps-lite.mjs');
const OUT_HTML = path.join(ROOT, 'mcp-app', 'dashboard.html');

function assertFileExists(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Required build input file missing: ${filePath}`);
  }
}

function stripCssCommentsOutsideStrings(rawCss) {
  let out = '';
  let i = 0;
  const len = rawCss.length;
  while (i < len) {
    const ch = rawCss[i];
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (rawCss[j] === '\\') {
          j += 2;
          continue;
        }
        if (rawCss[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += rawCss.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && rawCss[i + 1] === '*') {
      const closeIdx = rawCss.indexOf('*/', i + 2);
      if (closeIdx === -1) break;
      i = closeIdx + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function trimCssSafely(rawCss) {
  return stripCssCommentsOutsideStrings(rawCss)
    .replace(/<\/style/gi, '\\00003c/style')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function trimHtmlSafely(rawHtml) {
  return rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

export function prepareSdkBody(rawSdk) {
  const required = ['App', 'applyDocumentTheme', 'applyHostStyleVariables'];
  let body = rawSdk;

  const extraBindings = [];
  body = body.replace(/(?:^|\n)\s*export\s*\{([^}]+)\}\s*;?/g, (_full, inner) => {
    for (const part of inner.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^(\S+)\s+as\s+(\S+)$/);
      if (m) {
        if (m[2] !== 'default' && m[2] !== m[1]) {
          extraBindings.push(`const ${m[2]} = ${m[1]};`);
        }
      }
    }
    return '\n';
  });

  body = body.replace(
    /^\s*export\s+default\s+(?=(?:async\s+)?(?:function\*?|class)\b)/gm,
    ''
  );
  body = body.replace(
    /^\s*export\s+(?=(?:async\s+function\*?|function\*?|const|let|var|class)\b)/gm,
    ''
  );

  if (extraBindings.length > 0) {
    body = `${body}\n${extraBindings.join('\n')}`;
  }

  for (const key of required) {
    const hasDecl = new RegExp(`\\b(?:const|let|var|(?:async\\s+)?function\\*?|class)\\s+${key}\\b`).test(body);
    if (!hasDecl) {
      throw new Error(`Missing expected symbol "${key}" in ${VENDOR_SDK}`);
    }
  }
  return body;
}

function stripExtAppsImports(appRaw) {
  return appRaw.replace(
    /^\s*import\s+(?:[\w*\s{},$]+\s+from\s+)?['"]@modelcontextprotocol\/ext-apps['"];?\r?\n?/gm,
    ''
  );
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'default', 'delete', 'void', 'typeof',
  'in', 'instanceof', 'new', 'await', 'yield', 'else', 'do', 'of'
]);

function neutralizeClosingScriptTagInString(segment) {
  return segment.replace(/<\/script/gi, (m) => `<\\x2f${m.slice(2)}`);
}

function neutralizeClosingScriptTagInComment(segment) {
  return segment.replace(/<\/script/gi, (m) => `<\\/${m.slice(2)}`);
}

export function sanitizeInlineScript(jsCode) {
  const len = jsCode.length;
  let out = '';
  let i = 0;
  let canStartRegex = true;
  let afterDot = false;
  const braceStack = [];

  const scanString = (quote) => {
    let j = i + 1;
    while (j < len) {
      const c = jsCode[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === quote) {
        j += 1;
        break;
      }
      j += 1;
    }
    out += neutralizeClosingScriptTagInString(jsCode.slice(i, j));
    i = j;
    canStartRegex = false;
    afterDot = false;
  };

  const scanTemplateChunk = (startIdx) => {
    let j = startIdx;
    while (j < len) {
      const c = jsCode[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '`') {
        out += neutralizeClosingScriptTagInString(jsCode.slice(startIdx, j + 1));
        i = j + 1;
        canStartRegex = false;
        afterDot = false;
        return;
      }
      if (c === '$' && jsCode[j + 1] === '{') {
        out += neutralizeClosingScriptTagInString(jsCode.slice(startIdx, j + 2));
        braceStack.push({ isTemplate: true, depth: 0 });
        i = j + 2;
        canStartRegex = true;
        afterDot = false;
        return;
      }
      j += 1;
    }
    out += neutralizeClosingScriptTagInString(jsCode.slice(startIdx));
    i = len;
    canStartRegex = false;
    afterDot = false;
  };

  while (i < len) {
    const ch = jsCode[i];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && jsCode[i + 1] === '/') {
      const nl = jsCode.indexOf('\n', i + 2);
      const end = nl === -1 ? len : nl;
      out += neutralizeClosingScriptTagInComment(jsCode.slice(i, end));
      i = end;
      continue;
    }

    if (ch === '/' && jsCode[i + 1] === '*') {
      const closeIdx = jsCode.indexOf('*/', i + 2);
      const end = closeIdx === -1 ? len : closeIdx + 2;
      out += neutralizeClosingScriptTagInComment(jsCode.slice(i, end));
      i = end;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      scanString(ch);
      continue;
    }

    if (ch === '`') {
      out += '`';
      scanTemplateChunk(i + 1);
      continue;
    }

    if (ch === '/' && canStartRegex) {
      let j = i + 1;
      let inClass = false;
      while (j < len) {
        const rc = jsCode[j];
        if (rc === '\\') {
          j += 2;
          continue;
        }
        if (rc === '[') {
          inClass = true;
          j += 1;
          continue;
        }
        if (rc === ']' && inClass) {
          inClass = false;
          j += 1;
          continue;
        }
        if (rc === '/' && !inClass) {
          j += 1;
          while (j < len && /[a-zA-Z]/.test(jsCode[j])) j += 1;
          break;
        }
        j += 1;
      }
      const rawRegex = jsCode.slice(i, j);
      out += rawRegex.replace(/<\/script/gi, (m) => `<\\/${m.slice(2)}`);
      i = j;
      canStartRegex = false;
      afterDot = false;
      continue;
    }

    if (ch === '{') {
      if (braceStack.length > 0) {
        braceStack[braceStack.length - 1].depth += 1;
      }
      out += ch;
      i += 1;
      canStartRegex = true;
      afterDot = false;
      continue;
    }

    if (ch === '}') {
      const top = braceStack[braceStack.length - 1];
      if (top && top.isTemplate && top.depth === 0) {
        braceStack.pop();
        out += '}';
        scanTemplateChunk(i + 1);
        continue;
      }
      if (top && top.depth > 0) {
        top.depth -= 1;
      }
      out += ch;
      i += 1;
      canStartRegex = true;
      afterDot = false;
      continue;
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_$]/.test(jsCode[j])) j += 1;
      const ident = jsCode.slice(i, j);
      out += ident;
      i = j;
      canStartRegex = !afterDot && REGEX_PREFIX_KEYWORDS.has(ident);
      afterDot = false;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9a-fA-FxXoObBn._eE]/.test(jsCode[j])) j += 1;
      out += jsCode.slice(i, j);
      i = j;
      canStartRegex = false;
      afterDot = false;
      continue;
    }

    if (ch === ')' || ch === ']') {
      out += ch;
      i += 1;
      canStartRegex = false;
      afterDot = false;
      continue;
    }

    if ((ch === '+' && jsCode[i + 1] === '+') || (ch === '-' && jsCode[i + 1] === '-')) {
      out += jsCode.slice(i, i + 2);
      i += 2;
      canStartRegex = false;
      afterDot = false;
      continue;
    }

    if (ch === '=' && jsCode[i + 1] === '>') {
      out += '=>';
      i += 2;
      canStartRegex = true;
      afterDot = false;
      continue;
    }

    out += ch;
    i += 1;
    canStartRegex = ch !== '.';
    afterDot = ch === '.';
  }

  return out;
}

function validateBundledJsSyntax(bundledJs) {
  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '--check'],
    { input: bundledJs, encoding: 'utf8', windowsHide: true }
  );
  if (res.status !== 0) {
    throw new Error(`Bundled JS syntax check failed:\n${res.stderr || res.stdout || 'Unknown syntax error'}`);
  }
}

export function buildDashboardHtml() {
  for (const file of [TEMPLATE_HTML, STYLES_CSS, THEME_CSS, VENDOR_SDK, APP_JS]) {
    assertFileExists(file);
  }

  const rawTemplate = fs.readFileSync(TEMPLATE_HTML, 'utf8');
  if (!rawTemplate.includes('/* __INLINE_CSS__ */')) {
    throw new Error(`Missing placeholder "/* __INLINE_CSS__ */" in ${TEMPLATE_HTML}`);
  }
  if (!rawTemplate.includes('<script>/* __INLINE_JS__ */</script>')) {
    throw new Error(`Missing placeholder "<script>/* __INLINE_JS__ */</script>" in ${TEMPLATE_HTML}`);
  }

  const template = trimHtmlSafely(rawTemplate);
  const themeCss = fs.readFileSync(THEME_CSS, 'utf8');
  const stylesCss = fs.readFileSync(STYLES_CSS, 'utf8');
  const css = trimCssSafely(`${themeCss}\n${stylesCss}`);
  const sdkRaw = fs.readFileSync(VENDOR_SDK, 'utf8');
  const appRaw = fs.readFileSync(APP_JS, 'utf8');

  const sdkBody = prepareSdkBody(sdkRaw);
  const appBody = stripExtAppsImports(appRaw);
  const bundledJs = sanitizeInlineScript(`${sdkBody}\n${appBody}`);

  validateBundledJsSyntax(bundledJs);

  const finalHtml = template
    .replace('/* __INLINE_CSS__ */', () => css)
    .replace('<script>/* __INLINE_JS__ */</script>', () => `<script type="module">\n${bundledJs}\n</script>`);

  if (finalHtml.includes('/* __INLINE_CSS__ */') || finalHtml.includes('<script>/* __INLINE_JS__ */</script>')) {
    throw new Error('Template placeholder substitution remained incomplete');
  }

  return finalHtml;
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const finalHtml = buildDashboardHtml();

  if (checkOnly) {
    if (!fs.existsSync(OUT_HTML)) {
      console.error(`[build-mcp-app] Check FAILED: missing ${OUT_HTML}`);
      process.exitCode = 1;
      return;
    }
    const existing = fs.readFileSync(OUT_HTML, 'utf8');
    if (existing !== finalHtml) {
      console.error(`[build-mcp-app] Check FAILED: ${OUT_HTML} is out of date with source files.`);
      process.exitCode = 1;
      return;
    }
    const kb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
    console.log(`[build-mcp-app] Check OK: ${OUT_HTML} (${kb} KB)`);
    return;
  }

  const tmpPath = `${OUT_HTML}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, finalHtml, 'utf8');
    fs.renameSync(tmpPath, OUT_HTML);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  const kb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
  console.log(`[build-mcp-app] Built ${OUT_HTML} (${kb} KB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
