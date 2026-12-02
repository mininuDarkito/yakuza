import { chromium } from 'playwright';
import crypto from 'crypto';
import { load } from 'cheerio';
import axios from 'axios';
import { MechaConfigService } from './config-service';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// Mutex para serializar sessões Playwright na conta MechaComic e evitar conflitos de sessão concorrente
let playwrightLock: Promise<void> = Promise.resolve();

async function withPlaywrightSessionLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = playwrightLock;
  let release!: () => void;
  playwrightLock = new Promise<void>((resolve) => {
    release = resolve;
  });

  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function buildCookieHeaderFromStorageState(storageState: any): string {
  if (!storageState || !Array.isArray(storageState.cookies)) return '';
  const nowSec = Date.now() / 1000;
  return storageState.cookies
    .filter((c: any) => {
      if (!c?.name || !c?.domain) return false;
      if (!String(c.domain).includes('mechacomic.jp')) return false;
      if (typeof c.expires === 'number' && c.expires > 0 && c.expires < nowSec) {
        return false;
      }
      return true;
    })
    .map((c: any) => `${c.name}=${c.value}`)
    .join('; ');
}

export class CryptoProcessor {
  static decryptMechaComic(data: Buffer, keyHex: string): Buffer {
    try {
      if (!keyHex) return data;
      const key = Buffer.from(keyHex, 'hex');
      const iv = data.subarray(0, 16);
      const encrypted = data.subarray(16);

      const algorithm =
        key.length === 32 ? 'aes-256-cbc' : key.length === 24 ? 'aes-192-cbc' : 'aes-128-cbc';
      const decipher = crypto.createDecipheriv(algorithm, key, iv);
      decipher.setAutoPadding(true);

      return Buffer.concat([decipher.update(encrypted), decipher.final()]);
    } catch (e) {
      console.error('Erro na desencriptação MechaComic:', e);
      return data;
    }
  }
}

function extractCoverUrl($: any): string {
  let coverUrl = $('meta[name="twitter:image"]').attr('content') || '';

  if (!coverUrl || coverUrl.includes('re-ogp_logo') || coverUrl.includes('img_not_available')) {
    coverUrl = $('meta[property="og:image"]').attr('content') || '';
  }

  if (!coverUrl || coverUrl.includes('re-ogp_logo') || coverUrl.includes('img_not_available')) {
    coverUrl = $('img.jacket_image_l').attr('src') || $('img.jacket_image_l').attr('data-src') || '';
  }

  if (!coverUrl || coverUrl.includes('img_not_available') || coverUrl.includes('re-ogp_logo')) {
    $('img').each((_: any, el: any) => {
      const src = $(el).attr('src') || $(el).attr('data-src');
      if (src && src.includes('/images/book/') && !src.includes('common')) {
        coverUrl = src;
      }
    });
  }

  if (coverUrl.startsWith('//')) {
    coverUrl = `https:${coverUrl}`;
  }

  if (coverUrl.includes('img_not_available') || coverUrl.includes('re-ogp_logo')) {
    return '';
  }

  return coverUrl;
}

function parseChaptersFromPage($: any): any[] {
  const chapters: any[] = [];
  const items = $('li.p-chapterList_item');

  items.each((_: any, el: any) => {
    const item = $(el);
    const checkbox = item.find('input[name="chapter_ids[]"]');
    if (!checkbox.length) return;

    const chapterId = checkbox.val();
    const chNoText =
      item.find('.p-chapterList_no').text().replace(/\s+/g, ' ').trim().split(' ')[0] || '??';
    const rawChNameText =
      item.find('.p-chapterList_name').text().replace(/\s+/g, ' ').trim() || '??';
    const chNameText = rawChNameText.replace(/\s*\(\d+\)\s*$/, '').trim();

    const btnAreaText = item.find('.p-chapterList_btnArea').text().trim();
    let status = 'paid';
    let cost = '0';

    if (btnAreaText.includes('pt')) {
      cost = btnAreaText.replace(/\D/g, '');
      status = 'paid';
    } else if (btnAreaText.includes('無料') && !item.find('.c-icon-freeSerial').length) {
      status = 'free';
    } else if (btnAreaText.includes('読む')) {
      status = 'purchased';
    } else {
      status = 'wait_free';
    }

    chapters.push({
      id: chapterId,
      number: chNoText,
      title: chNameText,
      status,
      cost
    });
  });

  return chapters;
}

