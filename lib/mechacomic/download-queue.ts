import { prisma } from '@/lib/db';
import {
  downloadAndProcessChapter,
  CryptoProcessor,
  getAccountInfo,
} from '@/lib/mechacomic/engine';
import { processAndStitchImages } from '@/lib/mechacomic/image-processor';
import { GoogleDriveUploader } from '@/lib/mechacomic/drive';
import { createMechaComicLog } from '@/lib/mechacomic/logger';
import { sendMechaComicLog } from '@/lib/discord-logger';
import { MechaConfigService } from '@/lib/mechacomic/config-service';
import { sendChapterToDiscordGroups } from '@/lib/mechacomic/discord-notifier';
import {
  buildFullChapterName,
  buildSafeChapterName,
  buildSafeSeriesName,
  formatDiscordAvatarUrl,
} from '@/lib/mechacomic/utils';
import fs from 'fs';
import path from 'path';
import os from 'os';
const archiver = require('archiver');

export const AUTO_PIPELINE_CONFIG_KEY = 'auto_pipeline';
const AUTO_NOTIFY_PENDING_KEY = 'auto_notify_pending_downloads';

export interface AutoPipelineConfig {
  enabled: boolean;
  stitchMode: boolean;
  disabledSeriesIds: string[];
  updatedAt?: string;
}

const MAX_CONCURRENT_DOWNLOADS = 3;
const IMAGE_DOWNLOAD_CONCURRENCY = 8;
let isProcessingQueue = false;

// Cache em memória + persistência em mecha_config para sobreviver a reinícios do servidor
const autoNotifyDownloadIds = new Set<string>();
let autoNotifyLoaded = false;

export async function getAutoPipelineConfig(): Promise<AutoPipelineConfig> {
  const saved = await MechaConfigService.getConfig(AUTO_PIPELINE_CONFIG_KEY);
  return {
    enabled: Boolean(saved?.enabled),
    stitchMode: saved?.stitchMode !== false,
    disabledSeriesIds: Array.isArray(saved?.disabledSeriesIds)
      ? saved.disabledSeriesIds.filter((id: unknown): id is string => typeof id === 'string')
      : [],
    updatedAt: saved?.updatedAt,
  };
}

export async function setAutoPipelineConfig(
  partial: Partial<AutoPipelineConfig>
): Promise<AutoPipelineConfig> {
  const current = await getAutoPipelineConfig();
  const next: AutoPipelineConfig = {
    enabled: partial.enabled ?? current.enabled,
    stitchMode: partial.stitchMode ?? current.stitchMode,
    disabledSeriesIds:
      partial.disabledSeriesIds !== undefined
        ? Array.from(new Set(partial.disabledSeriesIds))
        : current.disabledSeriesIds,
    updatedAt: new Date().toISOString(),
  };
  await MechaConfigService.setConfig(AUTO_PIPELINE_CONFIG_KEY, next);
  return next;
}

export async function setSeriesAutoMode(
  seriesId: string,
  enabled: boolean
): Promise<AutoPipelineConfig> {
  const current = await getAutoPipelineConfig();
  const nextDisabled = new Set(current.disabledSeriesIds);
  if (enabled) {
    nextDisabled.delete(seriesId);
  } else {
    nextDisabled.add(seriesId);
  }
  return setAutoPipelineConfig({
    disabledSeriesIds: Array.from(nextDisabled),
  });
}

async function ensureAutoNotifyLoaded() {
  if (autoNotifyLoaded) return;
  autoNotifyLoaded = true;
  const saved = await MechaConfigService.getConfig(AUTO_NOTIFY_PENDING_KEY);
  if (Array.isArray(saved)) {
    for (const id of saved) {
      if (typeof id === 'string') autoNotifyDownloadIds.add(id);
    }
  }
}

async function persistAutoNotifySet() {
  try {
    await MechaConfigService.setConfig(
      AUTO_NOTIFY_PENDING_KEY,
      Array.from(autoNotifyDownloadIds)
    );
  } catch (e) {
    console.error('Erro ao persistir auto_notify_pending_downloads:', e);
  }
}

async function markDownloadForAutoNotify(downloadIds: string[]) {
  if (downloadIds.length === 0) return;
  await ensureAutoNotifyLoaded();
  for (const id of downloadIds) {
    autoNotifyDownloadIds.add(id);
  }
  await persistAutoNotifySet();
}

async function consumeAutoNotifyFlag(downloadId: string): Promise<boolean> {
  await ensureAutoNotifyLoaded();
  if (!autoNotifyDownloadIds.has(downloadId)) return false;
  autoNotifyDownloadIds.delete(downloadId);
  await persistAutoNotifySet();
  return true;
}

