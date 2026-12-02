import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSeriesInfo } from '@/lib/mechacomic/engine';
import { GoogleDriveUploader } from '@/lib/mechacomic/drive';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { createMechaComicLog } from '@/lib/mechacomic/logger';
import {
  buildSafeChapterName,
  buildSafeSeriesName,
} from '@/lib/mechacomic/utils';

export async function POST(req: Request) {
  let userId: string | undefined;
  let seriesId = '';

  try {
    const session = await getServerSession(authOptions);
    if (!session?.user || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }
    userId = session.user.id;

    const body = await req.json();
    seriesId = body.seriesId;
    if (!seriesId) {
      return NextResponse.json({ error: 'seriesId é obrigatório' }, { status: 400 });
    }

    const series = await prisma.mecha_series.findUnique({
      where: { id: seriesId },
      include: { chapters: true }
    });

    if (!series) {
      await createMechaComicLog(userId, 'sync-error', {
        seriesId,
        reason: 'Série não encontrada',
      });
      return NextResponse.json({ error: 'Série não encontrada' }, { status: 404 });
    }

    await createMechaComicLog(userId, 'sync-start', {
      seriesId,
      seriesUrl: series.url,
    });

    // 1. Scraping MechaComic
    console.log(`[Sync] Iniciando scraping de ${series.url}`);
    const scrapedInfo = await getSeriesInfo(series.url);

    let newChaptersCount = 0;

    for (const ch of scrapedInfo.chapters) {
      const chapterUrl = `https://mechacomic.jp/chapters/${ch.id}`;

      const exists = await prisma.mecha_chapters.findFirst({
        where: { series_id: seriesId, chapter_url: chapterUrl }
      });
      if (!exists) {
        newChaptersCount++;
      }

      await prisma.mecha_chapters.upsert({
        where: { series_id_chapter_url: { series_id: seriesId, chapter_url: chapterUrl } },
        update: {
          status: ch.status,
          cost: ch.cost,
          chapter_title: ch.title,
          chapter_number: ch.number,
        },
        create: {
          series_id: seriesId,
          mecha_id: String(ch.id),
          chapter_url: chapterUrl,
          chapter_title: ch.title,
          chapter_number: ch.number,
          status: ch.status,
          cost: ch.cost,
        }
      });
    }

    // 2. Drive Scanner (não derruba o sync caso o Drive não esteja configurado)
    let matchesCount = 0;
    try {
      console.log(`[Sync] Iniciando scanner do Google Drive para série: ${series.title}`);
      const drive = await GoogleDriveUploader.create();
      const siteFolderName = 'mechacomic';
      const seriesSafeName = buildSafeSeriesName(series.title);

      const siteFolderId = await drive.findFolderByName(siteFolderName);

      if (siteFolderId) {
        const seriesFolderId = await drive.findFolderByName(seriesSafeName, siteFolderId);

        if (seriesFolderId) {
          const driveFolders = await drive.listFolders(seriesFolderId);
          const dbChapters = await prisma.mecha_chapters.findMany({
            where: { series_id: seriesId }
          });

          for (const chapter of dbChapters) {
            const chapterSafe = buildSafeChapterName(
              chapter.chapter_number,
              chapter.chapter_title
            );

            // Match exato (sem startsWith frouxo para evitar "1" casar com "10")
            const driveMatch = driveFolders.find((f) => {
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
                await prisma.mecha_downloads.create({
                  data: {
                    chapter_id: chapter.id,
                    user_id: userId,
                    status: 'completed',
                    drive_link: driveMatch.webViewLink,
                    stitch_mode: true
                  }
                });
                matchesCount++;
              } else if (existingDownload.status !== 'completed' || !existingDownload.drive_link) {
                await prisma.mecha_downloads.update({
                  where: { id: existingDownload.id },
                  data: {
                    status: 'completed',
                    drive_link: driveMatch.webViewLink,
                    updated_at: new Date(),
                  }
                });
                matchesCount++;
              }
            }
          }
          console.log(`[Sync] Drive finalizado. ${matchesCount} capítulo(s) vinculado(s).`);
        } else {
          console.warn(`[Sync] Pasta da série "${seriesSafeName}" não encontrada no Drive.`);
        }
      } else {
        console.warn(`[Sync] Pasta raiz "${siteFolderName}" não encontrada no Drive.`);
      }
    } catch (driveErr) {
      console.error(`[Sync] Erro no scanner do Drive para "${series.title}":`, driveErr);
    }

    await prisma.mecha_series.update({
      where: { id: seriesId },
      data: {
        updated_at: new Date(),
        ...(scrapedInfo.cover_url && !series.cover_url
          ? { cover_url: scrapedInfo.cover_url }
          : {}),
      }
    });

    const totalChaptersCount = await prisma.mecha_chapters.count({
      where: { series_id: seriesId }
    });

    await createMechaComicLog(userId, 'sync-success', {
      seriesId,
      newChapters: newChaptersCount,
      totalChapters: totalChaptersCount,
      driveMatches: matchesCount,
      points: scrapedInfo.points,
    });

    return NextResponse.json({
      success: true,
      points: scrapedInfo.points,
      newChapters: newChaptersCount,
      totalChapters: totalChaptersCount,
      driveMatches: matchesCount,
    });
  } catch (error: any) {
    console.error('Erro na sincronização:', error);
    if (userId) {
      await createMechaComicLog(userId, 'sync-error', {
        seriesId,
        error: error.message,
      });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
