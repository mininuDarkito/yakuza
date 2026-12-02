"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Calendar } from "@/components/ui/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  CalendarIcon,
  Download,
  FileSpreadsheet,
  FolderOpen,
  Loader2,
  Package,
  ShoppingCart,
  X,
} from "lucide-react"
import { endOfMonth, format, startOfMonth, subMonths } from "date-fns"
import { ptBR } from "date-fns/locale"
import { cn } from "@/lib/utils"
import type { DateRange } from "react-day-picker"
import { Label } from "@/components/ui/label"

type ExportType = "vendas" | "produtos" | "grupos"
type ExportMode = "detalhado" | "agrupado"

interface OptionItem {
  id: string
  nome: string
}

interface ExportFormProps {
  grupos: OptionItem[]
  vendedores: OptionItem[]
  isAdmin: boolean
  defaultStartDate: string
  defaultEndDate: string
}

function parseLocalDate(dateStr: string): Date {
  const [year, month, day] = dateStr.split("-").map(Number)
  return new Date(year, month - 1, day)
}

function extractFilename(
  contentDisposition: string | null,
  fallback: string
): string {
  if (!contentDisposition) return fallback
  const match = contentDisposition.match(/filename="?([^";]+)"?/i)
  return match?.[1]?.trim() || fallback
}