async function saveUpdatedStorageState(context: any) {
  try {
    const updatedState = await context.storageState();
    if (updatedState && updatedState.cookies && updatedState.cookies.length > 0) {
      const hasMechaCookie = updatedState.cookies.some(
        (c: any) => c.domain && c.domain.includes('mechacomic.jp')
      );
      if (hasMechaCookie) {
        await MechaConfigService.setConfig('playwright_session', updatedState);
        console.log('🔄 [Session Sync] Cookies de sessão do MechaComic atualizados e salvos no banco.');
      }
    }
  } catch (e) {
    console.error('Erro ao salvar storage state atualizado:', e);
  }
}

export async function getSeriesInfo(url: string) {
  const seriesInfo: {
    title: string;
    cover_url: string;
    points: string | null;
    chapters: any[];
  } = {
    title: '',
    cover_url: '',
    points: null,
    chapters: []
  };

  const baseUrl = url.split('?')[0];
  let currentPage = 1;
  let hasNextPage = true;

  // Envia cookies da sessão no HTTP para detectar capítulos comprados ('purchased') e pontos reais
  const storageState = await MechaConfigService.getConfig('playwright_session');
  const cookieHeader = buildCookieHeaderFromStorageState(storageState);

  // 1. Tenta buscar informações da série via requisições HTTP rápidas
  try {
    while (hasNextPage) {
      const pageUrl = `${baseUrl}?page=${currentPage}`;
      const response = await axios.get(pageUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept-Language': 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
          ...(cookieHeader ? { Cookie: cookieHeader } : {})
        },
        timeout: 10000
      });

      const $ = load(response.data);

      if (currentPage === 1) {
        const rawTitle = $('.p-bookInfo_title h1').text().trim() || 'Título Desconhecido';
        seriesInfo.title = rawTitle.replace(/\s*[【\(].*?[】\)]/g, '').trim();
        seriesInfo.cover_url = extractCoverUrl($);

        const pointsValue = $('.colorRed.txt16').first().text().trim();
        if (pointsValue) {
          seriesInfo.points = pointsValue;
        }
      }

      const pageChapters = parseChaptersFromPage($);
      if (pageChapters.length === 0) break;
      seriesInfo.chapters.push(...pageChapters);

      const nextBtn = $('.pagination .next_page');
      if (nextBtn.length && !nextBtn.hasClass('disabled')) {
        currentPage++;
      } else {
        hasNextPage = false;
      }
    }

    if (seriesInfo.title && seriesInfo.chapters.length > 0) {
      console.log(
        `⚡ [HTTP Scrape OK] ${seriesInfo.title}: ${seriesInfo.chapters.length} capítulos obtidos via HTTP.`
      );
      return seriesInfo;
    }
  } catch (httpError: any) {
    console.warn(
      '⚠️ [HTTP Scrape Fallback] Falha HTTP ao consultar série, usando Playwright como fallback:',
      httpError?.message || httpError
    );
    seriesInfo.title = '';
    seriesInfo.cover_url = '';
    seriesInfo.points = null;
    seriesInfo.chapters = [];
    currentPage = 1;
    hasNextPage = true;
  }

  // 2. Fallback Playwright se a requisição HTTP falhar
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: 'ja-JP' });
  const page = await context.newPage();

  try {
    while (hasNextPage) {
      const pageUrl = `${baseUrl}?page=${currentPage}`;
      console.log(`Lendo página via Playwright: ${pageUrl}`);
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });

      try {
        await page.waitForSelector('li.p-chapterList_item', { timeout: 10000 });
      } catch {
        console.warn(`Capítulos não carregaram na página ${currentPage}. Fim da lista.`);
        break;
      }

      const html = await page.content();
      const $ = load(html);

      if (currentPage === 1) {
        const rawTitle = $('.p-bookInfo_title h1').text().trim() || 'Título Desconhecido';
        seriesInfo.title = rawTitle.replace(/\s*[【\(].*?[】\)]/g, '').trim();
        seriesInfo.cover_url = extractCoverUrl($);

        const pointsValue = $('.colorRed.txt16').first().text().trim();
        if (pointsValue) {
          seriesInfo.points = pointsValue;
        }
      }

      const pageChapters = parseChaptersFromPage($);
      if (pageChapters.length === 0) break;
      seriesInfo.chapters.push(...pageChapters);

      const nextBtn = $('.pagination .next_page');
      if (nextBtn.length && !nextBtn.hasClass('disabled')) {
        currentPage++;
      } else {
        hasNextPage = false;
      }
    }
  } finally {
    await browser.close();
  }

  return seriesInfo;
}

