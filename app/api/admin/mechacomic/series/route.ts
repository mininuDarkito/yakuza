import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { getSeriesInfo } from '@/lib/mechacomic/engine';
import { MechaConfigService } from '@/lib/mechacomic/config-service';
import { createMechaComicLog } from '@/lib/mechacomic/logger';
import { setSeriesAutoMode } from '@/lib/mechacomic/download-queue';
import { isValidMechaComicUrl, normalizeMechaComicUrl } from '@/lib/mechacomic/utils';

const repairingSeriesIds = new Set<string>();

async function requireAdmin() {
  const session = await getServerSession(authOptions);
  if (!session?.user || session.user.role !== 'admin') {
    return null;
  }
  return session;
}

export async function GET() {
  try {
    const session = await requireAdmin();
    if (!session) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const series = await prisma.mecha_series.findMany({
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        url: true,
        title: true,
        cover_url: true,
        schedule_days: true,
        grupo_ids: true,
        last_auto_sync: true,
        created_at: true,
        updated_at: true,
        _count: {
          select: { chapters: true, subscriptions: true }
        }
      }
    });

    // Auto-repara capas ausentes em segundo plano sem duplicar execuções simultâneas
    const itemsNeedingRepair = series.filter(
      (item) =>
        (!item.cover_url ||
          item.cover_url.includes('img_not_available') ||
          item.cover_url.includes('re-ogp_logo')) &&
        !repairingSeriesIds.has(item.id)
    );

    if (itemsNeedingRepair.length > 0) {
      for (const item of itemsNeedingRepair) {
        repairingSeriesIds.add(item.id);
      }

      (async () => {
        for (const item of itemsNeedingRepair) {
          try {
            console.log(`[Auto-repair BG] Atualizando capa da série: ${item.title}`);
            const info = await getSeriesInfo(item.url);
            if (info && info.cover_url) {
              await prisma.mecha_series.update({
                where: { id: item.id },
                data: { cover_url: info.cover_url }
              });
              console.log(`[Auto-repair BG] Capa atualizada com sucesso: ${info.cover_url}`);
            }
          } catch (e) {
            console.error(`[Auto-repair BG] Erro ao atualizar capa da série ${item.id}:`, e);
          } finally {
            repairingSeriesIds.delete(item.id);
          }
        }
      })().catch(() => {});
    }

    const playwrightSession = await MechaConfigService.getConfig('playwright_session');
    const hasAuth = !!playwrightSession;

    return NextResponse.json({ series, hasAuth });
  } catch (error: any) {
    console.error('Erro ao listar séries MechaComic:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  let userId: string | undefined;
  let requestUrl = '';

  try {
    const session = await requireAdmin();
    if (!session) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }
    userId = session.user.id;

    const body = await req.json();
    const rawUrl = String(body?.url || '').trim();
    if (!rawUrl || !isValidMechaComicUrl(rawUrl)) {
      return NextResponse.json(
        { error: 'URL inválida. Informe uma URL HTTPS válida do domínio mechacomic.jp.' },
        { status: 400 }
      );
    }

    requestUrl = normalizeMechaComicUrl(rawUrl);

    const existing = await prisma.mecha_series.findUnique({ where: { url: requestUrl } });
    if (existing) {
      await createMechaComicLog(userId, 'series-add-duplicate', { url: requestUrl });
      return NextResponse.json({ error: 'Série já está sendo monitorada.' }, { status: 400 });
    }

    console.log('Scraping series info from:', requestUrl);
    const info = await getSeriesInfo(requestUrl);
    if (!info || !info.title) {
      return NextResponse.json(
        { error: 'Falha ao buscar informações da série.' },
        { status: 400 }
      );
    }

    const series = await prisma.mecha_series.create({
      data: {
        url: requestUrl,
        title: info.title,
        cover_url: info.cover_url || null
      }
    });

    await createMechaComicLog(userId, 'series-add', {
      seriesId: series.id,
      title: info.title,
      url: requestUrl,
    });

    if (info.chapters.length > 0) {
      await prisma.mecha_chapters.createMany({
        data: info.chapters.map((chapter) => ({
          series_id: series.id,
          mecha_id: String(chapter.id),
          chapter_url: `https://mechacomic.jp/chapters/${chapter.id}`,
          chapter_number: chapter.number,
          chapter_title: chapter.title,
          status: chapter.status,
          cost: chapter.cost
        })),
        skipDuplicates: true
      });
    }

    return NextResponse.json({ series, chaptersAdded: info.chapters.length });
  } catch (error: any) {
    console.error('Erro ao adicionar série MechaComic:', error);
    if (userId) {
      await createMechaComicLog(userId, 'series-add-error', {
        url: requestUrl,
        error: error.message,
      });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await requireAdmin();
    if (!session) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const { id, title } = await req.json();
    if (!id || !title?.trim()) {
      return NextResponse.json({ error: 'ID e título são obrigatórios.' }, { status: 400 });
    }

    const updated = await prisma.mecha_series.update({
      where: { id },
      data: { title: title.trim(), updated_at: new Date() }
    });

    return NextResponse.json(updated);
  } catch (error: any) {
    console.error('Erro ao atualizar série:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  try {
    const session = await requireAdmin();
    if (!session) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const id = searchParams.get('id');
    if (!id) {
      return NextResponse.json({ error: 'ID da série é obrigatório.' }, { status: 400 });
    }

    const deleted = await prisma.mecha_series.delete({
      where: { id },
      select: { id: true, title: true, url: true }
    });

    // Remove o ID da lista de séries desabilitadas do modo automático, se houver
    await setSeriesAutoMode(deleted.id, true).catch(() => {});

    await createMechaComicLog(session.user.id, 'series-delete', {
      seriesId: deleted.id,
      title: deleted.title,
      url: deleted.url,
    });

    return NextResponse.json({ success: true, deleted });
  } catch (error: any) {
    console.error('Erro ao excluir série MechaComic:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
