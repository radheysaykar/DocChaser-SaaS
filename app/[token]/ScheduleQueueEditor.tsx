'use client';

import React, { useEffect, useMemo, useState } from 'react';

interface ScheduleQueueEditorProps {
  sessionId: string;
  token: string;
  initialEventsQueue: string[];
  clientTimezone: string;
  defaultTimeOfDay: string;
  onSaveSchedule: (formData: FormData) => Promise<void>;
}

const FALLBACK_TZ = 'America/New_York';

function safeTimeZone(tz?: string | null): string {
  if (!tz) return FALLBACK_TZ;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return FALLBACK_TZ;
  }
}

function getBrowserTimeZone(): string {
  if (typeof window === 'undefined') return FALLBACK_TZ;
  return safeTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
}

function toLocalDateInput(isoTimestamp: string, timeZone: string): string {
  const tz = safeTimeZone(timeZone);
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return '2026-11-25';

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')?.value || '2026';
  const month = parts.find((p) => p.type === 'month')?.value || '01';
  const day = parts.find((p) => p.type === 'day')?.value || '01';
  return `${year}-${month}-${day}`;
}

function toLocalTimeInput(isoTimestamp: string, timeZone: string): string {
  const tz = safeTimeZone(timeZone);
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return '09:00';

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const rawHour = parts.find((p) => p.type === 'hour')?.value || '09';
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = parts.find((p) => p.type === 'minute')?.value || '00';
  return `${hour}:${minute}`;
}

function formatReadable(isoTimestamp: string, timeZone: string): string {
  const tz = safeTimeZone(timeZone);
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;

  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

/**
 * Converts a local calendar date (YYYY-MM-DD) and local time (HH:MM) in `timeZone`
 * into an exact UTC ISO string (TIMESTAMPTZ).
 */
function localDateTimeToUtcIso(
  dateStr: string,
  timeStr: string,
  timeZone: string
): string | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!dateMatch) return null;

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);

  const timeMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr.trim());
  const hours = timeMatch ? Number(timeMatch[1]) : 9;
  const minutes = timeMatch ? Number(timeMatch[2]) : 0;
  const seconds = timeMatch && timeMatch[3] ? Number(timeMatch[3]) : 0;

  if (
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    return null;
  }

  const tz = safeTimeZone(timeZone);
  let utcMillis = Date.UTC(year, month - 1, day, hours, minutes, seconds);

  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(utcMillis));

    const pYear = Number(parts.find((p) => p.type === 'year')?.value);
    const pMonth = Number(parts.find((p) => p.type === 'month')?.value);
    const pDay = Number(parts.find((p) => p.type === 'day')?.value);
    const pHour = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
    const pMinute = Number(parts.find((p) => p.type === 'minute')?.value);
    const pSecond = Number(parts.find((p) => p.type === 'second')?.value);

    const observedAsUtc = Date.UTC(pYear, pMonth - 1, pDay, pHour, pMinute, pSecond);
    const desiredAsUtc = Date.UTC(year, month - 1, day, hours, minutes, seconds);
    utcMillis += desiredAsUtc - observedAsUtc;
  }

  return new Date(utcMillis).toISOString();
}

interface EditableEventRow {
  rowId: string;
  date: string;
  time: string;
}

