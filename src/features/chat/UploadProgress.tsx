import { useEffect, useRef, useState } from 'react'
import type { UploadStage } from '../../stores/composerStore'
import { formatFileSize } from './components/attachments/attachmentUtils'
import { addSample, formatTimeLeft, transferRate, type ProgressSample } from './transferRate'

/** Bytes per second, re-measured once a second so a stalled upload shows too. */
function useTransferRate(bytes: number): number | null {
  const latest = useRef(bytes)
  const [rate, setRate] = useState<number | null>(null)
  useEffect(() => { latest.current = bytes }, [bytes])
  useEffect(() => {
    let samples: ProgressSample[] = []
    const measure = () => {
      samples = addSample(samples, { atMs: performance.now(), bytes: latest.current })
      setRate(transferRate(samples))
    }
    measure()
    const timer = setInterval(measure, 1000)
    return () => clearInterval(timer)
  }, [])
  return rate
}

function TransferDetails({ bytes, total }: { bytes: number; total: number }) {
  const rate = useTransferRate(bytes)
  const speed = rate === null ? null
    : rate === 0 ? 'Waiting for the connection'
    : `${formatFileSize(Math.round(rate))}/s · ${formatTimeLeft((total - bytes) / rate)}`
  return <>{formatFileSize(bytes)} of {formatFileSize(total)}{speed ? ` · ${speed}` : ''}</>
}

/** One file of a message being sent: name, bar, and speed with the time left. */
export function UploadProgress({ file, stage, fraction }: { file: File; stage?: UploadStage; fraction?: number }) {
  const active = stage === 'requesting' || stage === 'uploading' || stage === 'confirming'
  const percent = Math.floor((fraction ?? 0) * 100)
  return (
    <div className="space-y-1 text-xs text-muted-foreground tabular-nums">
      <div className="flex justify-between gap-3">
        <span className="truncate text-foreground">{file.name}</span>
        <span className="shrink-0">{active ? `${percent}%` : stage === 'failed' ? 'Failed' : 'Waiting'}</span>
      </div>
      {active ? (
        <>
          <progress
            aria-label={`Uploading ${file.name}`}
            max={100}
            value={percent}
            className="block h-1.5 w-full appearance-none overflow-clip rounded-full border-0 bg-muted [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary [&::-webkit-progress-value]:transition-[inline-size] [&::-webkit-progress-value]:duration-300 motion-reduce:[&::-webkit-progress-value]:transition-none"
          />
          <p className="truncate">
            {/* Measuring starts with the first report: a resumed file begins part way. */}
            {stage === 'uploading' && fraction !== undefined ? <TransferDetails bytes={Math.round(fraction * file.size)} total={file.size} />
              : stage === 'confirming' ? 'Finishing up' : 'Getting ready'}
          </p>
        </>
      ) : null}
    </div>
  )
}
