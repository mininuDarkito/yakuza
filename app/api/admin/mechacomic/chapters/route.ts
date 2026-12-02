import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { extractChapterNumericValue } from '@/lib/mechacomic/utils';

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const seriesId = searchParams.get('seriesId');
    const pageParam = searchParams.get('page');
    const rawPage = pageParam ? Number.parseInt(pageParam, 10) : null;
    const page = rawPage && rawPage > 0 ? rawPage : null;
    const rawLimit = searchParams.get('limit')
      ? Number.parseInt(searchParams.get('limit')!, 10)
      : page
        ? 20
        : 1000;
    const limit = rawLimit > 0 && rawLimit <= 1000 ? rawLimit : 20;

    if (!seriesId) {
      return NextResponse.json({ error: 'seriesId é obrigatório' }, { status: 400 });
    }

    const [series, allChapters] = await Promise.all([
      prisma.mecha_series.findUnique({
        where: { id: seriesId },
        select: { id: true, title: true, url: true, cover_url: true, grupo_ids: true }
      }),
      prisma.mecha_chapters.findMany({
        where: { series_id: seriesId },
        include: {
          downloads: {
            orderBy: { created_at: 'desc' },
            take: 1
          },
          series: {
            select: { id: true, title: true, cover_url: true, grupo_ids: true }
          }
        }
      })
    ]);

    if (!series) {
      return NextResponse.json({ error: 'Série não encontrada' }, { status: 404 });
    }

    // Ordenação numérica decrescente (capítulos mais recentes primeiro)
    allChapters.sort((a, b) => {
      const numA = extractChapterNumericValue(a.chapter_number);
      const numB = extractChapterNumericValue(b.chapter_number);
      if (numA !== null && numB !== null && numA !== numB) {
        return numB - numA;
      }
      if (numA !== null && numB === null) return -1;
      if (numA === null && numB !== null) return 1;
      return (b.created_at?.getTime() || 0) - (a.created_at?.getTime() || 0);
    });

    const total = allChapters.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const currentPage = page ? Math.min(page, totalPages) : 1;
    const skip = page ? (currentPage - 1) * limit : 0;
    const chapters = allChapters.slice(skip, skip + limit);

    return NextResponse.json({
      series,
      chapters,
      total,
      page: currentPage,
      limit,
      totalPages
    });
  } catch (error: any) {
    console.error('Erro ao listar capítulos MechaComic:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
