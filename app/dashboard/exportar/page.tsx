import { getServerSession } from "next-auth"
import { redirect } from "next/navigation"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/db"
import { ExportForm } from "@/components/dashboard/export/export-form"

function getDefaultDateRangeBR(): { from: string; to: string } {
  const todayStr = new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Sao_Paulo",
  })
  const [year, month, day] = todayStr.split("-").map(Number)
  const lastDayOfPrevMonth = new Date(Date.UTC(year, month - 1, 0)).getUTCDate()
  const fromDate = new Date(
    Date.UTC(year, month - 2, Math.min(day, lastDayOfPrevMonth))
  )
  const fromStr = fromDate.toISOString().slice(0, 10)
  return { from: fromStr, to: todayStr }
}

export default async function ExportarPage() {
  const session = await getServerSession(authOptions)
  const userId = session?.user?.id
  const isAdmin = session?.user?.role === "admin"

  if (!userId) {
    redirect("/logar")
  }

  const [grupos, usuarios] = await Promise.all([
    prisma.grupos.findMany({
      where: isAdmin
        ? undefined
        : {
            OR: [
              { user_id: userId },
              { membros_grupo: { some: { user_id: userId } } },
              { vendas: { some: { user_id: userId } } },
            ],
          },
      select: {
        id: true,
        nome: true,
      },
      orderBy: {
        nome: "asc",
      },
    }),
    isAdmin
      ? prisma.users.findMany({
          select: {
            id: true,
            discord_username: true,
          },
          orderBy: {
            discord_username: "asc",
          },
        })
      : Promise.resolve([]),
  ])

  const vendedores = usuarios.map((u) => ({
    id: u.id,
    nome: u.discord_username,
  }))

  const defaultRange = getDefaultDateRangeBR()

  return (
    <div className="flex flex-col gap-6 p-6">
      <div>
        <h1 className="text-3xl font-black uppercase italic tracking-tight">
          Exportar Dados
        </h1>
        <p className="text-sm font-bold italic text-muted-foreground">
          Exporte vendas, produtos vinculados e resumo de grupos em formato CSV.
        </p>
      </div>

      <ExportForm
        grupos={grupos}
        vendedores={vendedores}
        isAdmin={isAdmin}
        defaultStartDate={defaultRange.from}
        defaultEndDate={defaultRange.to}
      />
    </div>
  )
}
