import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { launchBrowser } from '../record/browser.js';
import type { Sep7Code } from './codes.js';

/**
 * The PNGs: one card per code (ID, case, "Stellar testnet", the QR code, the expected
 * behaviour and the URI in full) and one overview with all cards, for uploading to GitHub.
 *
 * Laid out as HTML and photographed by the headless Chrome `record` already uses
 * (puppeteer-core, optional dependency), so the harness needs no image library.
 */
const CARD_WIDTH = 440;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

export async function qrSvg(uri: string): Promise<string> {
  return QRCode.toString(uri, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#000000', light: '#ffffff' } });
}

const STYLE = `
  * { box-sizing: border-box; margin: 0; }
  body { background: #ffffff; font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #111; }
  .card { width: ${CARD_WIDTH}px; padding: 20px; border: 1px solid #d0d4da; border-radius: 10px; background: #fff; }
  .head { display: flex; align-items: baseline; gap: 10px; }
  .id { font-size: 26px; font-weight: 700; }
  .net { margin-left: auto; font-size: 13px; font-weight: 600; color: #0b6b3a; background: #e3f5ea; padding: 2px 8px; border-radius: 999px; }
  .title { font-size: 16px; font-weight: 600; margin-top: 6px; }
  .warning { margin-top: 10px; padding: 6px 10px; border-radius: 6px; background: #fde2e1; color: #a1150f; font-weight: 700; font-size: 14px; text-align: center; }
  .qr svg { display: block; width: 100%; height: auto; margin: 12px 0 8px; }
  .label { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #666; margin-top: 8px; }
  .text { font-size: 14px; margin-top: 2px; }
  .uri { font-family: ui-monospace, Menlo, monospace; font-size: 10.5px; word-break: break-all; color: #333; margin-top: 2px; }
  .page { padding: 24px; }
  .page h1 { font-size: 22px; }
  .page p { font-size: 14px; color: #444; margin-top: 4px; }
  .grid { display: grid; grid-template-columns: repeat(4, ${CARD_WIDTH}px); gap: 16px; margin-top: 16px; }
`;

async function cardHtml(code: Sep7Code): Promise<string> {
  return `<div class="card">
    <div class="head"><span class="id">${escapeHtml(code.id)}</span><span class="net">Stellar testnet</span></div>
    <div class="title">${escapeHtml(code.title)}</div>
    ${code.warning ? `<div class="warning">${escapeHtml(code.warning)}</div>` : ''}
    <div class="qr">${await qrSvg(code.uri)}</div>
    <div class="label">Expected</div><div class="text">${escapeHtml(code.expected)}</div>
    <div class="label">URI</div><div class="uri">${escapeHtml(code.uri)}</div>
  </div>`;
}

/**
 * A withheld code's card has no QR code: its file is overwritten, so a PNG or SVG from an
 * earlier run cannot be taken for a current code (nothing in the output folder is deleted).
 */
function withheldCardHtml(item: Withheld): string {
  return `<div class="card">
    <div class="head"><span class="id">${escapeHtml(item.id)}</span><span class="net">Stellar testnet</span></div>
    <div class="warning">Withheld: no valid code in this run</div>
    <div class="label">Reason</div><div class="text">${escapeHtml(item.reason)}</div>
  </div>`;
}

export interface Withheld {
  id: string;
  reason: string;
}

function page(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>${body}</body></html>`;
}

export interface Rendered {
  cards: Record<string, string>;
  overview: string;
}

export async function renderPngs(codes: Sep7Code[], outDir: string, generatedOn: string, withheld: Withheld[] = []): Promise<Rendered> {
  await mkdir(outDir, { recursive: true });
  const cards: Record<string, string> = {};
  const html: string[] = [];
  for (const code of codes) html.push(await cardHtml(code));

  const columns = Math.min(4, codes.length);
  const browser = await launchBrowser({ width: 24 * 2 + columns * CARD_WIDTH + (columns - 1) * 16, height: 800 });
  try {
    const tab = await browser.newPage();
    for (const [i, code] of codes.entries()) {
      await tab.goto('data:text/html;base64,' + Buffer.from(page(`<div style="padding:12px;display:inline-block">${html[i]}</div>`)).toString('base64'));
      const file = join(outDir, `${code.id}.png`);
      await (await tab.$('.card'))!.screenshot({ path: file, type: 'png' });
      cards[code.id] = file;
    }
    for (const item of withheld) {
      await tab.goto('data:text/html;base64,' + Buffer.from(page(`<div style="padding:12px;display:inline-block">${withheldCardHtml(item)}</div>`)).toString('base64'));
      await (await tab.$('.card'))!.screenshot({ path: join(outDir, `${item.id}.png`), type: 'png' });
    }
    const overviewBody = `<div class="page" style="display:inline-block">
      <h1>SEP-7 test codes, Stellar testnet</h1>
      <p>web+stellar:pay requests for stellar/freighter-mobile#709 · generated ${escapeHtml(generatedOn)} · valid until the next reset of the Stellar testnet</p>
      <div class="grid" style="grid-template-columns: repeat(${columns}, ${CARD_WIDTH}px)">${html.join('')}</div>
    </div>`;
    await tab.goto('data:text/html;base64,' + Buffer.from(page(overviewBody)).toString('base64'));
    const overview = join(outDir, 'overview.png');
    await (await tab.$('.page'))!.screenshot({ path: overview, type: 'png' });
    return { cards, overview };
  } finally {
    await browser.close();
  }
}

/** The QR codes alone as SVG files, for anyone who wants to print or rescale them. */
export async function writeSvgs(codes: Sep7Code[], outDir: string, withheld: Withheld[] = []): Promise<void> {
  await mkdir(outDir, { recursive: true });
  for (const code of codes) await writeFile(join(outDir, `${code.id}.svg`), await qrSvg(code.uri));
  for (const item of withheld) await writeFile(join(outDir, `${item.id}.svg`), withheldSvg(item));
}

export function withheldSvg(item: Withheld): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="80" viewBox="0 0 400 80"><rect width="400" height="80" fill="#fde2e1"/>` +
    `<text x="16" y="34" font-family="sans-serif" font-size="18" font-weight="700" fill="#a1150f">${escapeHtml(item.id)}: withheld</text>` +
    `<text x="16" y="60" font-family="sans-serif" font-size="12" fill="#a1150f">no valid code in this run, see SEP7-Testcodes.md</text></svg>`;
}
