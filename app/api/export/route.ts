import { getServerSession } from "next-auth"
import { NextResponse } from "next/server"
import { z } from "zod"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/db"

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/
const FORMULA_PREFIX = /^[=+\-@\t\r]/

const uuidOrAll = (label: string) =>
  z
    .string()
    .refine((val) => val === "all" || z.string().uuid().safeParse(val).success, {
      message: `${label} inválido`,
    })
    .optional()

const exportQuerySchema = z.object({
  type: z.enum(["vendas", "produtos", "grupos"]).default("vendas"),
  mode: z.enum(["detalhado", "agrupado"]).default("detalhado"),
  grupo_id: uuidOrAll("ID de grupo"),
  vendedor_id: uuidOrAll("ID de vendedor"),
  start_date: z
    .string()
    .regex(DATE_REGEX, "Data inicial inválida (esperado YYYY-MM-DD)")
    .optional(),
  end_date: z
    .string()
    .regex(DATE_REGEX, "Data final inválida (esperado YYYY-MM-DD)")
    .optional(),
})

function formatCurrency(value: unknown): string {
  if (value === null || value === undefined) return "0,00"
  const num = Number(value)
  if (Number.isNaN(num)) return "0,00"
  return num.toFixed(2).replace(".", ",")
}

function formatDateUTC(date: Date | null | undefined): string {
  if (!date) return ""
  return date.toLocaleDateString("pt-BR", { timeZone: "UTC" })
}

function formatDateBR(date: Date | null | undefined): string {
  if (!date) return ""
  return date.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })
}

function parseUtcDayStart(dateStr: string): Date | null {
  const date = new Date(`${dateStr}T00:00:00.000Z`)
  if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(dateStr)) {
    return null
  }
  return date
}

function parseUtcDayEnd(dateStr: string): Date | null {
  const date = new Date(`${dateStr}T23:59:59.999Z`)
  if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(dateStr)) {
    return null
  }
  return date
}

function escapeCSV(value: unknown): string {
  let str = String(value ?? "")
  if (FORMULA_PREFIX.test(str)) {
    str = `'${str}`
  }
  if (
    str.includes(";") ||
    str.includes('"') ||
    str.includes("\n") ||
    str.includes("\r")
  ) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

function formatChapterRanges(chapters: number[]): string {
  if (chapters.length === 0) return ""
  const sorted = [...chapters].sort((a, b) => a - b)
  const parts: string[] = []

  let rangeStart = sorted[0]
  let prev = sorted[0]

  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]
    const isConsecutiveInt =
      Number.isInteger(prev) && Number.isInteger(curr) && curr === prev + 1

    if (isConsecutiveInt) {
      prev = curr
    } else {
      parts.push(rangeStart === prev ? String(rangeStart) : `${rangeStart}-${prev}`)
      rangeStart = curr
      prev = curr
    }
  }

  parts.push(rangeStart === prev ? String(rangeStart) : `${rangeStart}-${prev}`)
  return parts.join(", ")
}

function buildCsvResponse(headers: string[], rows: unknown[][], filename: string) {
  const csvContent = [
    headers.map(escapeCSV).join(";"),
    ...rows.map((r) => r.map(escapeCSV).join(";")),
  ].join("\n")

  return new NextResponse("\ufeff" + csvContent, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Export-Count": String(rows.length),
      "Cache-Control": "no-store",
    },
  })
}

