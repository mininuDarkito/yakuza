import axios from 'axios';
import { prisma } from '@/lib/db';
import { getSetting } from '@/lib/settings';
import { normalizeCoverUrl } from './utils';

export interface SendChapterDiscordParams {
  seriesId?: string;
  seriesTitle: string;
  coverUrl?: string | null;
  chapterFullTitle: string;
  driveLink: string;
  groupIds?: string[];
}

export interface SendChapterDiscordResult {
  sentGroups: string[];
  errors: string[];
  statusCode: number;
  errorMessage?: string;
}

export async function sendChapterToDiscordGroups(
  params: SendChapterDiscordParams
): Promise<SendChapterDiscordResult> {
  const { seriesId, seriesTitle, coverUrl, chapterFullTitle, driveLink } = params;
  let targetGroupIds: string[] = Array.isArray(params.groupIds) ? params.groupIds : [];

  if (targetGroupIds.length === 0 && seriesId) {
    const series = await prisma.mecha_series.findUnique({
      where: { id: seriesId },
      select: { grupo_ids: true }
    });
    if (series && Array.isArray(series.grupo_ids)) {
      targetGroupIds = series.grupo_ids;
    }
  }

  if (targetGroupIds.length === 0) {
    return {
      sentGroups: [],
      errors: ['Nenhum grupo vinculado a esta série.'],
      statusCode: 400,
      errorMessage: 'Nenhum grupo vinculado a esta série. Vincule ao menos um grupo primeiro.'
    };
  }

  const token = await getSetting('DISCORD_BOT_TOKEN');
  if (!token) {
    return {
      sentGroups: [],
      errors: ['Bot Token do Discord não configurado.'],
      statusCode: 500,
      errorMessage: 'Bot Token do Discord não configurado (Admin › Configurações).'
    };
  }

  const groups = await prisma.grupos.findMany({
    where: { id: { in: targetGroupIds } },
    select: { id: true, nome: true, channel_id: true }
  });

  if (groups.length === 0) {
    return {
      sentGroups: [],
      errors: ['Nenhum grupo encontrado com os IDs fornecidos.'],
      statusCode: 404,
      errorMessage: 'Nenhum grupo encontrado com os IDs fornecidos.'
    };
  }

  const formattedCover = normalizeCoverUrl(coverUrl);
  const titleLine = formattedCover ? `[${seriesTitle}](${formattedCover})` : seriesTitle;
  const discordText = `serie: ${titleLine}\ncap: ${chapterFullTitle}\n\nlink drive: ${driveLink}`;

  const sentGroups: string[] = [];
  const errors: string[] = [];

  for (const group of groups) {
    if (!group.channel_id) {
      errors.push(`Grupo ${group.nome} não possui Canal do Discord (channel_id) configurado.`);
      continue;
    }

    try {
      await axios.post(
        `https://discord.com/api/v10/channels/${group.channel_id}/messages`,
        {
          content: discordText,
          embeds: [
            {
              title: `📚 ${seriesTitle}`,
              description: `**Capítulo:** ${chapterFullTitle}\n\n📎 **[Acessar no Google Drive](${driveLink})**`,
              color: 0x6366f1,
              thumbnail: formattedCover ? { url: formattedCover } : undefined,
              footer: { text: `Enviado para ${group.nome} • Yakuza Raws` },
              timestamp: new Date().toISOString()
            }
          ]
        },
        {
          headers: {
            Authorization: `Bot ${token}`,
            'Content-Type': 'application/json'
          }
        }
      );
      sentGroups.push(group.nome);
    } catch (err: any) {
      console.error(
        `Erro ao enviar mensagem para canal ${group.channel_id} (Grupo ${group.nome}):`,
        err?.response?.data || err.message
      );
      errors.push(`Falha ao enviar para ${group.nome}: ${err?.response?.data?.message || err.message}`);
    }
  }

  if (sentGroups.length === 0) {
    return {
      sentGroups,
      errors,
      statusCode: 400,
      errorMessage: `Não foi possível enviar para nenhum canal: ${errors.join(', ')}`
    };
  }

  return { sentGroups, errors, statusCode: 200 };
}
