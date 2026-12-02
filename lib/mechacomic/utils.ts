const BRAZIL_TZ = "America/Sao_Paulo"

export function isValidMechaComicUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    const host = parsed.hostname.toLowerCase()
    return (
      parsed.protocol === "https:" &&
      (host === "mechacomic.jp" || host === "www.mechacomic.jp")
    )
  } catch {
    return false
  }
}

export function normalizeMechaComicUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim())
  parsed.search = ""
  parsed.hash = ""
  return parsed.toString().replace(/\/$/, "")
}

export function buildSafeSeriesName(title: string): string {
  return title.replace(/[<>:"/\\|?*\x00]/g, "").trim() || "Sem_Titulo"
}

export function buildFullChapterName(
  chapterNumber?: string | null,
  chapterTitle?: string | null
): string {
  const base = (chapterNumber || "Cap").trim()
  if (!chapterTitle) return base
  const cleanTitle = chapterTitle.replace(/\s*\(\d+\)\s*$/, "").trim()
  return cleanTitle ? `${base} - ${cleanTitle}` : base
}

export function buildSafeChapterName(
  chapterNumber?: string | null,
  chapterTitle?: string | null
): string {
  return buildFullChapterName(chapterNumber, chapterTitle)
    .replace(/:/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[<>"/\\|?*\x00]/g, "")
    .trim()
}

export function extractChapterNumericValue(
  chapterNumber?: string | null
): number | null {
  if (!chapterNumber) return null
  const match = String(chapterNumber).match(/\d+(?:\.\d+)?/)
  if (!match) return null
  const num = Number.parseFloat(match[0])
  return Number.isNaN(num) ? null : num
}

export function normalizeCoverUrl(coverUrl?: string | null): string | null {
  if (!coverUrl) return null
  return coverUrl.startsWith("//") ? `https:${coverUrl}` : coverUrl
}

export function formatDiscordAvatarUrl(
  discordId?: string | null,
  discordAvatar?: string | null
): string | null {
  if (!discordAvatar) return null
  if (discordAvatar.startsWith("http://") || discordAvatar.startsWith("https://")) {
    return discordAvatar
  }
  if (!discordId) return null
  return `https://cdn.discordapp.com/avatars/${discordId}/${discordAvatar}.png`
}

/**
 * Retorna informações do dia atual no fuso horário de Brasília (America/Sao_Paulo),
 * sem depender do TZ do servidor/container.
 */
export function getBrazilTodayInfo(now: Date = new Date()): {
  dateStr: string
  dayOfWeek: number
  startOfDayUTC: Date
} {
  const dateStr = now.toLocaleDateString("en-CA", { timeZone: BRAZIL_TZ }) // YYYY-MM-DD
  const [year, month, day] = dateStr.split("-").map(Number)
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  // Brasil (America/Sao_Paulo) é UTC-3 fixo (sem horário de verão desde 2019)
  const startOfDayUTC = new Date(`${dateStr}T00:00:00.000-03:00`)

  return { dateStr, dayOfWeek, startOfDayUTC }
}
