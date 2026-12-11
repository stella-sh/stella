export type RecencyBucketId =
  | 'today'
  | 'yesterday'
  | 'thisWeek'
  | 'thisMonth'
  | 'older'

export type RecencyBucket<T> = {
  id: RecencyBucketId
  items: T[]
}

const DAY_MS = 24 * 60 * 60 * 1000

const startOfDay = (ms: number): number => {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

const startOfWeek = (ms: number): number => {
  const date = new Date(startOfDay(ms))
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
  return date.getTime()
}

const startOfMonth = (ms: number): number => {
  const date = new Date(startOfDay(ms))
  date.setDate(1)
  return date.getTime()
}

export const RECENCY_BUCKET_ORDER: readonly RecencyBucketId[] = [
  'today',
  'yesterday',
  'thisWeek',
  'thisMonth',
  'older',
]

export const recencyBucketId = (
  timestampMs: number,
  nowMs: number,
): RecencyBucketId => {
  const todayStart = startOfDay(nowMs)
  if (timestampMs >= todayStart) return 'today'
  if (timestampMs >= todayStart - DAY_MS) return 'yesterday'
  if (timestampMs >= startOfWeek(nowMs)) return 'thisWeek'
  if (timestampMs >= startOfMonth(nowMs)) return 'thisMonth'
  return 'older'
}

export const bucketByRecency = <T>(
  items: readonly T[],
  getTimestampMs: (item: T) => number,
  nowMs: number,
): RecencyBucket<T>[] => {
  if (items.length === 0) return []
  const todayStart = startOfDay(nowMs)
  const yesterdayStart = todayStart - DAY_MS
  const weekDate = new Date(todayStart)
  weekDate.setDate(weekDate.getDate() - ((weekDate.getDay() + 6) % 7))
  const weekStart = weekDate.getTime()
  const monthDate = new Date(todayStart)
  monthDate.setDate(1)
  const monthStart = monthDate.getTime()

  const byId = new Map<RecencyBucketId, T[]>()
  for (const item of items) {
    const ts = getTimestampMs(item)
    const id: RecencyBucketId =
      ts >= todayStart
        ? 'today'
        : ts >= yesterdayStart
          ? 'yesterday'
          : ts >= weekStart
            ? 'thisWeek'
            : ts >= monthStart
              ? 'thisMonth'
              : 'older'
    const existing = byId.get(id)
    if (existing) existing.push(item)
    else byId.set(id, [item])
  }
  const out: RecencyBucket<T>[] = []
  for (const id of RECENCY_BUCKET_ORDER) {
    const bucketItems = byId.get(id)
    if (bucketItems) out.push({ id, items: bucketItems })
  }
  return out
}