export default function ScheduleQueueEditor({
  sessionId,
  token,
  initialEventsQueue,
  clientTimezone,
  defaultTimeOfDay,
  onSaveSchedule,
}: ScheduleQueueEditorProps) {
  const [viewerTz, setViewerTz] = useState<string>(FALLBACK_TZ);
  const [rows, setRows] = useState<EditableEventRow[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const normalizedClientTz = safeTimeZone(clientTimezone);
  const defaultHm = useMemo(() => {
    const parts = defaultTimeOfDay.split(':');
    const hh = (parts[0] || '09').padStart(2, '0');
    const mm = (parts[1] || '00').padStart(2, '0');
    return `${hh}:${mm}`;
  }, [defaultTimeOfDay]);

  // Detect browser timezone on mount and build editable rows in viewer's TZ
  useEffect(() => {
    const detectedTz = getBrowserTimeZone();
    setViewerTz(detectedTz);

    const builtRows: EditableEventRow[] = initialEventsQueue.map((isoTs, index) => ({
      rowId: `${isoTs}-${index}-${Math.random().toString(36).slice(2, 7)}`,
      date: toLocalDateInput(isoTs, detectedTz),
      time: toLocalTimeInput(isoTs, detectedTz),
    }));
    setRows(builtRows);
  }, [initialEventsQueue]);

  const serializedUtcQueue = useMemo(() => {
    return rows
      .map((r) => localDateTimeToUtcIso(r.date, r.time, viewerTz))
      .filter((iso): iso is string => Boolean(iso));
  }, [rows, viewerTz]);

  function handleRowChange(rowId: string, field: 'date' | 'time', value: string) {
    setRows((prev) =>
      prev.map((row) => (row.rowId === rowId ? { ...row, [field]: value } : row))
    );
  }

  function handleRemoveRow(rowId: string) {
    setRows((prev) => prev.filter((row) => row.rowId !== rowId));
  }

  function handleAddRow() {
    const lastRow = rows[rows.length - 1];
    let nextDateStr = toLocalDateInput(new Date().toISOString(), viewerTz);

    if (lastRow && /^\d{4}-\d{2}-\d{2}$/.test(lastRow.date)) {
      const [y, m, d] = lastRow.date.split('-').map(Number);
      const nextDate = new Date(Date.UTC(y, m - 1, d + 1));
      nextDateStr = nextDate.toISOString().slice(0, 10);
    }

    setRows((prev) => [
      ...prev,
      {
        rowId: `new-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        date: nextDateStr,
        time: lastRow?.time || defaultHm,
      },
    ]);
  }

  async function handleSubmit(formData: FormData) {
    setIsSubmitting(true); 
    try {
      await onSaveSchedule(formData);
    } finally {
      setIsSubmitting(false); 
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-between items-center gap-2">
        <h2 className="text-lg font-semibold text-blue-900">
          Reminder Schedule Queue (Date &amp; Time)
        </h2>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="bg-blue-100 text-blue-900 px-2.5 py-1 rounded-md font-medium">
            Your TZ: {viewerTz}
          </span>
          <span className="bg-gray-100 text-gray-800 px-2.5 py-1 rounded-md font-medium">
            Client TZ: {normalizedClientTz}
          </span>
        </div>
      </div>

      <p className="text-xs text-blue-900 bg-blue-100/70 border border-blue-200 rounded-lg p-3">
        All dates and times below are displayed and edited in <strong>your timezone ({viewerTz})</strong> and saved as exact UTC instants. Client&apos;s recorded timezone is <strong>{normalizedClientTz}</strong>.
        Initial schedule generation automatically skips weekends.
      </p>

      {/* Readout in Viewer TZ & Client TZ */}
      {serializedUtcQueue.length > 0 && (
        <div className="text-xs text-gray-700 bg-white border border-blue-100 rounded-lg p-3 space-y-1.5">
          <div className="font-semibold text-blue-900">
            Preview ({serializedUtcQueue.length} event{serializedUtcQueue.length === 1 ? '' : 's'}):
          </div>
          <ul className="space-y-1">
            {serializedUtcQueue.map((isoTs, idx) => (
              <li key={`${isoTs}-${idx}`} className="flex flex-wrap gap-x-2">
                <span className="font-medium text-gray-900">#{idx + 1}:</span>
                <span>{formatReadable(isoTs, viewerTz)} ({viewerTz})</span>
                {normalizedClientTz !== viewerTz && (
                  <span className="text-gray-500">
                    • {formatReadable(isoTs, normalizedClientTz)} ({normalizedClientTz})
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Editable Queue Rows + Add / Remove / Save */}
      <form action={handleSubmit} className="space-y-4">
        <input type="hidden" name="session_id" value={sessionId} />
        <input type="hidden" name="token" value={token} />
        <input
          type="hidden"
          name="events_queue_utc_json"
          value={JSON.stringify(serializedUtcQueue)}
        />

        {rows.length === 0 ? (
          <div className="text-xs text-gray-600 bg-white border border-dashed border-gray-300 rounded-lg p-4 text-center">
            No scheduled events in queue. Click <strong>+ Add Event</strong> below to add one.
          </div>
        ) : (
          <div className="space-y-2.5">
            {rows.map((row, idx) => (
              <div
                key={row.rowId}
                className="flex flex-wrap sm:flex-nowrap items-end gap-3 bg-white border border-blue-100 rounded-lg p-3"
              >
                <span className="text-xs font-semibold text-blue-900 pb-2 w-12 shrink-0">
                  #{idx + 1}
                </span>

                <div className="flex flex-col gap-1 flex-1 min-w-[140px]">
                  <label className="text-xs font-medium text-gray-700">
                    Date ({viewerTz})
                  </label>
                  <input
                    type="date"
                    value={row.date}
                    onChange={(e) => handleRowChange(row.rowId, 'date', e.target.value)}
                    required
                    className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                  />
                </div>

                <div className="flex flex-col gap-1 w-36 shrink-0">
                  <label className="text-xs font-medium text-gray-700">
                    Time ({viewerTz})
                  </label>
                  <input
                    type="time"
                    value={row.time}
                    onChange={(e) => handleRowChange(row.rowId, 'time', e.target.value)}
                    required
                    className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => handleRemoveRow(row.rowId)}
                  className="px-3 py-1.5 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg shrink-0"
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex flex-wrap justify-between items-center gap-3 pt-2">
          <button
            type="button"
            onClick={handleAddRow}
            className="px-3.5 py-2 bg-white hover:bg-blue-50 text-blue-800 border border-blue-300 font-medium text-sm rounded-lg"
          >
            + Add Event
          </button>

          <button
            type="submit"
            disabled={isSubmitting}
            className="px-4 py-2 bg-gray-800 hover:bg-gray-900 disabled:opacity-50 text-white font-medium text-sm rounded-lg shadow-sm"
          >
            {isSubmitting ? 'Saving...' : 'Save Schedule Queue'}
          </button>
        </div>
      </form>
    </div>
  );
}