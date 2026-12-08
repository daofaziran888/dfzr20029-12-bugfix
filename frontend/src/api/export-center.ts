/**
 * 清单领取中心：按「模块 + 筛选范围」登记每一次导出领取。
 *
 * - 同一范围的在途领取只发起一次请求、触发一次浏览器下载，并发点击并入原单共享传输；
 * - 不同范围各自独立领取，可并行、可单独取消或重试，互不影响；
 * - 每次领取登记固定单号，失败重试沿用原单号与原筛选快照，不会登记成另一笔正式领取；
 * - 迟到回包按代次校验：旧一轮的结果不会把已接管的新领取标记为完成，也不会补下载。
 */
import { reactive } from 'vue'

import { request } from './client'

export type ExportStatus = 'exporting' | 'done' | 'failed'

export interface ExportRecord {
  /** 范围键：模块 + 归一化筛选，用于在途去重 */
  key: string
  /** 领取单号：同一范围重试沿用，不另起新单 */
  seq: number
  module: string
  /** 点击领取当下的筛选快照，重试按它恢复 */
  filters: Record<string, string>
  filename: string
  status: ExportStatus
  /** 代次：每开一轮领取递增，迟到回包代次不符即忽略 */
  generation: number
  detail: string
  startedAt: number
}

type InflightClaim = {
  generation: number
  controller: AbortController
  promise: Promise<ExportRecord>
}

const records = reactive(new Map<string, ExportRecord>())
const inflight = new Map<string, InflightClaim>()
let claimSeq = 0

/** 归一化筛选：去空白、丢空值，保证同一范围算出同一个键。 */
function cleanFilters(filters: Record<string, string>): Record<string, string> {
  const cleaned: Record<string, string> = {}
  for (const [field, value] of Object.entries(filters)) {
    const name = field.trim()
    const text = String(value ?? '').trim()
    if (name && text) cleaned[name] = text
  }
  return cleaned
}

function scopeKey(module: string, filters: Record<string, string>): string {
  const entries = Object.entries(filters).sort(([a], [b]) => a.localeCompare(b))
  return `${module}::${JSON.stringify(entries)}`
}

async function fetchExportBlob(
  module: string,
  filters: Record<string, string>,
  signal: AbortSignal,
): Promise<Blob> {
  const query = new URLSearchParams(filters).toString()
  const response = await request(`/api/${module}/export?${query}`, { signal })
  if (!response.ok) throw new Error('业务数据导出失败')
  return await response.blob()
}

/** 一轮领取只触发一次浏览器下载，文件名保持既有约定（模块名.csv）。 */
function triggerDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/**
 * 领取一份清单。同一范围已有在途领取时直接并入原单（共享同一次传输与下载），
 * 否则在原记录上开启新一轮；失败重试沿用原单号，不产生另一笔领取。
 * 返回的 Promise 永不拒绝，调用方按记录状态判断结果。
 */
export function claimExport(
  module: string,
  filters: Record<string, string> = {},
): Promise<ExportRecord> {
  const snapshot = cleanFilters(filters)
  const key = scopeKey(module, snapshot)
  const pending = inflight.get(key)
  if (pending) return pending.promise

  const existing = records.get(key)
  let record: ExportRecord
  if (existing) {
    record = existing
  } else {
    claimSeq += 1
    record = reactive({
      key,
      seq: claimSeq,
      module,
      filters: snapshot,
      filename: `${module}.csv`,
      status: 'exporting',
      generation: 0,
      detail: '',
      startedAt: 0,
    })
    records.set(key, record)
  }
  record.filters = snapshot
  record.generation += 1
  const generation = record.generation
  record.status = 'exporting'
  record.detail = ''
  record.startedAt = Date.now()

  const current = record
  const controller = new AbortController()
  const promise = (async (): Promise<ExportRecord> => {
    try {
      const blob = await fetchExportBlob(module, snapshot, controller.signal)
      // 迟到回包：已有更新一轮领取接管本范围，忽略旧结果，不再补下载
      if (current.generation !== generation) return current
      triggerDownload(current.filename, blob)
      current.status = 'done'
      current.detail = `已下载 ${current.filename}`
    } catch (error) {
      if (current.generation === generation) {
        current.status = 'failed'
        current.detail = controller.signal.aborted
          ? '已取消导出'
          : `导出失败：${error instanceof Error ? error.message : '业务数据导出失败'}`
      }
    } finally {
      const active = inflight.get(key)
      if (active && active.generation === generation) inflight.delete(key)
    }
    return current
  })()
  inflight.set(key, { generation, controller, promise })
  return promise
}

/** 取消某一范围的在途领取，只影响本范围，其他范围的续传状态不变。 */
export function cancelExport(module: string, filters: Record<string, string> = {}): void {
  const key = scopeKey(module, cleanFilters(filters))
  const pending = inflight.get(key)
  const record = records.get(key)
  if (!pending || !record) return
  record.generation += 1
  record.status = 'failed'
  record.detail = '已取消导出'
  inflight.delete(key)
  pending.controller.abort()
}

/** 读取某一范围的领取记录，供界面按当前筛选展示进度。 */
export function exportRecord(
  module: string,
  filters: Record<string, string> = {},
): ExportRecord | undefined {
  return records.get(scopeKey(module, cleanFilters(filters)))
}

/** 某模块已登记的全部领取单，按单号排序。 */
export function exportRecordsFor(module: string): ExportRecord[] {
  return [...records.values()]
    .filter((record) => record.module === module)
    .sort((a, b) => a.seq - b.seq)
}
