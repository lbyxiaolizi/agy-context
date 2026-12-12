/**
 * @fileoverview Zero-dependency single-file bundler for the Antigravity MCP App Dashboard.
 * Combines mcp-app/src/template.html, styles.css, vendor/ext-apps-lite.mjs, and app.js
 * into a self-contained mcp-app/dashboard.html (zero CDN dependencies).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'mcp-app', 'src');
const THEME_CSS = path.join(ROOT, 'assets', 'theme.css');
const VENDOR_SDK = path.join(ROOT, 'mcp-app', 'vendor', 'ext-apps-lite.mjs');
const OUT_HTML = path.join(ROOT, 'mcp-app', 'dashboard.html');

function trimCssSafely(rawCss) {
  return rawCss
    .replace(/\/\*[\s\S]*?\*\//g, '')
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

function prepareSdkBody(rawSdk) {
  const required = ['App', 'applyDocumentTheme', 'applyHostStyleVariables'];
  const exportMatch = rawSdk.match(/export\s*\{([^}]+)\}\s*;?\s*$/);
  if (exportMatch) {
    const exportMap = {};
    for (const part of exportMatch[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^(\S+)\s+as\s+(\S+)$/);
      if (m) {
        exportMap[m[2]] = m[1];
      } else {
        exportMap[trimmed] = trimmed;
      }
    }
    const bindings = [];
    for (const key of required) {
      if (!exportMap[key]) {
        throw new Error(`Missing expected export "${key}" in ${VENDOR_SDK}`);
      }
      if (exportMap[key] !== key) {
        bindings.push(`const ${key} = ${exportMap[key]};`);
      }
    }
    return [rawSdk.slice(0, exportMatch.index), ...bindings].join('\n');
  }

  const stripped = rawSdk.replace(/^\s*export\s+(?=(?:const|let|var|function|class)\b)/gm, '');
  for (const key of required) {
    const hasDecl = new RegExp(`\\b(?:const|let|var|function|class)\\s+${key}\\b`).test(stripped);
    if (!hasDecl) {
      throw new Error(`Missing expected symbol "${key}" in ${VENDOR_SDK}`);
    }
  }
  return stripped;
}

const template = trimHtmlSafely(fs.readFileSync(path.join(SRC_DIR, 'template.html'), 'utf8'));
const themeCss = fs.existsSync(THEME_CSS) ? fs.readFileSync(THEME_CSS, 'utf8') : '';
const css = trimCssSafely(`${themeCss}\n${fs.readFileSync(path.join(SRC_DIR, 'styles.css'), 'utf8')}`);
const sdkRaw = fs.readFileSync(VENDOR_SDK, 'utf8');
const appRaw = fs.readFileSync(path.join(SRC_DIR, 'app.js'), 'utf8');

const sdkBody = prepareSdkBody(sdkRaw);
const appBody = appRaw.replace(
  /import\s*\{[\s\S]*?\}\s*from\s*['"]@modelcontextprotocol\/ext-apps['"];?\r?\n?/,
  ''
);

const bundledJs = [
  sdkBody,
  appBody
].join('\n').replace(/<\/script/gi, '<\\/script');

const finalHtml = template
  .replace('/* __INLINE_CSS__ */', () => css)
  .replace('<script>/* __INLINE_JS__ */</script>', () => `<script type="module">\n${bundledJs}\n</script>`);

fs.writeFileSync(OUT_HTML, finalHtml, 'utf8');
const kb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
console.log(`[build-mcp-app] Built ${OUT_HTML} (${kb} KB)`);