export async function buyAndAccessChapter(page: any, chapterId: string) {
  const chapterUrl = `https://mechacomic.jp/chapters/${chapterId}`;
  console.log(`Navegando para: ${chapterUrl}`);
  await page.goto(chapterUrl, { waitUntil: 'domcontentloaded' });

  await new Promise((r) => setTimeout(r, 2000));
  console.log(`URL atual após navegação: ${page.url()}`);

  if (page.url().includes('viewer/index.html')) {
    console.log('✅ Redirecionado direto para o leitor!');
    return true;
  }

  const readBtn = await page.$('input[type="submit"][value="読む"]');
  if (readBtn) {
    await readBtn.click();
    return true;
  }

  const readFreeBtn = await page.$('input[type="submit"][value="無料で読む"]');
  if (readFreeBtn) {
    await readFreeBtn.click();
    return true;
  }

  const sessionConflictBtn = await page.$(
    'input[type="submit"][value="はい"], button:has-text("はい"), button:has-text("他デバイスの閲覧を終了して読む")'
  );
  if (sessionConflictBtn) {
    console.log('⚠️ Conflito de sessão detectado. Resolvendo...');
    await sessionConflictBtn.click();
    return true;
  }

  const freeChargeBtn = await page.$('button:has(img.c-icon-freeSerial)');
  if (freeChargeBtn) {
    await freeChargeBtn.click();
    return true;
  }

  const paidBtn = await page.$(
    'button:has-text("ptで購入する"), input[type="submit"][value*="ptで購入する"]'
  );
  if (paidBtn) {
    const isDisabled = await page.evaluate((el: HTMLButtonElement) => el.disabled, paidBtn);
    if (!isDisabled) {
      await paidBtn.click();
      return true;
    } else {
      console.warn('❌ Botão de comprar com pontos está desabilitado.');
    }
  }

  const genericRead = await page.$('a.c-btn-free, a.c-btn-buy, input.c-btn-read-end');
  if (genericRead) {
    await genericRead.click();
    return true;
  }

  console.warn('❌ Nenhum botão de ação válido foi encontrado na página.');
  return false;
}

export async function downloadAndProcessChapter(
  chapterId: string,
  _seriesName: string,
  _chapterTitle: string,
  _stitch: boolean
) {
  return withPlaywrightSessionLock(async () => {
    let cryptoKey: string | null = null;
    let jsonData: any = null;

    const browser = await chromium.launch({ headless: true });
    const contextOptions: any = { locale: 'ja-JP', ignoreHTTPSErrors: true };

    const storageState = await MechaConfigService.getConfig('playwright_session');
    if (storageState) {
      contextOptions.storageState = storageState;
    }
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();

    page.on('response', async (response) => {
      const url = response.url();
      try {
        if (url.includes('/viewer_cryptokey/')) {
          cryptoKey = await response.text();
          console.log('🔑 Chave criptográfica interceptada!');
        } else if (url.includes('/viewer_manifest/')) {
          try {
            const data = await response.json();
            if (data && data.cryptokey) {
              cryptoKey = data.cryptokey;
              console.log('🔑 Chave criptográfica extraída do Manifest!');
            }
          } catch {}
        } else if (url.includes('contents') && url.includes('.json')) {
          const data = await response.json();
          if (data.pages && data.images) {
            jsonData = data;
            jsonData.base_dir = url.substring(0, url.lastIndexOf('/') + 1);
            console.log('📄 JSON de imagens interceptado!');
          }
        }
      } catch {}
    });

    try {
      const success = await buyAndAccessChapter(page, chapterId);
      if (!success) {
        return { error: 'Falha na aquisição (Botão não encontrado ou sem pontos).' };
      }

      await page.waitForURL('**/viewer/index.html**', { timeout: 15000 });
      await new Promise((r) => setTimeout(r, 5000));
      await saveUpdatedStorageState(context);
    } catch {
      return { error: 'O leitor não carregou a tempo.' };
    } finally {
      await browser.close();
    }

    if (!jsonData || !cryptoKey) {
      return { error: 'Dados criptografados não interceptados.' };
    }

    return { jsonData, cryptoKey };
  });
}