export function ExportForm({
  grupos,
  vendedores,
  isAdmin,
  defaultStartDate,
  defaultEndDate,
}: ExportFormProps) {
  const [exportingType, setExportingType] = useState<ExportType | null>(null)
  const [grupoId, setGrupoId] = useState<string>("all")
  const [vendedorId, setVendedorId] = useState<string>("all")
  const [exportMode, setExportMode] = useState<ExportMode>("detalhado")
  const [isCalendarOpen, setIsCalendarOpen] = useState(false)
  const [dateRange, setDateRange] = useState<DateRange | undefined>(() => ({
    from: parseLocalDate(defaultStartDate),
    to: parseLocalDate(defaultEndDate),
  }))

  const isAnyExporting = exportingType !== null

  const applyPreset = (preset: "30d" | "currentMonth" | "lastMonth" | "all") => {
    const today = new Date()
    if (preset === "all") {
      setDateRange(undefined)
      setIsCalendarOpen(false)
      return
    }
    if (preset === "30d") {
      setDateRange({ from: subMonths(today, 1), to: today })
    } else if (preset === "currentMonth") {
      setDateRange({ from: startOfMonth(today), to: today })
    } else if (preset === "lastMonth") {
      const prev = subMonths(today, 1)
      setDateRange({ from: startOfMonth(prev), to: endOfMonth(prev) })
    }
    setIsCalendarOpen(false)
  }

  const handleExport = async (type: ExportType) => {
    setExportingType(type)
    try {
      const params = new URLSearchParams({ type })

      if (type === "vendas") {
        params.append("mode", exportMode)
        if (grupoId && grupoId !== "all") {
          params.append("grupo_id", grupoId)
        }
        if (isAdmin && vendedorId && vendedorId !== "all") {
          params.append("vendedor_id", vendedorId)
        }
        if (dateRange?.from) {
          params.append("start_date", format(dateRange.from, "yyyy-MM-dd"))
          params.append(
            "end_date",
            format(dateRange.to ?? dateRange.from, "yyyy-MM-dd")
          )
        }
      }

      const response = await fetch(`/api/export?${params.toString()}`)

      if (!response.ok) {
        let errorMessage = "Erro ao gerar arquivo de exportação"
        try {
          const data = await response.json()
          if (data?.error) errorMessage = data.error
        } catch {
          // resposta não-JSON
        }
        throw new Error(errorMessage)
      }

      const exportCountHeader = response.headers.get("X-Export-Count")
      const exportCount = exportCountHeader !== null ? Number(exportCountHeader) : null

      const blob = await response.blob()
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url

      const fallbackName = `${type}-${format(new Date(), "yyyy-MM-dd")}.csv`
      a.download = extractFilename(
        response.headers.get("Content-Disposition"),
        fallbackName
      )

      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => window.URL.revokeObjectURL(url), 1000)

      if (exportCount === 0) {
        toast.info(
          "Arquivo gerado, mas nenhum registro foi encontrado para os filtros selecionados."
        )
      } else if (exportCount !== null && !Number.isNaN(exportCount)) {
        toast.success(
          `${exportCount} ${exportCount === 1 ? "linha exportada" : "linhas exportadas"} com sucesso`
        )
      } else {
        toast.success("Dados exportados com sucesso")
      }
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Erro ao gerar arquivo de exportação"
      toast.error(message)
    } finally {
      setExportingType(null)
    }
  }

  return (
    <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
      {/* CARD VENDAS */}
      <Card className="flex flex-col">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShoppingCart className="h-5 w-5 text-primary" />
            Exportar Vendas
          </CardTitle>
          <CardDescription>
            {isAdmin
              ? "Exporte vendas por grupo, vendedor, período e formato."
              : "Exporte suas vendas com filtros de grupo, período e formato."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-4">
          <div className="space-y-2">
            <Label htmlFor="export-mode-select">Formato</Label>
            <Select
              value={exportMode}
              onValueChange={(value) => setExportMode(value as ExportMode)}
            >
              <SelectTrigger id="export-mode-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="detalhado">
                  Detalhado (1 capítulo por linha)
                </SelectItem>
                <SelectItem value="agrupado">
                  Agrupado (por lote/série com total)
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="export-grupo-select">Grupo</Label>
            <Select value={grupoId} onValueChange={setGrupoId}>
              <SelectTrigger id="export-grupo-select">
                <SelectValue placeholder="Todos os grupos" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos os grupos</SelectItem>
                {grupos.map((grupo) => (
                  <SelectItem key={grupo.id} value={grupo.id}>
                    {grupo.nome}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {isAdmin && (
            <div className="space-y-2">
              <Label htmlFor="export-vendedor-select">Vendedor</Label>
              <Select value={vendedorId} onValueChange={setVendedorId}>
                <SelectTrigger id="export-vendedor-select">
                  <SelectValue placeholder="Todos os vendedores" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todos os vendedores</SelectItem>
                  {vendedores.map((vendedor) => (
                    <SelectItem key={vendedor.id} value={vendedor.id}>
                      {vendedor.nome}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <Label>Período</Label>
              {dateRange?.from && (
                <button
                  type="button"
                  onClick={() => setDateRange(undefined)}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  <X className="h-3 w-3" />
                  Limpar
                </button>
              )}
            </div>
            <Popover open={isCalendarOpen} onOpenChange={setIsCalendarOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  className={cn(
                    "w-full justify-start text-left font-normal",
                    !dateRange?.from && "text-muted-foreground"
                  )}
                >
                  <CalendarIcon className="mr-2 h-4 w-4 shrink-0" />
                  {dateRange?.from ? (
                    dateRange.to ? (
                      <>
                        {format(dateRange.from, "dd/MM/yyyy", { locale: ptBR })} -{" "}
                        {format(dateRange.to, "dd/MM/yyyy", { locale: ptBR })}
                      </>
                    ) : (
                      format(dateRange.from, "dd/MM/yyyy", { locale: ptBR })
                    )
                  ) : (
                    <span>Todo o período</span>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-0" align="start">
                <div className="flex flex-wrap gap-1.5 border-b p-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => applyPreset("30d")}
                  >
                    Último mês
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => applyPreset("currentMonth")}
                  >
                    Este mês
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => applyPreset("lastMonth")}
                  >
                    Mês anterior
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => applyPreset("all")}
                  >
                    Tudo
                  </Button>
                </div>
                <Calendar
                  mode="range"
                  defaultMonth={dateRange?.from}
                  selected={dateRange}
                  onSelect={setDateRange}
                  numberOfMonths={2}
                  locale={ptBR}
                />
                <div className="flex justify-end border-t p-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setIsCalendarOpen(false)}
                  >
                    Aplicar
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </div>

          <p className="text-xs leading-relaxed text-muted-foreground">
            {exportMode === "agrupado"
              ? "Colunas: Data, Série, Grupo, Vendedor, Capítulos, Qtd., Preço Unitário, Total, Plataforma e Observações."
              : "Colunas: Data, Série, Grupo, Vendedor, Capítulo, Valor, Plataforma e Observações."}
          </p>

          <Button
            onClick={() => handleExport("vendas")}
            disabled={isAnyExporting}
            className="mt-auto w-full"
          >
            {exportingType === "vendas" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Download className="mr-2 h-4 w-4" />
            )}
            {exportingType === "vendas" ? "Exportando..." : "Exportar Vendas"}
          </Button>
        </CardContent>
      </Card>

      {/* CARD PRODUTOS */}
      <Card className="flex flex-col">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Package className="h-5 w-5 text-primary" />
            Exportar Produtos
          </CardTitle>
          <CardDescription>
            {isAdmin
              ? "Lista completa de obras vinculadas a todos os grupos."
              : "Lista de obras vinculadas aos seus grupos."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col justify-between">
          <div className="mb-6 flex items-center gap-3 rounded-lg border bg-muted/50 p-4">
            <FileSpreadsheet className="h-8 w-8 shrink-0 text-muted-foreground" />
            <div>
              <p className="text-sm font-medium">Dados inclusos</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Nome, descrição, grupo, preço, plataforma, link e data de criação.
              </p>
            </div>
          </div>
          <Button
            onClick={() => handleExport("produtos")}
            disabled={isAnyExporting}
            className="w-full"
          >
            {exportingType === "produtos" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Download className="mr-2 h-4 w-4" />
            )}
            {exportingType === "produtos" ? "Exportando..." : "Exportar Produtos"}
          </Button>
        </CardContent>
      </Card>

      {/* CARD GRUPOS */}
      <Card className="flex flex-col">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FolderOpen className="h-5 w-5 text-primary" />
            Exportar Grupos
          </CardTitle>
          <CardDescription>
            {isAdmin
              ? "Resumo geral de grupos, produtos e vendas."
              : "Resumo dos seus grupos, produtos e vendas."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col justify-between">
          <div className="mb-6 flex items-center gap-3 rounded-lg border bg-muted/50 p-4">
            <FileSpreadsheet className="h-8 w-8 shrink-0 text-muted-foreground" />
            <div>
              <p className="text-sm font-medium">Dados inclusos</p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Nome, descrição, total de produtos, quantidade de vendas e total vendido (R$).
              </p>
            </div>
          </div>
          <Button
            onClick={() => handleExport("grupos")}
            disabled={isAnyExporting}
            className="w-full"
          >
            {exportingType === "grupos" ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Download className="mr-2 h-4 w-4" />
            )}
            {exportingType === "grupos" ? "Exportando..." : "Exportar Grupos"}
          </Button>
        </CardContent>
      </Card>
    </div>
  )
}
