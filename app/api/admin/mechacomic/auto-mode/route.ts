import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import {
  getAutoPipelineConfig,
  setAutoPipelineConfig,
  setSeriesAutoMode,
} from '@/lib/mechacomic/download-queue';
import { createMechaComicLog } from '@/lib/mechacomic/logger';

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const config = await getAutoPipelineConfig();
    return NextResponse.json(config);
  } catch (error: any) {
    console.error('Erro ao buscar configuração do modo automático:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || session.user.role !== 'admin') {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const body = await req.json();
    if (typeof body.enabled !== 'boolean') {
      return NextResponse.json(
        { error: 'O campo "enabled" (boolean) é obrigatório.' },
        { status: 400 }
      );
    }

    // Toggle por série específica
    if (typeof body.seriesId === 'string' && body.seriesId.trim()) {
      const seriesId = body.seriesId.trim();
      const updated = await setSeriesAutoMode(seriesId, body.enabled);

      await createMechaComicLog(session.user.id, 'auto-mode-series-toggle', {
        seriesId,
        enabled: body.enabled,
      });

      return NextResponse.json(updated);
    }

    // Toggle global
    const updated = await setAutoPipelineConfig({
      enabled: body.enabled,
      ...(typeof body.stitchMode === 'boolean' ? { stitchMode: body.stitchMode } : {}),
    });

    await createMechaComicLog(session.user.id, 'auto-mode-toggle', {
      enabled: updated.enabled,
      stitchMode: updated.stitchMode,
    });

    return NextResponse.json(updated);
  } catch (error: any) {
    console.error('Erro ao atualizar modo automático:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