export async function GET(request: Request) {
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  const isAdmin = session?.user?.role === "admin"

  if (!userId) {
    return NextResponse.json({ error: "Não autorizado" }, { status: 401 })
  }

  const { searchParams } = new URL(request.url)
  const parsed = exportQuerySchema.safeParse({
    type: searchParams.get("type") || "vendas",
    mode: searchParams.get("mode") || "detalhado",
    grupo_id: searchParams.get("grupo_id") || undefined,
    vendedor_id: searchParams.get("vendedor_id") || undefined,
    start_date: searchParams.get("start_date") || undefined,
    end_date: searchParams.get("end_date") || undefined,
  })

  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.errors[0]?.message || "Parâmetros inválidos" },
      { status: 400 }
    )
  }

  const {
    type,
    mode,
    grupo_id: grupoId,
    vendedor_id: vendedorId,
    start_date: startDate,
    end_date: endDate,
  } = parsed.data

  // Usuários comuns não podem consultar dados de outros vendedores
  if (!isAdmin && vendedorId && vendedorId !== userId) {
    return NextResponse.json(
      { error: "Acesso negado para exportar vendas de outros usuários" },
      { status: 403 }
    )
  }

  const todayStamp = new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Sao_Paulo",
  })

  try {
    if (type === "vendas") {
      const where: {
        user_id?: string
        grupo_id?: string
        data_venda?: { gte?: Date; lte?: Date }
      } = {}

      if (isAdmin) {
        if (vendedorId && vendedorId !== "all") {
          where.user_id = vendedorId
        }
      } else {
        where.user_id = userId
      }

      if (grupoId && grupoId !== "all") {
        where.grupo_id = grupoId
      }

      if (startDate || endDate) {
        const start = startDate ? parseUtcDayStart(startDate) : null
        const end = parseUtcDayEnd(endDate ?? startDate!)

        if ((startDate && !start) || !end) {
          return NextResponse.json(
            { error: "Intervalo de datas inválido" },
            { status: 400 }
          )
        }

        if (start && start > end) {
          return NextResponse.json(
            { error: "A data inicial não pode ser maior que a data final" },
            { status: 400 }
          )
        }

        where.data_venda = {
          ...(start ? { gte: start } : {}),
          lte: end,
        }
      }

      const vendas = await prisma.vendas.findMany({
        where,
        include: {
          produtos: { select: { nome: true, plataforma: true } },
          grupos: { select: { nome: true } },
          users: { select: { discord_username: true } },
        },
        orderBy: [
          { data_venda: "desc" },
          { grupos: { nome: "asc" } },
          { produtos: { nome: "asc" } },
          { users: { discord_username: "asc" } },
          { capitulo: "asc" },
        ],
      })

      if (mode === "agrupado") {
        interface GroupedSale {
          data: string
          serie: string
          grupo: string
          vendedor: string
          capitulos: number[]
          precoUnitario: number
          totalCentavos: number
          plataforma: string
          observacoes: Set<string>
        }

        const grouped = new Map<string, GroupedSale>()

        for (const v of vendas) {
          const dataFmt = formatDateUTC(v.data_venda)
          const unitPrice = Number(v.preco_unitario)
          const key = `${dataFmt}|${v.produto_id}|${v.grupo_id ?? ""}|${v.user_id}|${unitPrice.toFixed(2)}`

          let entry = grouped.get(key)
          if (!entry) {
            entry = {
              data: dataFmt,
              serie: v.produtos.nome,
              grupo: v.grupos?.nome || "Sem Grupo",
              vendedor: v.users.discord_username,
              capitulos: [],
              precoUnitario: unitPrice,
              totalCentavos: 0,
              plataforma: v.produtos.plataforma || "",
              observacoes: new Set<string>(),
            }
            grouped.set(key, entry)
          }

          entry.capitulos.push(Number(v.capitulo))
          entry.totalCentavos += Math.round(Number(v.preco_total) * 100)
          if (v.observacoes?.trim()) {
            entry.observacoes.add(v.observacoes.trim())
          }
        }

        const headers = [
          "Data",
          "Série",
          "Grupo",
          "Vendedor",
          "Capítulos",
          "Qtd.",
          "Preço Unitário",
          "Total",
          "Plataforma",
          "Observações",
        ]

        const rows = Array.from(grouped.values()).map((g) => [
          g.data,
          g.serie,
          g.grupo,
          g.vendedor,
          formatChapterRanges(g.capitulos),
          g.capitulos.length,
          formatCurrency(g.precoUnitario),
          formatCurrency(g.totalCentavos / 100),
          g.plataforma,
          Array.from(g.observacoes).join(" | "),
        ])

        return buildCsvResponse(
          headers,
          rows,
          `vendas-agrupadas-${todayStamp}.csv`
        )
      }

      const headers = [
        "Data",
        "Série",
        "Grupo",
        "Vendedor",
        "Capítulo",
        "Valor",
        "Plataforma",
        "Observações",
      ]

      const rows = vendas.map((v) => [
        formatDateUTC(v.data_venda),
        v.produtos.nome,
        v.grupos?.nome || "Sem Grupo",
        v.users.discord_username,
        Number(v.capitulo),
        formatCurrency(v.preco_unitario),
        v.produtos.plataforma || "",
        v.observacoes || "",
      ])

      return buildCsvResponse(headers, rows, `vendas-${todayStamp}.csv`)
    }

    if (type === "produtos") {
      const vinculos = await prisma.grupo_series.findMany({
        where: isAdmin
          ? undefined
          : {
              grupos: {
                OR: [
                  { user_id: userId },
                  { membros_grupo: { some: { user_id: userId } } },
                ],
              },
            },
        include: {
          produtos: {
            select: {
              nome: true,
              descricao: true,
              plataforma: true,
              link_serie: true,
              created_at: true,
            },
          },
          grupos: {
            select: { nome: true },
          },
        },
        orderBy: [{ produtos: { nome: "asc" } }, { grupos: { nome: "asc" } }],
      })

      const headers = [
        "Produto",
        "Descrição",
        "Grupo",
        "Preço",
        "Plataforma",
        "Link",
        "Criado em",
      ]

      const rows = vinculos.map((item) => [
        item.produtos.nome,
        item.produtos.descricao || "",
        item.grupos.nome,
        formatCurrency(item.preco),
        item.produtos.plataforma || "",
        item.produtos.link_serie || "",
        formatDateBR(item.produtos.created_at),
      ])

      return buildCsvResponse(headers, rows, `produtos-${todayStamp}.csv`)
    }

    if (type === "grupos") {
      const grupos = await prisma.grupos.findMany({
        where: isAdmin
          ? undefined
          : {
              OR: [
                { user_id: userId },
                { membros_grupo: { some: { user_id: userId } } },
                { vendas: { some: { user_id: userId } } },
              ],
            },
        include: {
          _count: {
            select: { grupo_series: true },
          },
        },
        orderBy: { nome: "asc" },
      })

      const grupoIds = grupos.map((g) => g.id)

      const vendasPorGrupo =
        grupoIds.length > 0
          ? await prisma.vendas.groupBy({
              by: ["grupo_id"],
              where: {
                ...(isAdmin ? {} : { user_id: userId }),
                grupo_id: { in: grupoIds },
              },
              _count: { _all: true },
              _sum: { preco_total: true },
            })
          : []

      const resumoMap = new Map(
        vendasPorGrupo.map((item) => [
          item.grupo_id,
          {
            qtdVendas: item._count._all,
            totalVendido: item._sum.preco_total ?? 0,
          },
        ])
      )

      const headers = [
        "Grupo",
        "Descrição",
        "Total de Produtos",
        "Qtd. Vendas",
        "Total Vendido (R$)",
        "Criado em",
      ]

      const rows = grupos.map((g) => {
        const resumo = resumoMap.get(g.id)
        return [
          g.nome,
          g.descricao || "",
          g._count.grupo_series,
          resumo?.qtdVendas ?? 0,
          formatCurrency(resumo?.totalVendido ?? 0),
          formatDateBR(g.created_at),
        ]
      })

      return buildCsvResponse(headers, rows, `grupos-${todayStamp}.csv`)
    }

    return NextResponse.json({ error: "Tipo inválido" }, { status: 400 })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    console.error("❌ Erro na Exportação:", message)
    return NextResponse.json({ error: "Erro ao gerar relatório" }, { status: 500 })
  }
}
