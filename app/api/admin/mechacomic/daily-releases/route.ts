import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { getBrazilTodayInfo } from '@/lib/mechacomic/utils';

// GET /api/admin/mechacomic/daily-releases
// Retorna capítulos de séries que foram sincronizadas automaticamente hoje (fuso BRT)
export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const { startOfDayUTC } = getBrazilTodayInfo();

    const syncedSeriesToday = await prisma.mecha_series.findMany({
      where: {
        last_auto_sync: {
          gte: startOfDayUTC
        }
      },
      select: { id: true, title: true, cover_url: true, grupo_ids: true }
    });

    if (syncedSeriesToday.length === 0) {
      return NextResponse.json({ chapters: [] });
    }

    const seriesIds = syncedSeriesToday.map((s) => s.id);
    const seriesMap = Object.fromEntries(syncedSeriesToday.map((s) => [s.id, s]));

    const chapters = await prisma.mecha_chapters.findMany({
      where: {
        series_id: { in: seriesIds },
        created_at: { gte: startOfDayUTC }
      },
      include: {
        downloads: {
          orderBy: { created_at: 'desc' },
          take: 1
        }
      },
      orderBy: { created_at: 'desc' }
    });

    const chaptersWithSeries = chapters.map((ch) => ({
      ...ch,
      series: seriesMap[ch.series_id]
    }));

    return NextResponse.json({ chapters: chaptersWithSeries });
  } catch (error: any) {
    console.error('[DailyReleases] Erro:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
