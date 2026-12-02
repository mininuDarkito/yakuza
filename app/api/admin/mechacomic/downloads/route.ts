import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { createMechaComicLog } from '@/lib/mechacomic/logger';
import {
  enqueueChapterDownloads,
  triggerQueueProcessor,
} from '@/lib/mechacomic/download-queue';

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    triggerQueueProcessor().catch(console.error);

    const { searchParams } = new URL(req.url);
    const chapterId = searchParams.get('chapterId');

    if (chapterId) {
      const downloads = await prisma.mecha_downloads.findMany({
        where: { chapter_id: chapterId },
        orderBy: { created_at: 'desc' },
        include: {
          chapter: {
            select: {
              id: true,
              chapter_number: true,
              chapter_title: true,
              chapter_url: true,
            },
          },
        },
      });
      return NextResponse.json(downloads);
    }

    const downloads = await prisma.mecha_downloads.findMany({
      take: 50,
      orderBy: { created_at: 'desc' },
      include: {
        chapter: { include: { series: true } },
        user: {
          select: {
            id: true,
            discord_id: true,
            discord_username: true,
            discord_avatar: true,
          },
        },
      },
    });
    return NextResponse.json(downloads);
  } catch (error: any) {
    console.error('Erro ao listar downloads:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  let userId = '';
  let chapterIds: string[] = [];
  let stitchMode = true;

  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || session.user.role !== 'admin') {
      return NextResponse.json(
        { error: 'Acesso restrito a administradores.' },
        { status: 401 },
      );
    }
    userId = session.user.id;

    const body = await req.json();
    chapterIds = Array.isArray(body.chapterIds) ? body.chapterIds : [];
    stitchMode = body.stitchMode ?? true;
    const autoNotifyDiscord = Boolean(body.autoNotifyDiscord);

    if (!chapterIds.length) {
      return NextResponse.json(
        { error: 'chapterIds são obrigatórios' },
        { status: 400 },
      );
    }

    const downloads = await enqueueChapterDownloads({
      chapterIds,
      userId,
      stitchMode,
      autoNotifyDiscord,
    });

    await createMechaComicLog(userId, 'download-api-created', {
      chapterIds,
      stitchMode,
      autoNotifyDiscord,
      downloadIds: downloads.map((download) => download.id),
      totalQueued: downloads.length,
    });

    return NextResponse.json({
      success: true,
      message: `${downloads.length} capítulo(s) adicionado(s) à fila de downloads!`,
      downloads,
    });
  } catch (error: any) {
    console.error('Erro ao iniciar download:', error);
    if (userId) {
      await createMechaComicLog(userId, 'download-api-error', {
        chapterIds,
        stitchMode,
        error: error.message,
      });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
