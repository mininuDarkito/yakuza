import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { createMechaComicLog } from '@/lib/mechacomic/logger';
import { extractChapterNumericValue } from '@/lib/mechacomic/utils';

export async function POST(req: Request) {
  let userId: string | undefined;

  try {
    const session = await getServerSession(authOptions);
    if (!session?.user || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Acesso negado' }, { status: 401 });
    }
    userId = session.user.id;

    const { seriesId, chapterNumber } = await req.json();

    if (!seriesId || !chapterNumber) {
      return NextResponse.json(
        { error: 'Série e número do capítulo são obrigatórios' },
        { status: 400 }
      );
    }

    const targetNum = extractChapterNumericValue(String(chapterNumber));
    if (targetNum === null) {
      return NextResponse.json(
        { error: 'Número de capítulo inválido' },
        { status: 400 }
      );
    }

    const chapters = await prisma.mecha_chapters.findMany({
      where: { series_id: seriesId }
    });

    const matchedChapter = chapters.find((ch) => {
      const chNum = extractChapterNumericValue(ch.chapter_number);
      return chNum !== null && chNum === targetNum;
    });

    if (!matchedChapter) {
      await createMechaComicLog(userId, 'quick-download-not-found', {
        seriesId,
        chapterNumber,
      });

      return NextResponse.json(
        {
          error: `Capítulo ${chapterNumber} não encontrado no banco. Clique no card e atualize a série.`
        },
        { status: 404 }
      );
    }

    await createMechaComicLog(userId, 'quick-download-found', {
      seriesId,
      chapterNumber,
      chapterId: matchedChapter.id,
    });

    return NextResponse.json({ success: true, chapterId: matchedChapter.id });
  } catch (error: any) {
    console.error('Erro na busca rápida de capítulo:', error);
    if (userId) {
      await createMechaComicLog(userId, 'quick-download-exception', {
        error: error.message,
      });
    }
    return NextResponse.json({ error: 'Erro interno no servidor' }, { status: 500 });
  }
}