export async function enqueueChapterDownloads(options: {
  chapterIds: string[];
  userId: string;
  stitchMode?: boolean;
  autoNotifyDiscord?: boolean;
  skipExistingActiveOrCompleted?: boolean;
}) {
  const {
    chapterIds,
    userId,
    stitchMode = true,
    autoNotifyDiscord = false,
    skipExistingActiveOrCompleted = false,
  } = options;

  const downloads = [];

  for (const chapterId of chapterIds) {
    if (skipExistingActiveOrCompleted) {
      const existing = await prisma.mecha_downloads.findFirst({
        where: {
          chapter_id: chapterId,
          status: { in: ['pending', 'processing', 'completed'] },
        },
        select: { id: true },
      });
      if (existing) continue;
    }

    const download = await prisma.mecha_downloads.create({
      data: {
        chapter_id: chapterId,
        user_id: userId,
        stitch_mode: stitchMode,
        status: 'pending',
      },
    });
    downloads.push(download);
  }

  if (autoNotifyDiscord && downloads.length > 0) {
    await markDownloadForAutoNotify(downloads.map((d) => d.id));
  }

  if (downloads.length > 0) {
    triggerQueueProcessor().catch(console.error);
  }

  return downloads;
}

export async function triggerQueueProcessor() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  try {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    await prisma.mecha_downloads.updateMany({
      where: {
        status: 'processing',
        updated_at: { lt: tenMinutesAgo },
      },
      data: {
        status: 'failed',
        error:
          'Download interrompido por tempo limite de processamento ou reinício do servidor.',
        updated_at: new Date(),
      },
    });

    while (true) {
      const activeCount = await prisma.mecha_downloads.count({
        where: { status: 'processing' },
      });

      if (activeCount >= MAX_CONCURRENT_DOWNLOADS) {
        break;
      }

      const nextDownload = await prisma.mecha_downloads.findFirst({
        where: { status: 'pending' },
        orderBy: { created_at: 'asc' },
      });

      if (!nextDownload) {
        break;
      }

      await prisma.mecha_downloads.update({
        where: { id: nextDownload.id },
        data: { status: 'processing', updated_at: new Date() },
      });

      processDownload(
        nextDownload.id,
        nextDownload.chapter_id,
        nextDownload.stitch_mode,
        nextDownload.user_id,
      ).catch((err) => {
        console.error('Erro na execução da fila:', err);
      });

      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (error) {
    console.error('Erro no gerenciador da fila de downloads:', error);
  } finally {
    isProcessingQueue = false;
  }
}

async function processDownload(
  downloadId: string,
  chapterId: string,
  stitchMode: boolean,
  userId: string,
) {
  let chapter: any = null;
  let fullChapterName = 'Desconhecido';
  let accountInfo: any = null;
  let userRecord: any = null;
  let driveLink: string | null = null;
  let tempDir: string | null = null;

  try {
    await createMechaComicLog(userId, 'download-processing', {
      downloadId,
      chapterId,
      stitchMode,
    });

    chapter = await prisma.mecha_chapters.findUnique({
      where: { id: chapterId },
      include: { series: true },
    });

    if (!chapter) throw new Error('Capítulo não encontrado');

    // 1. Scrape via Playwright (serializado por mutex interno para evitar conflito de sessão)
    const result = (await downloadAndProcessChapter(
      chapter.mecha_id,
      chapter.series.title,
      chapter.chapter_title || chapter.chapter_number || 'Capítulo',
      stitchMode,
    )) as any;

    if (result.error || !result.jsonData || !result.cryptoKey) {
      throw new Error(
        result.error || 'Erro ao obter JSON ou Chave Criptográfica',
      );
    }

    const jsonData = result.jsonData;
    const cryptoKey = result.cryptoKey;

    // 2. Baixar imagens e decriptar com concorrência controlada e retry
    const pages = jsonData.pages || [];
    const imageBuffers: Buffer[] = [];

    for (let i = 0; i < pages.length; i += IMAGE_DOWNLOAD_CONCURRENCY) {
      const chunk = pages.slice(i, i + IMAGE_DOWNLOAD_CONCURRENCY);
      const chunkResults = await Promise.all(
        chunk.map(async (pageInfo: any) => {
          const imgKey = pageInfo.image;
          if (!imgKey) return null;

          const imgOpts = jsonData.images[imgKey] || [];
          const opt = imgOpts.find((o: any) => o.format === 'webp') || imgOpts[0];
          if (!opt?.src) return null;
          const imgUrl = jsonData.base_dir + opt.src;

          try {
            const encData = await fetchImageWithRetry(imgUrl);
            return CryptoProcessor.decryptMechaComic(encData, cryptoKey);
          } catch (e: any) {
            console.error(
              `Falha persistente ao baixar imagem ${imgUrl} após todas as tentativas:`,
              e,
            );
            throw new Error(`Falha ao baixar a página do mangá: ${e.message}`);
          }
        }),
      );

      for (const res of chunkResults) {
        if (res !== null) {
          imageBuffers.push(res);
        }
      }
    }

    if (imageBuffers.length === 0) {
      throw new Error('Nenhuma imagem baixada com sucesso.');
    }

    // 3. Processar imagens (Stitch ou apenas JPG)
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `mecha_${downloadId}_`));
    const prefix = `${chapter.series.title.replace(/[^a-z0-9]/gi, '_')}_${chapter.chapter_number || 'Cap'}`;

    const savedFiles = await processAndStitchImages(
      imageBuffers,
      prefix,
      tempDir,
      stitchMode,
    );

    const site = 'mechacomic';
    const seriesSafe = buildSafeSeriesName(chapter.series.title);
    fullChapterName = buildFullChapterName(
      chapter.chapter_number,
      chapter.chapter_title,
    );
    const chapterFolderName = buildSafeChapterName(
      chapter.chapter_number,
      chapter.chapter_title,
    );

    // 4. Backup ZIP local opcional (somente quando MECHA_SAVE_PATH estiver configurado)
    const baseSavePath = process.env.MECHA_SAVE_PATH?.trim();
    if (baseSavePath) {
      const localFolder = path.join(baseSavePath, site, seriesSafe);
      fs.mkdirSync(localFolder, { recursive: true });

      const zipFilePath = path.join(
        localFolder,
        `${chapterFolderName}-${chapter.id}.zip`,
      );
      const output = fs.createWriteStream(zipFilePath);
      const archive = new archiver.ZipArchive({ zlib: { level: 9 } });

      await new Promise<void>((resolve, reject) => {
        output.on('close', resolve);
        output.on('error', reject);
        archive.on('error', reject);
        archive.pipe(output);
        for (const file of savedFiles) {
          archive.file(file, { name: path.basename(file) });
        }
        archive.finalize();
      });
    }

    // 5. Upload para Google Drive
    const drive = await GoogleDriveUploader.create();
    driveLink = await drive.uploadChapterImages(
      savedFiles,
      site,
      seriesSafe,
      chapterFolderName,
    );

    // 6. Atualizar status final
    await prisma.mecha_downloads.update({
      where: { id: downloadId },
      data: { status: 'completed', drive_link: driveLink, updated_at: new Date() },
    });

    accountInfo = await getAccountInfo();
    userRecord = await prisma.users.findUnique({
      where: { id: userId },
      select: { id: true, discord_id: true, discord_username: true, discord_avatar: true },
    });

    const profileIconUrl = formatDiscordAvatarUrl(
      userRecord?.discord_id,
      userRecord?.discord_avatar,
    );

    await createMechaComicLog(userId, 'download-completed', {
      downloadId,
      chapterId,
      driveLink,
      series: {
        id: chapter.series.id,
        title: chapter.series.title,
        thumbnail: chapter.series.cover_url,
      },
      chapter: {
        title: chapter.chapter_title || null,
        number: chapter.chapter_number || null,
        fullTitle: fullChapterName,
        cost: chapter.cost || null,
      },
      mechaAccount: {
        username: accountInfo?.username || null,
        currentPoints: accountInfo?.points || null,
      },
      user: {
        id: userId,
        discordUsername: userRecord?.discord_username || null,
        profileIcon: profileIconUrl,
      },
      downloadedAt: new Date().toISOString(),
    });

    await sendMechaComicLog({
      userId,
      seriesTitle: chapter.series.title,
      seriesThumbnail: chapter.series.cover_url,
      chapterNumber: chapter.chapter_number || null,
      chapterTitle: chapter.chapter_title || null,
      chapterFullTitle: fullChapterName,
      cost: chapter.cost || null,
      driveLink,
      mechaAccountUsername: accountInfo?.username || null,
      mechaPoints: accountInfo?.points || null,
      downloadedAt: new Date().toISOString(),
      discordUsername: userRecord?.discord_username || null,
      profileIcon: profileIconUrl,
      status: 'completed',
    });

    // 7. Envio automático para os grupos vinculados no Discord (quando originado do Modo Automático)
    const shouldAutoNotify = await consumeAutoNotifyFlag(downloadId);
    if (shouldAutoNotify && driveLink) {
      try {
        const groupIds: string[] = Array.isArray(chapter.series.grupo_ids)
          ? chapter.series.grupo_ids
          : [];

        if (groupIds.length === 0) {
          await createMechaComicLog(userId, 'auto-discord-skipped', {
            downloadId,
            chapterId,
            seriesTitle: chapter.series.title,
            chapterFullTitle: fullChapterName,
            reason: 'Série sem grupos vinculados.',
          });
        } else {
          const notifyResult = await sendChapterToDiscordGroups({
            seriesId: chapter.series.id,
            seriesTitle: chapter.series.title,
            coverUrl: chapter.series.cover_url,
            chapterFullTitle: fullChapterName,
            driveLink,
            groupIds,
          });

          if (notifyResult.sentGroups.length > 0) {
            await createMechaComicLog(userId, 'auto-discord-sent', {
              downloadId,
              chapterId,
              seriesTitle: chapter.series.title,
              chapterFullTitle: fullChapterName,
              driveLink,
              sentGroups: notifyResult.sentGroups,
              errors: notifyResult.errors,
            });
          } else {
            await createMechaComicLog(userId, 'auto-discord-error', {
              downloadId,
              chapterId,
              seriesTitle: chapter.series.title,
              chapterFullTitle: fullChapterName,
              error: notifyResult.errorMessage || notifyResult.errors.join(', '),
            });
          }
        }
      } catch (notifyErr: any) {
        console.error(
          `[AutoNotify] Erro ao enviar capítulo ${chapterId} para os grupos no Discord:`,
          notifyErr,
        );
        await createMechaComicLog(userId, 'auto-discord-error', {
          downloadId,
          chapterId,
          seriesTitle: chapter.series.title,
          chapterFullTitle: fullChapterName,
          error: notifyErr?.message || String(notifyErr),
        });
      }
    }
  } catch (e: any) {
    // Limpa flag pendente se o download falhar
    await consumeAutoNotifyFlag(downloadId).catch(() => {});

    console.error(`Erro no download ${downloadId}:`, e);
    await prisma.mecha_downloads.update({
      where: { id: downloadId },
      data: { status: 'failed', error: e.message, updated_at: new Date() },
    });
    await createMechaComicLog(userId, 'download-failed', {
      downloadId,
      chapterId,
      error: e.message,
    });
    await sendMechaComicLog({
      userId,
      seriesTitle: chapter?.series?.title || 'Desconhecido',
      seriesThumbnail: chapter?.series?.cover_url || null,
      chapterNumber: chapter?.chapter_number || null,
      chapterTitle: chapter?.chapter_title || null,
      chapterFullTitle: fullChapterName,
      cost: chapter?.cost || null,
      driveLink: driveLink || null,
      mechaAccountUsername: accountInfo?.username || null,
      mechaPoints: accountInfo?.points || null,
      downloadedAt: new Date().toISOString(),
      discordUsername: userRecord?.discord_username || null,
      profileIcon: formatDiscordAvatarUrl(
        userRecord?.discord_id,
        userRecord?.discord_avatar,
      ),
      status: 'failed',
      errorMessage: e.message,
    });
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.error(`Erro ao limpar diretório temporário ${tempDir}:`, cleanupErr);
      }
    }
    triggerQueueProcessor().catch(console.error);
  }
}

async function fetchImageWithRetry(
  imgUrl: string,
  maxRetries = 4,
  delayMs = 1500,
): Promise<Buffer> {
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);

      const resp = await fetch(imgUrl, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (!resp.ok) {
        throw new Error(`Status ${resp.status} ${resp.statusText}`);
      }

      const arrayBuf = await resp.arrayBuffer();
      return Buffer.from(arrayBuf);
    } catch (error: any) {
      if (attempt >= maxRetries) {
        console.error(
          `[Fetch Failed] Falha persistente após ${attempt} tentativas para ${imgUrl}:`,
          error,
        );
        throw error;
      }
      const backoffDelay = delayMs * Math.pow(2, attempt - 1) + Math.random() * 500;
      console.warn(
        `[Fetch Retry] Tentativa ${attempt} falhou para ${imgUrl}. Retentando em ${Math.round(backoffDelay)}ms. Erro: ${error.message || error}`,
      );
      await new Promise((resolve) => setTimeout(resolve, backoffDelay));
    }
  }
}
