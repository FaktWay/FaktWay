'use client'

// Third-party Imports
import { Line, LineChart } from 'recharts'

// Component Imports
import { Card, CardDescription, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { DymekWiersz } from './dymek'

// Util Imports
import { formatPlMoney } from '@/lib/format/pl'

export type LiniaPunkt = {
  /** Podpis miesiąca, np. „Paź”. */
  month: string
  /** `null`: miesiąc bez kwoty, przerwa w linii. */
  value: number | null
}

/**
 * Karta z linią (dawne „Wyświetlenia”, PLAN-PRAWDZIWE-DANE E5): VAT należny
 * z 12 miesięcy albo, u firmy zwolnionej z VAT, limit zwolnienia — sprzedaż
 * narastająco od 1 stycznia.
 */
export type StatisticsImpressionCardProps = {
  title: string
  description: string
  value: string
  valueTitle?: string
  /** Napis po prawej (zmiana m/m ze znakiem albo limit); `null` → pusto. Kolor jak w Finorze. */
  side: string | null
  /** Nazwa serii w dymku. */
  seriesLabel: string
  points: LiniaPunkt[]
  note?: string
  /** Drugie zdanie pod kartą. Osobno od `note`, bo `note` znaczy lukę w linii i włącza na niej punkty. */
  dopisek?: string
  className?: string
}

const StatisticsImpressionCard = ({
  title,
  description,
  value,
  valueTitle,
  side,
  seriesLabel,
  points,
  note,
  dopisek,
  className
}: StatisticsImpressionCardProps) => {
  const config = {
    value: {
      label: seriesLabel,
      color: 'var(--chart-5)'
    }
  } satisfies ChartConfig

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className='text-lg font-semibold'>{title}</CardTitle>
        <CardDescription className='text-muted-foreground text-base'>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <ChartContainer config={config} className='h-21 w-full'>
          <LineChart
            accessibilityLayer
            data={points}
            margin={{
              left: 4,
              right: 4
            }}
          >
            <ChartTooltip
              cursor={false}
              content={
                <ChartTooltipContent
                  labelFormatter={(_, payload) => String(payload?.[0]?.payload?.month ?? '')}
                  formatter={(itemValue, _name, item) => (
                    <DymekWiersz color={item.color} label={seriesLabel} value={itemValue == null ? 'brak kwoty' : `${formatPlMoney(Number(itemValue))} zł`} />
                  )}
                />
              }
            />
            <Line dataKey='value' type='linear' dot={note ? { r: 2 } : false} stroke='var(--color-value)' strokeWidth={3} />
          </LineChart>
        </ChartContainer>
      </CardContent>

      <CardContent className='flex items-center justify-between'>
        <span className='text-xl font-semibold' title={valueTitle}>
          {value}
        </span>
        <span className='text-primary text-base'>{side}</span>
      </CardContent>
      {note ? (
        <CardContent>
          <p className='text-muted-foreground text-sm'>{note}</p>
        </CardContent>
      ) : null}
      {dopisek ? (
        <CardContent>
          <p className='text-muted-foreground text-sm'>{dopisek}</p>
        </CardContent>
      ) : null}
    </Card>
  )
}

export default StatisticsImpressionCard
