import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSetting } from '@/lib/settings';
import { getSeriesInfo } from '@/lib/mechacomic/engine';
import { GoogleDriveUploader } from '@/lib/mechacomic/drive';
import { createMechaComicLog } from '@/lib/mechacomic/logger';
import {
  enqueueChapterDownloads,
  getAutoPipelineConfig,
} from '@/lib/mechacomic/download-queue';
import {
  buildSafeChapterName,
  buildSafeSeriesName,
  getBrazilTodayInfo,
} from '@/lib/mechacomic/utils';

// POST /api/cron/mechacomic
// Chamado internamente pelo node-cron todo dia às 15:00 UTC (12:00 BRT / 00:00 JST)
// Protegido pelo header x-cron-secret
export async function POST(req: Request) {
  try {
    const secret = req.headers.get('x-cron-secret');
    const cronSecret = await getSetting('CRON_SECRET');
    if (!secret || !cronSecret || secret !== cronSecret) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const { dateStr, dayOfWeek: todayDayOfWeek } = getBrazilTodayInfo();
    console.log(`[CronSync] Iniciando sync automático. Data BRT: ${dateStr} (dia ${todayDayOfWeek})`);

    const seriesToSync = await prisma.mecha_series.findMany({
      where: {
        schedule_days: {
          has: todayDayOfWeek
        }
      }
    });

    if (seriesToSync.length === 0) {
      console.log('[CronSync] Nenhuma série agendada para hoje.');
      return NextResponse.json({
        message: 'Nenhuma série agendada para hoje.',
        synced: 0,
        newChapters: [],
        autoQueuedDownloads: 0,
      });
    }

    console.log(`[CronSync] ${seriesToSync.length} série(s) para sincronizar.`);

    const adminUser = await prisma.users.findFirst({
      where: { role: 'admin' },
      select: { id: true }
    });

    const allNewChapters: any[] = [];
    const results: any[] = [];

    for (const series of seriesToSync) {
      try {
        console.log(`[CronSync] Sincronizando: ${series.title}`);

        // --- Scraping MechaComic ---
        const scrapedInfo = await getSeriesInfo(series.url);
        let newChaptersCount = 0;
        const newChaptersForSeries: any[] = [];

        for (const ch of scrapedInfo.chapters) {
          const chapterUrl = `https://mechacomic.jp/chapters/${ch.id}`;

          const exists = await prisma.mecha_chapters.findFirst({
            where: { series_id: series.id, chapter_url: chapterUrl }
          });

          if (!exists) {
            newChaptersCount++;
            const created = await prisma.mecha_chapters.create({
              data: {
                series_id: series.id,
                mecha_id: String(ch.id),
                chapter_url: chapterUrl,
                chapter_title: ch.title,
                chapter_number: ch.number,
                status: ch.status,
                cost: ch.cost,
              }
            });
            newChaptersForSeries.push({ ...created, series });
          } else {
            await prisma.mecha_chapters.update({
              where: { id: exists.id },
              data: {
                status: ch.status,
                cost: ch.cost,
                chapter_title: ch.title,
                chapter_number: ch.number
              }
            });
          }
        }

        // --- Drive Scanner ---
        try {
          const drive = await GoogleDriveUploader.create();
          const siteFolderName = 'mechacomic';
          const seriesSafeName = buildSafeSeriesName(series.title);

          const siteFolderId = await drive.findFolderByName(siteFolderName);
          if (siteFolderId) {
            const seriesFolderId = await drive.findFolderByName(seriesSafeName, siteFolderId);
            if (seriesFolderId) {
              const driveFolders = await drive.listFolders(seriesFolderId);
              const dbChapters = await prisma.mecha_chapters.findMany({
                where: { series_id: series.id }
              });

              for (const chapter of dbChapters) {
                const chapterSafe = buildSafeChapterName(
                  chapter.chapter_number,
                  chapter.chapter_title
                );

                const driveMatch = driveFolders.find((f: any) => {
                  const name = (f.name || '').trim();
                  return (
                    name === chapterSafe ||
                    name === `${chapterSafe}-${chapter.id}` ||
                    name === `${chapterSafe} (${chapter.id})`
                  );
                });

                if (driveMatch) {
                  const existingDownload = await prisma.mecha_downloads.findFirst({
                    where: { chapter_id: chapter.id },
                    orderBy: { created_at: 'desc' }
                  });

                  if (!existingDownload) {
                    if (adminUser) {
                      await prisma.mecha_downloads.create({
                        data: {
                          chapter_id: chapter.id,
                          user_id: adminUser.id,
                          status: 'completed',
                          drive_link: driveMatch.webViewLink,
                          stitch_mode: true
                        }
                      });
                    }
                  } else if (existingDownload.status !== 'completed' || !existingDownload.drive_link) {
                    await prisma.mecha_downloads.update({
                      where: { id: existingDownload.id },
                      data: {
                        status: 'completed',
                        drive_link: driveMatch.webViewLink,
                        updated_at: new Date(),
                      }
                    });
                  }
                }
              }
            }
          }
        } catch (driveErr) {
          console.error(`[CronSync] Erro no Drive para ${series.title}:`, driveErr);
        }

        await prisma.mecha_series.update({
          where: { id: series.id },
          data: { last_auto_sync: new Date(), updated_at: new Date() }
        });

        allNewChapters.push(...newChaptersForSeries);
        results.push({ seriesId: series.id, title: series.title, newChapters: newChaptersCount });
        console.log(`[CronSync] ${series.title}: ${newChaptersCount} capítulo(s) novo(s).`);
      } catch (seriesErr: any) {
        console.error(`[CronSync] Erro ao sincronizar "${series.title}":`, seriesErr);
        results.push({ seriesId: series.id, title: series.title, error: seriesErr.message });
      }
    }

    // --- Pipeline Automático: Download + Envio para Discord dos Grupos ---
    const autoConfig = await getAutoPipelineConfig();
    let autoQueuedDownloads = 0;
    let skippedManualChapters = 0;

    if (autoConfig.enabled && allNewChapters.length > 0) {
      if (!adminUser) {
        console.warn('[CronSync] Modo automático ativo, mas nenhum usuário admin encontrado para registrar os downloads.');
      } else {
        const disabledSeriesSet = new Set(autoConfig.disabledSeriesIds);
        const eligibleChapters = allNewChapters.filter(
          (c) => !disabledSeriesSet.has(c.series_id)
        );
        skippedManualChapters = allNewChapters.length - eligibleChapters.length;

        if (eligibleChapters.length > 0) {
          const chapterIds = eligibleChapters.map((c) => c.id);
          const queued = await enqueueChapterDownloads({
            chapterIds,
            userId: adminUser.id,
            stitchMode: autoConfig.stitchMode,
            autoNotifyDiscord: true,
            skipExistingActiveOrCompleted: true,
          });
          autoQueuedDownloads = queued.length;

          console.log(
            `[CronSync] Modo Automático ativo: ${autoQueuedDownloads} capítulo(s) enfileirado(s) (${skippedManualChapters} ignorado(s) por série em modo manual).`
          );

          await createMechaComicLog(adminUser.id, 'cron-auto-queued', {
            dateBRT: dateStr,
            totalNewChapters: allNewChapters.length,
            queuedCount: autoQueuedDownloads,
            skippedManualChapters,
            stitchMode: autoConfig.stitchMode,
            downloadIds: queued.map((d) => d.id),
          });
        } else if (skippedManualChapters > 0) {
          console.log(
            `[CronSync] Modo Automático ativo, mas todos os ${skippedManualChapters} capítulo(s) novos são de séries em modo manual.`
          );
          await createMechaComicLog(adminUser.id, 'cron-auto-skipped-manual', {
            dateBRT: dateStr,
            skippedManualChapters,
          });
        }
      }
    }

    console.log('[CronSync] Sincronização automática concluída.', results);
    return NextResponse.json({
      message: 'Sincronização automática concluída.',
      synced: seriesToSync.length,
      results,
      newChapters: allNewChapters,
      autoPipelineEnabled: autoConfig.enabled,
      autoQueuedDownloads,
      skippedManualChapters,
    });
  } catch (error: any) {
    console.error('[CronSync] Erro geral:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// GET para debug manual — retorna quais séries seriam sincronizadas hoje
export async function GET(req: Request) {
  try {
    const secret = req.headers.get('x-cron-secret');
    const cronSecret = await getSetting('CRON_SECRET');
    if (!secret || !cronSecret || secret !== cronSecret) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const { dateStr, dayOfWeek: todayDayOfWeek } = getBrazilTodayInfo();
    const autoConfig = await getAutoPipelineConfig();

    const seriesToSync = await prisma.mecha_series.findMany({
      where: { schedule_days: { has: todayDayOfWeek } },
      select: { id: true, title: true, schedule_days: true, last_auto_sync: true }
    });

    return NextResponse.json({
      today: todayDayOfWeek,
      todayBRT: dateStr,
      autoPipeline: autoConfig,
      scheduledCount: seriesToSync.length,
      series: seriesToSync
    });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
