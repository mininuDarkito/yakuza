import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { sendChapterToDiscordGroups } from '@/lib/mechacomic/discord-notifier';

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (session?.user?.role !== 'admin') {
      return NextResponse.json(
        { error: 'Acesso restrito a administradores.' },
        { status: 403 }
      );
    }

    const { seriesId, seriesTitle, coverUrl, chapterFullTitle, driveLink, groupIds } =
      await req.json();

    const result = await sendChapterToDiscordGroups({
      seriesId,
      seriesTitle,
      coverUrl,
      chapterFullTitle,
      driveLink,
      groupIds,
    });

    if (result.statusCode !== 200) {
      return NextResponse.json(
        { error: result.errorMessage || result.errors.join(', ') },
        { status: result.statusCode }
      );
    }

    return NextResponse.json({
      success: true,
      message: `Mensagem enviada com sucesso para ${result.sentGroups.length} grupo(s): ${result.sentGroups.join(', ')}.`,
      sentGroups: result.sentGroups,
      errors: result.errors,
    });
  } catch (error: any) {
    console.error('Erro ao enviar mensagem para Discord dos grupos:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