export async function loginAndSaveSession(email: string, pass: string) {
  return withPlaywrightSessionLock(async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ locale: 'ja-JP', ignoreHTTPSErrors: true });
    const page = await context.newPage();

    try {
      await page.goto('https://mechacomic.jp/session/input', { waitUntil: 'domcontentloaded' });

      const emailField = page
        .locator('input[type="email"], input[name="email"], input[name="login_id"]')
        .first();
      if ((await emailField.count()) === 0) throw new Error('Campo de email não encontrado.');
      await emailField.fill(email);

      const passField = page.locator('input[type="password"], input[name="password"]').first();
      if ((await passField.count()) === 0) throw new Error('Campo de senha não encontrado.');
      await passField.fill(pass);

      const submitBtn = page
        .locator('#login_form input[type="submit"], input[name="commit"][value="ログイン"]')
        .first();
      if ((await submitBtn.count()) === 0) throw new Error('Botão de login não encontrado.');

      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}),
        submitBtn.click()
      ]);

      await page.waitForTimeout(2000);
      const url = page.url();

      if (url.includes('session') || url.includes('login')) {
        const errorMsg = await page
          .locator('.c-alert, .error, .p-login_error, .c-text-error, .p-passwordContent p')
          .innerText()
          .catch(() => null);
        throw new Error(errorMsg || 'Login falhou. Verifique as credenciais.');
      }

      const state = await context.storageState();
      await MechaConfigService.setConfig('playwright_session', state);
      return { success: true };
    } catch (e: any) {
      console.error('Erro no login automático do MechaComic:', e);
      return { error: e.message || 'Erro desconhecido ao tentar fazer login.' };
    } finally {
      await browser.close();
    }
  });
}

// Busca informações da conta MechaComic (HTTP rápido com cookies; fallback Playwright)
export async function getAccountInfo() {
  const storageState = await MechaConfigService.getConfig('playwright_session');
  if (!storageState) {
    return null;
  }

  // 1. Tentativa rápida via HTTP usando cookies salvos (evita abrir Chromium toda vez)
  const cookieHeader = buildCookieHeaderFromStorageState(storageState);
  if (cookieHeader) {
    try {
      const response = await axios.get('https://mechacomic.jp/account', {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept-Language': 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7',
          Cookie: cookieHeader
        },
        timeout: 10000
      });

      const finalUrl: string = response.request?.res?.responseUrl || '';
      if (finalUrl.includes('/session') || finalUrl.includes('/login')) {
        console.warn('⚠️ [getAccountInfo HTTP] Sessão expirou no MechaComic.');
        return null;
      }

      const $ = load(response.data);
      const pointsValue = $('.colorRed.txt16').first().text().trim() || '';
      const username = $('.p-pointBox_nickname_title').first().text().trim() || '';

      if (pointsValue || username) {
        return {
          points: pointsValue || '0',
          username: username || null
        };
      }
    } catch (httpErr: any) {
      console.warn(
        '⚠️ [getAccountInfo] Falha HTTP, tentando fallback via Playwright:',
        httpErr?.message || httpErr
      );
    }
  }

  // 2. Fallback Playwright
  return withPlaywrightSessionLock(async () => {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ locale: 'ja-JP', storageState });
    const page = await context.newPage();

    try {
      await page.goto('https://mechacomic.jp/account', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1000);

      const currentUrl = page.url();
      if (currentUrl.includes('/session') || currentUrl.includes('/login')) {
        console.warn('⚠️ [getAccountInfo] Sessão expirou ou foi encerrada no MechaComic.');
        return null;
      }

      const html = await page.content();
      const $ = load(html);

      const pointsValue = $('.colorRed.txt16').first().text().trim() || '';
      const username = $('.p-pointBox_nickname_title').first().text().trim() || '';

      if (!pointsValue && !username) {
        return null;
      }

      await saveUpdatedStorageState(context);

      return {
        points: pointsValue || '0',
        username: username || null
      };
    } catch (error) {
      console.error('Erro ao buscar conta MechaComic:', error);
      return null;
    } finally {
      await browser.close();
    }
  });
}

export async function getAccountPoints() {
  const accountInfo = await getAccountInfo();
  return accountInfo?.points ?? null;
}
